import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import ts from "typescript";

export function fileHash(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export const MAX_READ_RANGES = 8;
export const MAX_GROUPED_READ_LINES = 128;
const MAX_DECLARATION_LINES = 256;
export const MAX_MATCH_CONTEXT = 12;
export const MAX_SOURCE_LITERALS = 8;
export const MAX_EXACT_FILE_OUTPUT_BYTES = 16 * 1024;
const MAX_GROUPED_READ_BYTES = 8 * 1024;
type LineRange = { start: number; end: number };

function sourceLiterals(args: Record<string, unknown>): string[] {
  const literal = (value: unknown): value is string => typeof value === "string" &&
    value.length > 0 && value.length <= 256 && !/[\r\n]/.test(value);
  if (args.match === undefined) return [];
  const terms = Array.isArray(args.match) ? args.match : [args.match];
  if (!terms.length || terms.length > MAX_SOURCE_LITERALS || !terms.every(literal)) {
    throw new Error(`match must be a single-line literal or an array of 1-${MAX_SOURCE_LITERALS} single-line literals of 1 to 256 characters`);
  }
  return [...new Set(terms)];
}

function groupedBounds(ranges: LineRange[]): string {
  return ranges.map(({ start, end }) => `${start}-${end}`).join(",");
}

function groupedHeader(file: string, sha256: string, totalLines: number, ranges: LineRange[], next?: string): string {
  return `[File ${file}; sha256=${sha256}; ranges ${groupedBounds(ranges)} of ${totalLines}${next ? `; ${next}` : ""}]`;
}

function renderGroupedRanges(file: string, sha256: string, lines: string[], ranges: LineRange[], next?: string): string {
  const selected = ranges.flatMap(({ start, end }) => lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`));
  return `${groupedHeader(file, sha256, lines.length, ranges, next)}\n${selected.join("\n")}`;
}

function splitGroupedRanges(ranges: LineRange[], count: number): [LineRange[], LineRange[]] {
  const selected: LineRange[] = [], remaining: LineRange[] = [];
  for (const range of ranges) {
    if (count === 0) { remaining.push(range); continue; }
    const end = Math.min(range.end, range.start + count - 1);
    selected.push({ start: range.start, end });
    count -= end - range.start + 1;
    if (end < range.end) remaining.push({ start: end + 1, end: range.end });
  }
  return [selected, remaining];
}

function readGroupedRanges(file: string, bytes: Buffer, lines: string[], input: unknown,
    lineLimit = MAX_GROUPED_READ_LINES, byteLimit = MAX_GROUPED_READ_BYTES): string {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_READ_RANGES) {
    throw new Error(`ranges must contain 1 to ${MAX_READ_RANGES} line ranges`);
  }
  const ranges = input.map((item: unknown) => {
    if (!Array.isArray(item) || item.length !== 2) throw new Error("Each range is a [start_line, end_line] pair");
    const [start, end] = item;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      throw new Error("Each range needs positive integer line numbers in order");
    }
    if (start > lines.length) throw new Error("A range starts beyond the end of the file");
    return { start, end: Math.min(end, lines.length) };
  }).sort((a, b) => a.start - b.start);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  const sha256 = fileHash(bytes);
  const [possible] = splitGroupedRanges(merged, lineLimit);
  const rowBytes = [0];
  for (const { start, end } of possible) {
    for (let line = start; line <= end; line++) {
      rowBytes.push(rowBytes.at(-1)! + Buffer.byteLength(`\n${line}: `) + Buffer.byteLength(lines[line - 1]));
    }
  }
  // Count numbered rows once so large lines do not have to be rendered for each candidate page.
  for (let size = rowBytes.length - 1; size > 0; size--) {
    const [selected, remaining] = splitGroupedRanges(merged, size);
    const next = remaining.length ? `next_ranges=${groupedBounds(remaining)}` : undefined;
    if (rowBytes[size] + Buffer.byteLength(groupedHeader(file, sha256, lines.length, selected, next)) <= byteLimit) {
      return renderGroupedRanges(file, sha256, lines, selected, next);
    }
  }
  throw new Error(`The first grouped source line exceeds ${byteLimit / 1024} KiB. Read it as a single line range.`);
}

function readMatchedRanges(file: string, bytes: Buffer, lines: string[], literals: string[], context: number,
    first: number, last: number): string {
  const sha256 = fileHash(bytes);
  let ranges: LineRange[] = [];
  for (let line = first; line <= last; line++) {
    if (!literals.some(literal => lines[line - 1].includes(literal))) continue;
    const range = { start: Math.max(first, line - context), end: Math.min(last, line + context) };
    const previous = ranges.at(-1);
    const extended = previous && range.start <= previous.end + 1
      ? [...ranges.slice(0, -1), { start: previous.start, end: range.end }]
      : [...ranges, range];
    const rows = extended.reduce((total, { start, end }) => total + end - start + 1, 0);
    // Leave room for a cursor so the page stays within the byte cap even when more matches follow.
    if (extended.length > MAX_READ_RANGES || rows > MAX_GROUPED_READ_LINES ||
        Buffer.byteLength(renderGroupedRanges(file, sha256, lines, extended, `next_start_line=${last}`)) > MAX_GROUPED_READ_BYTES) {
      if (!ranges.length) throw new Error("Matched source exceeds 8 KiB. Reduce match_context or read a smaller range.");
      return renderGroupedRanges(file, sha256, lines, ranges, `next_start_line=${line}`);
    }
    ranges = extended;
  }
  return ranges.length ? renderGroupedRanges(file, sha256, lines, ranges)
    : JSON.stringify({ path: file, sha256, total_lines: lines.length, matches: [], next_start_line: null });
}

/** Use the same names for the outline and for exact declaration reads. */
function visitDeclarations(file: string, bytes: Buffer,
    emit: (name: string, first: number, last: number, documentationStart: number) => boolean): void {
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(file) || bytes.length > 512 * 1024) {
    throw new Error("The outline supports JavaScript and TypeScript files up to 512 KiB. Use match or a line range for this file.");
  }
  const source = ts.createSourceFile(file, bytes.toString("utf8"), ts.ScriptTarget.Latest, true);
  // The line reader numbers CR/LF lines. TS also treats Unicode separators as
  // line breaks. Never use incompatible coordinates to select source text.
  let physical = 1;
  const physicalLines = /[\u2028\u2029]/.test(source.text) ? source.getLineStarts().map(pos => {
    if (pos && /[\r\n]/.test(source.text[pos - 1])) physical++;
    return physical;
  }) : undefined;
  const line = (position: number) => {
    const index = source.getLineAndCharacterOfPosition(position).line;
    return physicalLines?.[index] ?? index + 1;
  };
  const visit = (node: ts.Node, scope: string): boolean => {
    const named = ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isMethodSignature(node) ||
      ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) || ts.isModuleDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) ||
      (ts.isVariableDeclaration(node) && ts.isVariableStatement(node.parent.parent) && node.parent.parent.parent === source);
    if (named && node.name) {
      const name = node.name.getText(source);
      scope = scope ? `${scope}.${name}` : name;
      const declaration = ts.isVariableDeclaration(node) ? node.parent.parent : node;
      if (!emit(scope, line(node.getStart(source)), line(declaration.getEnd() - 1), line(declaration.getStart(source, true)))) return true;
    }
    return Boolean(ts.forEachChild(node, child => visit(child, scope) || undefined));
  };
  visit(source, "");
}

function outlineFile(file: string, bytes: Buffer, lineCount: number, start: number, end: number, literals: string[]): string {
  const symbols: [name: string, start_line: number, end_line: number][] = [];
  const maxSymbols = 48;
  visitDeclarations(file, bytes, (scope, first, last) => {
    if (first >= start && first <= end && (!literals.length || literals.some(literal => scope.includes(literal)))) {
      symbols.push([scope.slice(-128), first, last]);
    }
    return symbols.length <= maxSymbols;
  });
  return JSON.stringify({ path: file, sha256: fileHash(bytes), total_lines: lineCount,
    symbol_fields: ["name", "start_line", "end_line"], symbols: symbols.slice(0, maxSymbols), truncated: symbols.length > maxSymbols });
}

function readDeclarations(file: string, input: unknown): string {
  if (!Array.isArray(input) || !input.length || input.length > MAX_READ_RANGES ||
      !input.every(name => typeof name === "string" && name.trim() && name.length <= 256 && !/[\r\n]/.test(name))) {
    throw new Error(`symbols needs 1 to ${MAX_READ_RANGES} JS/TS declaration names of 1 to 256 characters`);
  }
  const bytes = fs.readFileSync(file);
  const targets = new Map([...new Set<string>(input)].map(name => [name, new Map<string, LineRange[]>()]));
  // Resolve against the entire file, even when the default outline would
  // truncate. Keep overloads and merged declarations in source order.
  visitDeclarations(file, bytes, (name, _first, end, start) => {
    for (const [target, choices] of targets) {
      if (name !== target && (target.includes(".") || !name.endsWith("." + target))) continue;
      const spans = choices.get(name) ?? [];
      const last = spans.at(-1);
      if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
      else spans.push({ start, end });
      choices.set(name, spans);
    }
    return true;
  });
  const ranges: number[][] = [];
  for (const [target, choices] of targets) {
    if (!choices.size) throw new Error(`No declaration ${JSON.stringify(target)}. Use outline or match to locate the exact name.`);
    if (choices.size > 1 && !choices.has(target)) {
      const names = [...choices.keys()].slice(0, 4).map(name => name.slice(-128));
      throw new Error(`Ambiguous declaration ${JSON.stringify(target)}. Specify the qualified name, e.g. ${JSON.stringify(names)}.`);
    }
    const selected = choices.get(target) ?? [...choices.values()][0];
    for (const range of selected) ranges.push([range.start, range.end]);
  }
  if (ranges.length > MAX_READ_RANGES) throw new Error("Too many declaration ranges. Select fewer names or use ranges.");
  // A single declaration can span more than the usual short excerpt page.
  // Fit it within the existing exact-read byte cap before asking for a continuation.
  return readGroupedRanges(file, bytes, bytes.toString("utf8").split(/\r\n|\n|\r/), ranges,
    MAX_DECLARATION_LINES, MAX_EXACT_FILE_OUTPUT_BYTES);
}

/** The first row is at start. For a crowded batch, keep a full first line within the hard page limit. */
export function exactFilePage(
  { file, sha256, totalLines, start, requestedEnd }: { file: string; sha256: string; totalLines: number; start: number; requestedEnd: number },
  lines: readonly string[], allowance = MAX_EXACT_FILE_OUTPUT_BYTES,
) {
  const prefix = `[File ${file}; sha256=${sha256}; lines ${start}-`;
  const header = (last: number) => `${prefix}${last} of ${totalLines}` +
    (last < requestedEnd ? `; next_start_line=${last + 1}; end_line=${requestedEnd}]` : "]");
  const rows: string[] = [];
  let bytes = 0;
  for (const [index, text] of lines.entries()) {
    const line = start + index;
    const row = `${line}: ${text}`;
    const size = 1 + Buffer.byteLength(row);
    const limit = index === 0 ? MAX_EXACT_FILE_OUTPUT_BYTES : allowance;
    if (bytes + size + Buffer.byteLength(header(line)) > limit) break;
    rows.push(row);
    bytes += size;
  }
  if (!rows.length) throw new Error(`Source line ${start} exceeds the exact read page size. Use a targeted command to inspect part of it.`);
  return { result: `${header(start + rows.length - 1)}\n${rows.join("\n")}`, count: rows.length };
}

/** Optional line ranges leave the legacy whole-file response unchanged. */
export function readFileRange(file: string, args: Record<string, unknown>): string {
  const fullOutput = args.full_output === true;
  if (args.symbols !== undefined) {
    if (fullOutput || args.outline === true || args.ranges !== undefined || args.start_line !== undefined ||
        args.end_line !== undefined || args.match !== undefined || args.match_context !== undefined) {
      throw new Error("Use symbols on its own, without any other source selector");
    }
    return readDeclarations(file, args.symbols);
  }
  if (fullOutput && ((args.start_line === undefined && args.end_line === undefined) || args.ranges !== undefined ||
      args.match !== undefined || args.match_context !== undefined || args.outline === true)) {
    throw new Error("Use full_output with start_line or end_line and no ranges, match, match_context or outline");
  }
  if (args.ranges !== undefined) {
    if (args.start_line !== undefined || args.end_line !== undefined || args.match !== undefined || args.match_context !== undefined || args.outline === true) {
      throw new Error("Use ranges on its own, without start_line, end_line, match, match_context or outline");
    }
    const bytes = fs.readFileSync(file);
    return readGroupedRanges(file, bytes, bytes.toString("utf8").split(/\r\n|\n|\r/), args.ranges);
  }
  const start = args.start_line ?? 1;
  const end = args.end_line;
  if (!Number.isSafeInteger(start) || Number(start) < 1 ||
      (end !== undefined && (!Number.isSafeInteger(end) || Number(end) < Number(start)))) {
    throw new Error("start_line/end_line must be positive integers with end_line >= start_line");
  }
  const bytes = fs.readFileSync(file);
  const lines = bytes.toString("utf8").split(/\r\n|\n|\r/);
  if (Number(start) > lines.length) throw new Error("start_line is beyond the end of the file");
  const literals = sourceLiterals(args);
  if (args.match_context !== undefined) {
    const context = args.match_context;
    if (!literals.length || args.outline === true || typeof context !== "number" ||
        !Number.isSafeInteger(context) || context < 0 || context > MAX_MATCH_CONTEXT) {
      throw new Error(`match_context requires a literal match without outline and an integer from 0 to ${MAX_MATCH_CONTEXT}`);
    }
    return readMatchedRanges(file, bytes, lines, literals, context, Number(start), Math.min(Number(end ?? lines.length), lines.length));
  }
  if (args.outline === true) return outlineFile(file, bytes, lines.length, Number(start), Number(end ?? lines.length), literals);
  if (literals.length) {
    const matches: { line: number; excerpt: string }[] = [];
    const sha256 = fileHash(bytes);
    const result = (next_start_line: number | null) => JSON.stringify({
      path: file, sha256, total_lines: lines.length, matches, next_start_line,
    });
    const stop = Math.min(Number(end ?? lines.length), lines.length);
    for (let line = Number(start); line <= stop; line++) {
      const text = lines[line - 1];
      let index = -1;
      let length = 0;
      for (const literal of literals) {
        const found = text.indexOf(literal);
        if (found >= 0 && (index < 0 || found < index || (found === index && literal.length > length))) {
          index = found;
          length = literal.length;
        }
      }
      if (index < 0) continue;
      if (matches.length === 12) return result(line);
      const left = Math.max(0, index - 32);
      const right = Math.min(text.length, index + Math.min(length, 96) + 32);
      matches.push({ line, excerpt: `${left ? "…" : ""}${text.slice(left, right)}${right < text.length ? "…" : ""}` });
    }
    return result(null);
  }
  const stop = Math.min(end === undefined ? Number(start) + 199 : Number(end), lines.length);
  if (stop - Number(start) >= 2000) throw new Error("Read at most 2000 lines per range");
  if (fullOutput) {
    return exactFilePage({ file, sha256: fileHash(bytes), totalLines: lines.length, start: Number(start), requestedEnd: stop },
      lines.slice(Number(start) - 1, stop)).result;
  }
  const selected = lines.slice(Number(start) - 1, stop).map((line, i) => `${Number(start) + i}: ${line}`).join("\n");
  if (selected.length > 200_000) throw new Error("Range is too large; select a smaller range");
  return `[File ${file}; sha256=${fileHash(bytes)}; lines ${start}-${stop} of ${lines.length}]\n${selected}`;
}

export const MAX_EDIT_REPLACEMENTS = 16;

/** Validate every replacement against one version before writing any of them. */
export function editFile(file: string, args: Record<string, unknown>, signal?: AbortSignal): string {
  if (signal?.aborted) throw new Error("Edit cancelled");
  const expected = args.expected_sha256;
  if (typeof expected !== "string" || !/^[a-f\d]{64}$/i.test(expected)) throw new Error("expected_sha256 is required; read the current file first");
  const requested = args.edits === undefined ? [{ old_text: args.old_text, new_text: args.new_text }] : args.edits;
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > MAX_EDIT_REPLACEMENTS) {
    throw new Error(`edits must contain 1 to ${MAX_EDIT_REPLACEMENTS} replacements`);
  }
  if (args.edits !== undefined && (args.old_text !== undefined || args.new_text !== undefined)) {
    throw new Error("Use edits or top-level old_text and new_text");
  }
  const edits = requested.map((edit: unknown) => {
    const replacement = edit as Record<string, unknown> | null;
    if (typeof replacement?.old_text !== "string" || !replacement.old_text || typeof replacement.new_text !== "string") {
      throw new Error("old_text must be nonempty and new_text must be a string");
    }
    return { oldText: replacement.old_text, newText: replacement.new_text };
  });
  const expectedHash = expected.toLowerCase();
  const realFile = fs.realpathSync(file);
  const original = fs.readFileSync(realFile);
  if (fileHash(original) !== expectedHash) throw new Error("File version changed; read it again before editing");
  const source = original.toString("utf8");
  if (!Buffer.from(source, "utf8").equals(original)) throw new Error("edit_file supports UTF-8 text only");
  // Tool responses normalize newlines. Reconstitute uniform CRLF before an
  // exact match, preserving the untouched file and the replacement's style.
  const uniformCRLF = source.includes("\r\n") && !source.replace(/\r\n/g, "").includes("\n");
  const normalize = (text: string) => uniformCRLF ? text.replace(/\r\n|\n/g, "\r\n") : text;
  const ranges = edits.map(({ oldText, newText }, index) => {
    const match = normalize(oldText);
    const start = source.indexOf(match);
    const label = args.edits === undefined ? "old_text" : `edits[${index}].old_text`;
    if (start < 0) throw new Error(`${label} was not found; no edit applied`);
    if (source.indexOf(match, start + 1) >= 0) throw new Error(`${label} matches more than once; include unique surrounding context`);
    return { start, end: start + match.length, replacement: normalize(newText) };
  }).sort((a, b) => a.start - b.start);
  const chunks: string[] = [];
  let cursor = 0;
  for (const { start, end, replacement } of ranges) {
    if (start < cursor) throw new Error("Replacement ranges overlap; no edit applied");
    chunks.push(source.slice(cursor, start), replacement);
    cursor = end;
  }
  chunks.push(source.slice(cursor));
  const updated = chunks.join("");
  if (updated === source) return JSON.stringify({ path: file, changed: false, sha256: expectedHash });
  const temporary = path.join(path.dirname(realFile), `.neutrino-edit-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, updated, { flag: "wx", mode: fs.statSync(realFile).mode & 0o777 });
    if (signal?.aborted) throw new Error("Edit cancelled");
    // Check again after staging, before the atomic replacement.
    if (fs.realpathSync(file) !== realFile || fileHash(fs.readFileSync(realFile)) !== expectedHash) {
      throw new Error("File version changed while editing; no edit applied");
    }
    fs.renameSync(temporary, realFile);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return JSON.stringify({ path: file, changed: true, sha256: fileHash(updated) });
}
