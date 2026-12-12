import { trackEvidenceProjection, type ContextMessage } from "./context.js";
import { exactFilePage } from "./editing.js";
import { wasPromptDispatched } from "./prompt-cache.js";
import type { ToolEvidence } from "./runtime.js";

interface ReadPage {
  evidenceId: string; start: number; end: number; text: string;
}
interface ReadVersion {
  sha256: string; totalLines: number; pages: ReadPage[];
}
export interface CachedReviewRead { content: string; evidenceIds: string[]; eof: boolean }

function numberedRead(content: string) {
  const match = /^(\[File ([^\n]*); sha256=([a-f\d]{64}); lines (\d+)-(\d+) of (\d+)(?:; next_start_line=(\d+); end_line=(\d+))?\])\n([\s\S]*)$/.exec(content);
  if (!match) return;
  const [, header, file, sha256, first, last, total, next, requested, text] = match;
  const start = Number(first), end = Number(last), totalLines = Number(total);
  const requestedEnd = Number(requested ?? last);
  if (start < 1 || end < start || end > totalLines) return;
  if (next && (Number(next) !== end + 1 || requestedEnd <= end || requestedEnd > totalLines)) return;
  const rows = text.split("\n");
  if (rows.length !== end - start + 1 || rows.some((line, i) => !line.startsWith(`${start + i}: `))) return;
  return { header, file, sha256, start, end, totalLines, requestedEnd, text, rows };
}

export function hasGroupedSource(args: Record<string, unknown>): boolean {
  return args.ranges !== undefined || args.match_context !== undefined || args.symbols !== undefined;
}

function groupedRead(result: string) {
  const match = /^(\[File ([^\n]*); sha256=([a-f\d]{64}); ranges (\d+-\d+(?:,\d+-\d+)*) of (\d+)(?:; (?:next_start_line=\d+|next_ranges=\d+-\d+(?:,\d+-\d+)*))?\])\n([\s\S]*)$/.exec(result);
  if (!match) return;
  const [, header, file, sha256, bounds, total, text] = match;
  const sourceRows = text.split("\n");
  const ranges: Array<{ start: number; end: number; rows: string[]; offset: number }> = [];
  let row = 0;
  let offset = header.length + 1;
  for (const range of bounds.split(",")) {
    const [start, end] = range.split("-").map(Number);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= (ranges.at(-1)?.end ?? 0) || end < start || end > Number(total)) return;
    const count = end - start + 1;
    const rows = sourceRows.slice(row, row + count);
    if (rows.length !== count || rows.some((line, i) => !line.startsWith(`${start + i}: `))) return;
    ranges.push({ start, end, rows, offset });
    row += count;
    offset += rows.reduce((length, line) => length + line.length + 1, 0);
  }
  if (row !== sourceRows.length) return;
  return { header, file, sha256, ranges };
}

function sourceSection(start: number, rows: readonly string[]) {
  return `Source lines ${start}-${start + rows.length - 1} (exact text):\n${rows.join("\n")}`;
}

/** Select exact text from the recorded result, using source line numbers for numbered file reads. */
export function recordedResultLines(evidence: ToolEvidence, first: number, last: number) {
  const { name, arguments: args, status, result } = evidence;
  if (name === "read_file" && status === "completed" && hasGroupedSource(args)) {
    const grouped = groupedRead(result);
    const range = grouped?.ranges.find(range => first >= range.start && last <= range.end);
    if (!grouped || !range) return;
    const leading = range.rows.slice(0, first - range.start);
    const offset = range.offset + leading.reduce((length, line) => length + line.length + 1, 0);
    return { start_line: first, end_line: last, offset, source: { path: grouped.file, sha256: grouped.sha256 },
      content: range.rows.slice(first - range.start, last - range.start + 1).join("\n") };
  }
  const page = name === "read_file" && status === "completed" && args.match === undefined &&
    (args.start_line !== undefined || args.end_line !== undefined) ? numberedRead(result) : undefined;
  const text = page?.text ?? result;
  let line = page?.start ?? 1;
  if (first < line) return;
  let start = first === line ? 0 : -1;
  let end = text.length;
  for (const newline of text.matchAll(/\r\n|\n|\r/g)) {
    if (line === last) {
      end = newline.index;
      break;
    }
    line++;
    if (line === first) start = newline.index + newline[0].length;
  }
  if (start === -1) return;
  return { start_line: first, end_line: line, offset: result.length - text.length + start,
    ...(page ? { source: { path: page.file, sha256: page.sha256 } } : {}), content: text.slice(start, end) };
}

interface VisibleRead {
  file: string;
  id: string;
  sha256: string;
  lines: Map<number, string>;
  restored?: boolean;
}

interface LineReference {
  id: string;
  line: number;
}

function* recordedFileRows(evidence: ToolEvidence, offset: number, length: number) {
  const { arguments: args, result } = evidence;
  if (hasGroupedSource(args)) {
    for (const range of groupedRead(result)?.ranges ?? []) {
      let start = range.offset;
      for (const [index, raw] of range.rows.entries()) {
        const line = range.start + index;
        const end = start + raw.length;
        if (start >= offset && end <= offset + length) {
          yield { line, start: start - offset, end: end - offset, text: raw.slice(String(line).length + 2) };
        }
        start = end + 1;
      }
    }
    return;
  }
  const ranged = args.start_line !== undefined || args.end_line !== undefined;
  const numbered = ranged ? numberedRead(result) : undefined;
  if (args.match !== undefined || (ranged && !numbered)) return;
  const original = numbered?.text ?? result;
  const pageEnd = offset + length;
  const bodyStart = result.length - original.length;
  let line = numbered?.start ?? 1;
  for (const row of original.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    const start = bodyStart + row.index;
    if (start >= pageEnd) break;
    const raw = row[0].replace(/(?:\r\n|\r|\n)$/, "");
    const end = start + raw.length;
    if (start >= offset && end <= pageEnd) {
      yield { line, start: start - offset, end: end - offset,
        text: numbered ? raw.slice(String(line).length + 2) : raw };
    }
    line++;
  }
}

/** Complete numbered source rows in an exact observation, including evidence pages. */
export function recordedSourceLineNumbers(evidence: ToolEvidence, offset = 0, content = evidence.result): number[] {
  const args = evidence.arguments;
  const grouped = hasGroupedSource(args);
  if (evidence.name !== "read_file" || evidence.status !== "completed" || args.outline === true ||
      (!grouped && (args.match !== undefined || (args.start_line === undefined && args.end_line === undefined))) ||
      evidence.result.slice(offset, offset + content.length) !== content) return [];
  return Array.from(recordedFileRows(evidence, offset, content.length), row => row.line);
}

function matchingSourceLines(rows: readonly string[], start: number, priorReads: readonly VisibleRead[]) {
  const covered = new Map<number, LineReference>();
  const segments = new Map<string, { read: VisibleRead; line: number }>();
  for (const read of priorReads) {
    for (const [line, text] of read.lines) {
      const second = read.lines.get(line + 1);
      const third = read.lines.get(line + 2);
      if (second !== undefined && third !== undefined) {
        segments.set(`${text}\n${second}\n${third}`, { read, line });
      }
    }
  }
  // Require three exact adjacent lines when matching a block that moved.
  for (let index = 0; index + 2 < rows.length; index++) {
    const segment = segments.get(`${rows[index]}\n${rows[index + 1]}\n${rows[index + 2]}`);
    if (!segment) continue;
    let length = 3;
    while (index + length < rows.length && rows[index + length] === segment.read.lines.get(segment.line + length)) {
      length++;
    }
    for (let offset = 0; offset < length; offset++) {
      covered.set(start + index + offset, { id: segment.read.id, line: segment.line + offset });
    }
    index += length - 1;
  }
  for (const read of priorReads) {
    for (const [line, text] of read.lines) {
      if (!covered.has(line) && rows[line - start] === text) covered.set(line, { id: read.id, line });
    }
  }
  return covered;
}

const FILE_PREVIEW_BYTES = 8 * 1024;
const FILE_BATCH_PREVIEW_BYTES = 12 * 1024;
const EXACT_FILE_BATCH_BYTES = 32 * 1024;
const MIN_FILE_PREVIEW_BYTES = 3 * 1024;
const WORKING_SET_FILE_PREVIEW_BYTES = 1536;
const FIRST_RANGE_BYTES = 3 * 1024;
const REPEATED_FILE_PREVIEW_BYTES = 1024;
const PRECISE_READ_LINES = 32;
const WIDE_READ_LINES = 50;
const MAX_INDEXED_READ_BYTES = 2 * 1024 * 1024;
const MIN_RECORDED_PAGE_SAVINGS = 2 * 1024;
const MIN_EXACT_RANGE_REUSE_SAVINGS = 1536;
const MIN_RANGE_DISPLAY_SAVINGS = 64;

/** A complete numbered range can carry its bounds once and keep the exact source text. */
export function unnumberedRecordedRange(result: string): string | undefined {
  const page = numberedRead(result);
  if (!page || page.rows.length < PRECISE_READ_LINES) return;
  const content = page.rows.map((row, index) => row.slice(String(page.start + index).length + 2)).join("\n");
  return `${page.header}\n[Exact source text for the range above follows without the display line numbers. The numbered result remains in task evidence.]\n${content}`;
}

/** Expose exact lines on demand while keeping the original reads in the ledger. */
export class StandardReadPreview {
  private visible = new WeakMap<ContextMessage, VisibleRead>();
  private visibleEvidencePages = new WeakMap<ContextMessage, VisibleRead>();
  private indexedReads = new Map<string, VisibleRead[]>();
  private indexedBytes = 0;

  rememberRecordedResult(message: ContextMessage, evidence: ToolEvidence, version: { file: string; sha256: string }, pageId: string,
    offset: number, content: string): void {
    if (evidence.result.slice(offset, offset + content.length) !== content) return;
    const lines = new Map<number, string>();
    for (const row of recordedFileRows(evidence, offset, content.length)) lines.set(row.line, row.text);
    if (lines.size) this.visibleEvidencePages.set(message, { ...version, id: pageId, lines });
  }

  /** Keep new text and partial lines verbatim, citing only whole lines still visible. */
  projectRecordedResult(evidence: ToolEvidence, file: string, offset: number, content: string,
    history: readonly ContextMessage[], minSavings = MIN_RECORDED_PAGE_SAVINGS):
      { content: string; sources?: ContextMessage[] } {
    if (hasGroupedSource(evidence.arguments)) return { content };
    const visible = history.flatMap(message => {
      const read = this.visibleEvidencePages.get(message) ?? this.visible.get(message);
      return read?.file === file && read.lines.size > 0 && wasPromptDispatched(message) ? [{ ...read, message }] : [];
    }).slice(-16);
    if (!visible.length) return { content };
    const rows = [...recordedFileRows(evidence, offset, content.length)];
    if (!rows.length) return { content };
    const covered = matchingSourceLines(rows.map(row => row.text), rows[0].line, visible);
    const used = new Set<string>();
    const parts: string[] = [];
    let cursor = 0;
    for (let index = 0; index < rows.length; index++) {
      const first = rows[index];
      const donor = covered.get(first.line);
      if (!donor) continue;
      let endIndex = index;
      while (endIndex + 1 < rows.length) {
        const row = rows[endIndex + 1];
        const next = covered.get(row.line);
        if (next?.id !== donor.id || next.line !== donor.line + row.line - first.line) break;
        endIndex++;
      }
      const last = rows[endIndex];
      const description = donor.line === first.line ? "were shown in"
        : `match lines ${donor.line}-${donor.line + last.line - first.line} shown in`;
      const reference = `[Source lines ${first.line}-${last.line} ${description} task evidence ${donor.id}.]`;
      if (Buffer.byteLength(reference) < Buffer.byteLength(content.slice(first.start, last.end))) {
        parts.push(content.slice(cursor, first.start), reference);
        cursor = last.end;
        used.add(donor.id);
      }
      index = endIndex;
    }
    const projection = parts.join("") + content.slice(cursor);
    return Buffer.byteLength(content) - Buffer.byteLength(projection) >= minSavings
      ? { content: projection, sources: visible.filter(read => used.has(read.id)).map(read => read.message) }
      : { content };
  }

  project(message: ContextMessage, evidence: ToolEvidence, history: readonly ContextMessage[],
    version?: { file: string; sha256: string }, fileReadsInBatch = 1, boundedWorkingSet = false,
    preferExactRange = false): string {
    const { arguments: args, result, id } = evidence;
    if (hasGroupedSource(args)) {
      const grouped = groupedRead(result);
      if (version && grouped?.sha256 === version.sha256) {
        const read = { ...version, id, lines: new Map<number, string>() };
        for (const { line, text } of recordedFileRows(evidence, 0, result.length)) read.lines.set(line, text);
        const shown = boundedWorkingSet ? this.projectGrouped(message, read, grouped, result, history) : result;
        this.visible.set(message, read);
        this.remember(read);
        return shown;
      }
      return result;
    }
    const ranged = args.start_line !== undefined || args.end_line !== undefined;
    const page = ranged ? numberedRead(result) : undefined;
    const narrow = page && page.end - page.start + 1 <= PRECISE_READ_LINES;
    const wide = !page || page.end - page.start + 1 > WIDE_READ_LINES;
    // Leave room for useful lines from each file when the model reads several at once.
    const previewAllowance = boundedWorkingSet && wide ? WORKING_SET_FILE_PREVIEW_BYTES : Math.min(FILE_PREVIEW_BYTES,
      Math.max(MIN_FILE_PREVIEW_BYTES, Math.floor(FILE_BATCH_PREVIEW_BYTES / Math.max(1, fileReadsInBatch))));
    const file = version?.file ?? page?.file ?? String(args.path ?? "");
    const sha256 = ranged ? page?.sha256 : version?.sha256;
    const rows = page
      ? page.rows.map((row, index) => row.slice(String(page.start + index).length + 2))
      : result.split(/\r\n|\n|\r/);
    const start = page?.start ?? 1;
    const end = page?.end ?? rows.length;
    const resultBytes = Buffer.byteLength(result);
    const fullRows = () => new Map<number, string>(sha256 ? rows.map((text, index) => [start + index, text]) : []);
    const remember = (lines: Map<number, string>): void => {
      if (!sha256) return;
      const read = { file, id, sha256, lines };
      this.visible.set(message, read);
      this.remember(read);
    };
    const exactPage = args.full_output === true || (preferExactRange && resultBytes <= FILE_PREVIEW_BYTES &&
      resultBytes * fileReadsInBatch <= FILE_BATCH_PREVIEW_BYTES);
    if (exactPage && page) {
      if (!version || page.sha256 !== version.sha256) return result;
      const allowance = Math.floor(EXACT_FILE_BATCH_BYTES / Math.max(1, fileReadsInBatch));
      if (resultBytes > allowance) {
        // A smaller display page needs its own continuation. Keep ledger offsets tied to the original.
        const display = exactFilePage(page, rows, allowance);
        remember(new Map(rows.slice(0, display.count).map((text, index) => [start + index, text])));
        return unnumberedRecordedRange(display.result) ?? display.result;
      }
      const exact = unnumberedRecordedRange(result) ?? result;
      // Only refer to dispatched source. If packing removes it, send every requested line.
      const projection = this.projectRecordedResult(evidence, file, 0, result, history, MIN_EXACT_RANGE_REUSE_SAVINGS);
      if (projection.sources && Buffer.byteLength(projection.content) < Buffer.byteLength(exact)) {
        trackEvidenceProjection(message, `${exact}\n[Task evidence: ${id}; status=completed]`, projection.sources,
          () => this.visible.set(message, { ...version, id, lines: fullRows(), restored: true }));
        return projection.content;
      }
      remember(fullRows());
      return exact;
    }
    const visiblePages = new Map<string, ContextMessage>();
    const priorReads = sha256 && resultBytes > 1024 ? [...new Set([
      ...history.flatMap(prior => {
        const direct = this.visible.get(prior);
        if (direct) return direct.file === file && (!direct.restored || wasPromptDispatched(prior)) ? [direct] : [];
        const page = this.visibleEvidencePages.get(prior);
        if (page?.file !== file || !wasPromptDispatched(prior)) return [];
        visiblePages.set(page.id, prior);
        return [page];
      }),
      // Narrow reads usually provide exact old_text, so use only what's still visible.
      ...(narrow ? [] : this.indexedReads.get(file) ?? []),
    ])] : [];
    // A moderately sized, explicit first range can answer the question in
    // one call. Keep the stricter preview for whole files and crowded batches.
    const firstRangeBytes = boundedWorkingSet && page
      ? Math.min(FIRST_RANGE_BYTES, Math.floor(FILE_BATCH_PREVIEW_BYTES / Math.max(1, fileReadsInBatch))) : 0;
    const header = page?.header ?? `[File ${file}${sha256 ? `; sha256=${sha256}` : ""}; recorded lines ${start}-${end}]`;
    const continuation = "[For exact recorded text, use read_task_evidence with the task evidence ID below, field=result, offset=";
    const fullDisplay = () => {
      if (!ranged && sha256) return `${header}\n${result}`;
      const compact = boundedWorkingSet && page ? unnumberedRecordedRange(result) : undefined;
      return compact && Buffer.byteLength(compact) + MIN_RANGE_DISPLAY_SAVINGS < resultBytes ? compact : result;
    };
    const render = (covered: Map<number, LineReference>) => {
      const sources = new Set<ContextMessage>();
      const previewBytes = boundedWorkingSet && wide && covered.size ? REPEATED_FILE_PREVIEW_BYTES : previewAllowance;
      if (!covered.size && resultBytes <= Math.max(previewBytes, firstRangeBytes)) {
        return { content: fullDisplay(), exact: fullRows(), sources };
      }
      const exact = new Map<number, string>();
      const lines = [header];
      let remaining = previewBytes - Buffer.byteLength(header + continuation) - 96;
      let line = start;
      let linePrefixLength = 0;
      while (line <= end) {
        const reference = covered.get(line);
        let last = line;
        if (reference) {
          while (covered.get(last + 1)?.id === reference.id &&
                 covered.get(last + 1)?.line === reference.line + last + 1 - line) last++;
        }
        const shifted = reference && reference.line !== line
          ? ` lines ${reference.line}-${reference.line + last - line} in` : "";
        const text = reference ? `[Lines ${line}-${last} match${shifted} task evidence ${reference.id}.]`
          : `${line}: ${rows[line - start]}`;
        const bytes = Buffer.byteLength(text) + 1;
        if (bytes > remaining) {
          // Keep a long line's beginning without treating it as a complete row.
          const suffix = " [line continues in task evidence]";
          if (!reference && lines.length === 1 && remaining > 128) {
            const slice = Buffer.from(text).subarray(0, remaining - Buffer.byteLength(suffix) - 1);
            const prefix = new TextDecoder("utf-8").decode(slice, { stream: true });
            lines.push(prefix + suffix);
            linePrefixLength = page ? prefix.length : prefix.length - String(line).length - 2;
          }
          break;
        }
        lines.push(text);
        remaining -= bytes;
        if (reference) {
          const source = visiblePages.get(reference.id);
          if (source) sources.add(source);
        } else if (sha256) exact.set(line, rows[line - start]);
        line = last + 1;
      }
      if (line <= end) {
        const rawRows = page?.rows ?? rows;
        let offset = page ? page.header.length + 1 : 0;
        for (let index = 0; index < line - start; index++) {
          offset += rawRows[index].length;
          offset += result.startsWith("\r\n", offset) ? 2 : 1;
        }
        lines.push(`[Preview omits lines ${line}-${end}.] ${continuation}${offset + linePrefixLength} and follow next_offset.]`);
      }
      const content = lines.join("\n");
      if (resultBytes <= previewBytes && Buffer.byteLength(content) >= resultBytes) {
        return { content: fullDisplay(), exact: fullRows(), sources: new Set<ContextMessage>() };
      }
      return { content, exact, sources };
    };
    const rendered = render(priorReads.length ? matchingSourceLines(rows, start, priorReads) : new Map());
    if (rendered.sources.size) {
      const fallback = render(matchingSourceLines(rows, start, priorReads.filter(read => !visiblePages.has(read.id))));
      trackEvidenceProjection(message, `${fallback.content}\n[Task evidence: ${id}; status=completed]`, [...rendered.sources]);
      // Index only exact rows shared by both possible dispatches.
      for (const [line, text] of rendered.exact) if (fallback.exact.get(line) !== text) rendered.exact.delete(line);
    }
    remember(rendered.exact);
    return rendered.content;
  }

  private projectGrouped(message: ContextMessage, read: VisibleRead, grouped: NonNullable<ReturnType<typeof groupedRead>>,
    result: string, history: readonly ContextMessage[]): string {
    const ranges = grouped.ranges.map(({ start, rows }) => ({ start,
      text: rows.map((row, index) => row.slice(String(start + index).length + 2)) }));
    const compact = `${grouped.header}\n${ranges.map(({ start, text }) => sourceSection(start, text)).join("\n")}`;
    const exact = Buffer.byteLength(compact) + MIN_RANGE_DISPLAY_SAVINGS < Buffer.byteLength(result) ? compact : result;
    const donors = history.flatMap(previous => {
      const source = this.visibleEvidencePages.get(previous) ?? this.visible.get(previous);
      return source?.file === read.file && source.sha256 === read.sha256 && wasPromptDispatched(previous)
        ? [{ source, previous }] : [];
    }).slice(-16).reverse();
    if (!donors.length) return exact;

    const sections = [grouped.header];
    const sources = new Set<ContextMessage>();
    const reused: number[] = [];
    for (const { start, text } of ranges) {
      let literalStart = 0;
      for (let first = 0; first < text.length; first++) {
        let end = first;
        let donor: (typeof donors)[number] | undefined;
        for (const candidate of donors) {
          let next = first;
          while (next < text.length && candidate.source.lines.get(start + next) === text[next]) next++;
          if (next > end) { donor = candidate; end = next; }
        }
        if (!donor) continue;
        const reference = `[Source lines ${start + first}-${start + end - 1} were shown in task evidence ${donor.source.id}.]`;
        if (Buffer.byteLength(text.slice(first, end).join("\n")) > Buffer.byteLength(reference)) {
          if (literalStart < first) sections.push(sourceSection(start + literalStart, text.slice(literalStart, first)));
          sections.push(reference);
          sources.add(donor.previous);
          for (let index = first; index < end; index++) reused.push(start + index);
          literalStart = end;
        }
        first = end - 1;
      }
      if (literalStart < text.length) sections.push(sourceSection(start + literalStart, text.slice(literalStart)));
    }
    const projected = sections.join("\n");
    if (!sources.size || Buffer.byteLength(projected) + MIN_RANGE_DISPLAY_SAVINGS >= Buffer.byteLength(exact)) return exact;
    const restored = { ...read, lines: new Map(read.lines), restored: true };
    trackEvidenceProjection(message, `${exact}\n[Task evidence: ${read.id}; status=completed]`, [...sources],
      () => this.visible.set(message, restored));
    // Only index literal lines while the message contains references.
    for (const line of reused) read.lines.delete(line);
    return projected;
  }

  private remember(read?: VisibleRead): void {
    if (!read?.lines.size) return;
    let versions = this.indexedReads.get(read.file);
    if (!versions) this.indexedReads.set(read.file, versions = []);
    versions.push(read);
    for (const text of read.lines.values()) this.indexedBytes += Buffer.byteLength(text);
    while (this.indexedBytes > MAX_INDEXED_READ_BYTES && this.indexedReads.size) {
      const oldestFile = this.indexedReads.keys().next().value!;
      const oldestVersion = this.indexedReads.get(oldestFile)!.shift()!;
      for (const text of oldestVersion.lines.values()) this.indexedBytes -= Buffer.byteLength(text);
      if (!this.indexedReads.get(oldestFile)!.length) this.indexedReads.delete(oldestFile);
    }
  }
}

/** Observations from real, approved independent reads; never new executions. */
export class StandardReadCache {
  private files = new Map<string, ReadVersion>();
  remember(file: string, sha256: string, content: string, evidenceId: string): boolean {
    const page = numberedRead(content);
    if (!page || page.sha256 !== sha256 || !evidenceId) return false;
    const { start, end, totalLines, text } = page;
    let version = this.files.get(file);
    if (!version || version.sha256 !== sha256 || version.totalLines !== totalLines) {
      version = { sha256, totalLines, pages: [] }; this.files.set(file, version);
    }
    version.pages.push({ evidenceId, start, end, text });
    return true;
  }
  read(file: string, sha256: string, start: number, end: number): CachedReviewRead | undefined {
    const version = this.files.get(file);
    if (!version || version.sha256 !== sha256) return;
    const lines = new Map<number, { text: string; evidenceId: string }>();
    for (const page of version.pages) page.text.split("\n").forEach((text, i) => lines.set(page.start + i, { text, evidenceId: page.evidenceId }));
    const stop = Math.min(end, version.totalLines), ids = new Set<string>(), selected: string[] = [];
    if (start > version.totalLines) {
      // EOF only answers a redundant request after this entire version was read.
      for (let i = 1; i <= version.totalLines; i++) {
        const row = lines.get(i); if (!row) return; ids.add(row.evidenceId);
      }
      return { content: JSON.stringify({ source: "independent_read_cache", file, sha256, total_lines: version.totalLines,
        eof: true, content: "Requested range is beyond EOF. This complete file version was previously read; use the original evidence to inspect any omitted details.",
        original_evidence_ids: [...ids] }), evidenceIds: [...ids], eof: true };
    }
    for (let i = start; i <= stop; i++) {
      const row = lines.get(i); if (!row) return;
      selected.push(row.text); ids.add(row.evidenceId);
    }
    let content = JSON.stringify({ source: "independent_read_cache", file, sha256, lines: [start, stop], total_lines: version.totalLines,
      content: selected.join("\n"), original_evidence_ids: [...ids], note: "Reused observation; no new read or independent check was executed." });
    if (content.length > 12_000) {
      let excerpt = content.slice(0, 5000);
      const page = () => JSON.stringify({ source: "independent_read_cache", file, sha256, original_evidence_ids: [...ids],
        excerpt, truncated: true, full_record_tool: "read_task_evidence", note: "Page through the original evidence IDs for any omitted details; no new independent execution." });
      content = page();
      while (content.length > 12_000 && excerpt.length) { excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2)); content = page(); }
    }
    return { content, evidenceIds: [...ids], eof: false };
  }
  index(current: (file: string) => string | null): unknown[] {
    return [...this.files].filter(([file, version]) => current(file) === version.sha256).map(([file, version]) => ({
      file, sha256: version.sha256, total_lines: version.totalLines,
      ranges: version.pages.map(page => ({ start: page.start, end: page.end, evidence_id: page.evidenceId })),
    }));
  }
}
