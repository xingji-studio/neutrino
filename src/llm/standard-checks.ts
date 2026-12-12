import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileHash } from "./editing.js";
import type { TaskRuntime, ToolEvidence } from "./runtime.js";
import type { ToolDefinition } from "./tools.js";

const PROJECT_CHECK_SCRIPT = /^(?:npm|pnpm|yarn|bun)[ \t]+(?:run[ \t]+)?(build|check|typecheck|test)$/;
const PROJECT_TEST_SCRIPT = /^(?:npm|pnpm|yarn|bun)[ \t]+(?:run[ \t]+)?test(?:[ \t]+--)?(?:[ \t]+(?:--runInBand|--ci|--silent))+$/;
const PROJECT_TYPECHECK = /^(?:(?:npx|bunx|pnpm[ \t]+exec)[ \t]+)?tsc(?:[ \t]+(?:--noEmit|--pretty(?:[ \t]+(?:true|false))?|(?:-p|--project)[ \t]+[\w./\\-]+))*$/;
const PROJECT_TEST = /^(?:(?:npx|bunx|pnpm[ \t]+exec)[ \t]+)?(?:jest(?:[ \t]+(?:--ci|--runInBand|--silent))*|vitest[ \t]+run)$/;

export function projectScript(command: string) {
  return PROJECT_TEST_SCRIPT.test(command) ? "test" : PROJECT_CHECK_SCRIPT.exec(command)?.[1];
}

/** Only a successful chain of direct checks establishes a result for each step. */
export function projectCheckSteps(entry: ToolEvidence, root: string) {
  const { command, cwd, background } = entry.arguments;
  if (entry.name !== "run_command" || background === true || typeof command !== "string" || command.length > 300 ||
      (cwd !== undefined && (typeof cwd !== "string" || path.resolve(root, cwd) !== root))) return [];
  const source = command.trim();
  const directory = /^cd[ \t]+([\w./:\\-]+)[ \t]*&&[ \t]*/.exec(source);
  if (directory && path.resolve(root, directory[1]) !== root) return [];
  const direct = directory ? source.slice(directory[0].length) : source;
  const steps: { kind: string; command: string }[] = [];
  for (const segment of direct.split(/[ \t]*&&[ \t]*/)) {
    const kind = projectCheckKind(segment, root);
    if (!kind) return [];
    steps.push({ kind, command: segment });
  }
  return steps;
}

function projectCheckKind(direct: string, root: string) {
  const script = projectScript(direct);
  if (script === "test" || PROJECT_TEST.test(direct)) return "test";
  if (script) return "build_or_typecheck";
  if (!PROJECT_TYPECHECK.test(direct)) return;
  const projects = direct.matchAll(/(?:^|[ \t])(?:-p|--project)[ \t]+([\w./\\-]+)/g);
  for (const [, config] of projects) {
    const relative = path.relative(root, path.resolve(root, config));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
  }
  return "build_or_typecheck";
}

export const STANDARD_CHECK_TOOLS = new Set(["create_check_workspace", "run_task_check"]);
export const STANDARD_CHECK_DEFINITIONS: ToolDefinition[] = [
  { type: "function", function: { name: "create_check_workspace", description: "Allocate empty project test directories retained for audit. Use case_names for a path and workspace_id per variant or clean rerun. Point configurable outputs at the case path. project_root defaults to the last observed manifest's directory or the session directory.", parameters: {
    type: "object", properties: { label: { type: "string" }, project_root: { type: "string" },
      case_names: { type: "array", items: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,39}$" }, minItems: 1, maxItems: 16, uniqueItems: true },
      shared_input_paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64,
        description: "Observed files common to the workspace and all its cases. Each check binds current hashes." },
      reason: { type: "string" } }, required: ["reason"],
  } } },
  { type: "function", function: { name: "run_task_check", description: "Run a check in the case identified by workspace_id. Invoke the checker directly using its declared absolute path when it lives outside the case. Shell pipes and || fallbacks can hide its exit status. Use an empty case for a clean rerun. Declare all inputs, including the checker and implementation, via shared_input_paths and input_paths. Use paths observed by file tools, including read_file with match. Runtime captures before/after hashes and fixture contents. Group related assertions. Use reuse:true only for identical commands, inputs and environment. Use independent:true for required separate runs. Cached results cannot establish new executions or semantic coverage.", parameters: {
    type: "object", properties: { workspace_id: { type: "string" }, command: { type: "string" },
      input_paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 64,
        description: "Additional observed dependencies. A relative path to the invoked checker resolves from the case directory. Required if there are no shared inputs." },
      requirement_ids: { type: "array", items: { type: "string" }, description: "Acceptance inventory IDs this check exercises. Include observed delivered artifacts in input_paths when checking their contents." },
      reuse: { type: "boolean" }, independent: { type: "boolean" }, reason: { type: "string" },
    }, required: ["workspace_id", "command", "reason"],
  } } },
];

interface SnapshotFile { sha256: string; bytes: number; text?: string }
interface CheckWorkspace { directory: string; label: string; sharedInputs?: ReadonlyMap<string, string> }
const CHECKER_INVOCATION = /^(?:node|bun|python(?:3)?|sh|bash)\s+(?:(?:--test|--no-warnings|-[Bu])\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s|$)/i;
const SNAPSHOT_LIMIT = 4_000_000;
interface PreparedWorkspace {
  id: string;
  root: string;
  requestedRoot: string;
  directory: string;
  cases: Array<CheckWorkspace & { id: string }>;
}
export interface CheckSnapshot { digest: string; files: Record<string, SnapshotFile> }
export interface RecordedCheck {
  id: string; evidenceId?: string; workspaceId: string; command: string;
  inputs: Map<string, string>; snapshot: CheckSnapshot; passed: boolean; inputsStable: boolean;
  result: string; environmentHash: string; independent: boolean; checkerPath?: string;
}

function assertSnapshotDirectory(directory: string): void {
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory) {
    throw new Error("Check workspace changed or resolves through a symlink");
  }
}

function mergeInputPaths(shared: Iterable<string>, additional: unknown): unknown {
  if (additional === undefined) return [...shared];
  if (!Array.isArray(additional)) return additional;
  return [...new Set([...shared, ...additional])];
}

function workspaceCommandPrefix(directory: string): string {
  return `cd '${directory.replace(/'/g, "'\\''")}' && `;
}

export function readSnapshotInput(target: string, maxBytes: number): Buffer {
  const before = fs.lstatSync(target);
  if (!before.isFile() || fs.realpathSync(target) !== target) throw new Error("Check snapshots require canonical regular files");
  if (before.size > maxBytes) throw new Error("Check input snapshot exceeds 4 MB; use a smaller fixture");
  const content = fs.readFileSync(target);
  const after = fs.lstatSync(target);
  if (fs.realpathSync(target) !== target || after.ino !== before.ino || after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs || content.length !== before.size) {
    throw new Error("Check input changed while snapshotting");
  }
  return content;
}

/** Runtime-owned workspaces and immutable test inputs. No shell command is assumed to have complete dependencies. */
export class StandardChecks {
  private workspaces = new Map<string, CheckWorkspace>();
  private records = new Map<string, RecordedCheck>();
  private evidence = new Map<string, RecordedCheck>();
  private prepared = new Map<string, PreparedWorkspace>();
  constructor(private runtime: TaskRuntime, private authorizedFile: (raw: string) => string | undefined,
    private projectRoot: () => string = () => runtime.cwd) {}

  private prepare(args: Record<string, unknown>) {
    const key = JSON.stringify(args);
    const prior = this.prepared.get(key);
    if (prior) return prior;
    if (args.project_root !== undefined && (typeof args.project_root !== "string" || !args.project_root.trim())) throw new Error("project_root must be an existing project directory");
    const names = args.case_names;
    if (names !== undefined && (!Array.isArray(names) || !names.length || names.length > 16 || new Set(names).size !== names.length ||
      names.some(name => typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)))) {
      throw new Error("case_names must contain 1-16 unique lowercase names using letters, digits, hyphens or underscores");
    }
    const requestedRoot = path.resolve(this.runtime.cwd, typeof args.project_root === "string" ? args.project_root : this.projectRoot());
    const root = fs.realpathSync(requestedRoot);
    if (!fs.statSync(root).isDirectory()) throw new Error("project_root must be an existing project directory");
    const id = randomUUID(), directory = path.join(root, `.neutrino-check-${id}`);
    const cases = (Array.isArray(names) ? names : []).map(label => ({
      id: randomUUID(), label, directory: path.join(directory, `case-${label}`),
    }));
    const prepared = { id, root, requestedRoot, directory, cases };
    if (this.prepared.size >= 16) this.prepared.delete(this.prepared.keys().next().value!);
    this.prepared.set(key, prepared);
    return prepared;
  }

  create(args: Record<string, unknown>): string {
    this.runtime.check();
    const { id, root, requestedRoot, directory, cases } = this.prepare(args);
    this.prepared.delete(JSON.stringify(args));
    if (fs.realpathSync(requestedRoot) !== root) throw new Error("Check project directory changed after approval; request a new workspace");
    this.runtime.assertTool("write_file", { path: directory });
    for (const item of cases) this.runtime.assertTool("write_file", { path: item.directory });
    const sharedInputs = args.shared_input_paths === undefined ? undefined : this.resolveInputs(args.shared_input_paths);
    const shared = sharedInputs ? { shared_input_paths: [...new Set(sharedInputs.values())] } : {};
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      for (const item of cases) fs.mkdirSync(item.directory, { mode: 0o700 });
    } catch (error) {
      if (["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw new Error(`Check workspace directory is not writable: ${root}. Select the intended authorized project with create_check_workspace.project_root; no implementation check ran.`, { cause: error });
      }
      throw error;
    }
    const workspace = { directory, label: String(args.label ?? "check").slice(0, 120), sharedInputs };
    this.workspaces.set(id, workspace);
    this.runtime.note("standard_check_workspace", { id, directory, label: workspace.label, ...shared });
    for (const { id: caseId, ...child } of cases) {
      this.workspaces.set(caseId, { ...child, sharedInputs });
      this.runtime.note("standard_check_workspace", { id: caseId, ...child, parentId: id, ...shared });
    }
    return JSON.stringify({ workspace_id: id, path: directory, project_root: root, label: workspace.label, retained_for_audit: true, ...shared,
      ...(cases.length ? { cases: cases.map(item => ({ name: item.label, workspace_id: item.id, path: item.directory })) } : {}) });
  }

  workspaceApprovalArguments(args: Record<string, unknown>): Record<string, unknown> {
    try {
      const { directory, cases } = this.prepare(args);
      return { ...args, path: directory, ...(cases.length ? { case_paths: cases.map(item => item.directory) } : {}) };
    } catch { return { ...args, path: path.resolve(this.runtime.cwd, typeof args.project_root === "string" ? args.project_root : this.projectRoot()) }; }
  }

  approvalArguments(args: Record<string, unknown>): Record<string, unknown> {
    const workspace = this.workspaces.get(String(args.workspace_id ?? ""));
    if (!workspace || typeof args.command !== "string" || !args.command.trim()) return args;
    const declaredInputs = workspace.sharedInputs ? { input_paths: mergeInputPaths(workspace.sharedInputs.keys(), args.input_paths) } : {};
    const relative = path.relative(fs.realpathSync(this.runtime.cwd), workspace.directory);
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      return { ...args, ...declaredInputs, cwd: workspace.directory };
    }
    return { ...args, ...declaredInputs, cwd: undefined, command: workspaceCommandPrefix(workspace.directory) + args.command };
  }

  workspaceInputPaths(args: Record<string, unknown>): unknown {
    const shared = this.workspaces.get(String(args.workspace_id ?? ""))?.sharedInputs;
    return shared && mergeInputPaths(shared.values(), args.input_paths);
  }

  isWorkspacePath(file: string): boolean {
    for (const { directory } of this.workspaces.values()) {
      const relative = path.relative(directory, file);
      if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return true;
    }
    return false;
  }
  private snapshot(directory: string, sharedChecker?: string): CheckSnapshot {
    assertSnapshotDirectory(directory);
    const files: Record<string, SnapshotFile> = Object.create(null);
    let bytes = 0, count = 0;
    const capture = (target: string) => {
      if (++count > 512) throw new Error("Check workspace exceeds the 512-file snapshot limit");
      const content = readSnapshotInput(target, SNAPSHOT_LIMIT - bytes);
      bytes += content.length;
      const text = content.toString("utf8");
      files[path.relative(directory, target)] = { sha256: fileHash(content), bytes: content.length,
        ...(Buffer.from(text).equals(content) ? { text } : {}) };
    };
    const visit = (folder: string): void => {
      this.runtime.check();
      for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const target = path.join(folder, entry.name);
        if (entry.isSymbolicLink()) throw new Error("Check input snapshots cannot follow symlinks");
        if (entry.isDirectory()) { visit(target); continue; }
        if (!entry.isFile()) throw new Error("Check snapshots support regular files only");
        capture(target);
      }
    };
    visit(directory);
    if (sharedChecker) capture(sharedChecker);
    const digest = fileHash(JSON.stringify(Object.entries(files).map(([name, file]) => [name, file.sha256])));
    return { digest, files };
  }

  private changedSnapshotInputs(directory: string, snapshot: CheckSnapshot): string[] {
    assertSnapshotDirectory(directory);
    const changed: string[] = [];
    for (const [name, original] of Object.entries(snapshot.files)) {
      this.runtime.check();
      try {
        const current = readSnapshotInput(path.resolve(directory, name), original.bytes);
        if (fileHash(current) === original.sha256) continue;
      } catch { /* A missing, replaced or unreadable input cannot establish stability. */ }
      changed.push(name);
    }
    return changed;
  }

  private resolveInputs(raw: unknown, checker?: { workspace: CheckWorkspace; file: string }): Map<string, string> {
    if (!Array.isArray(raw) || !raw.length || raw.length > 64 || raw.some(v => typeof v !== "string")) throw new Error("Supply 1-64 previously observed input_paths");
    const inputs = new Map<string, string>();
    const missing = [];
    for (const value of raw) {
      const isCheckerPath = checker && !path.isAbsolute(value) && !checker.workspace.sharedInputs?.has(value) &&
        path.resolve(checker.workspace.directory, value) === checker.file;
      const requested = isCheckerPath ? checker.file : value;
      const file = this.authorizedFile(requested);
      if (!file) { missing.push(requested); continue; }
      this.runtime.assertTool("read_file", { path: file });
      inputs.set(value, file);
    }
    if (missing.length) throw new Error(`Check inputs must first be observed through authorized file tools. Read the missing paths together: ${JSON.stringify(missing)}`);
    return inputs;
  }
  private environment(): string {
    return fileHash(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
      env: Object.fromEntries(Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))) }));
  }
  private current(inputs: Map<string, string>): boolean {
    return [...inputs].every(([file, hash]) => { try { return fs.realpathSync(file) === file && fs.lstatSync(file).isFile() && fileHash(fs.readFileSync(file)) === hash; } catch { return false; } });
  }

  /** Resolve the actual cwd and authorized inputs before an approval or execution. */
  validateCheck(args: Record<string, unknown>) {
    const workspaceId = String(args.workspace_id ?? "");
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      const recent = [...this.workspaces].slice(-8).map(([workspace_id, { label }]) => ({ workspace_id, label }));
      throw new Error(`Unknown check workspace. Use a workspace_id returned by create_check_workspace.${recent.length ? ` Recent workspaces: ${JSON.stringify(recent)}` : " Create a workspace first."}`);
    }
    if (typeof args.command !== "string" || !args.command.trim()) throw new Error("A concrete check command is required");
    // Keep existing command and restricted-write policies authoritative.
    this.runtime.assertTool("run_command", args);
    const command = args.command.trim();
    const prefix = workspaceCommandPrefix(workspace.directory);
    const invocation = CHECKER_INVOCATION.exec(command.startsWith(prefix) ? command.slice(prefix.length).trimStart() : command);
    const script = invocation && (invocation[1] ?? invocation[2] ?? invocation[3]);
    const scriptFile = script && !script.startsWith("-") ? path.resolve(workspace.directory, script) : undefined;
    const checker = scriptFile && fs.existsSync(scriptFile) ? { workspace, file: scriptFile } : undefined;
    const resolvedInputs = this.resolveInputs(args.input_paths, checker);
    for (const [requested, file] of workspace.sharedInputs ?? []) {
      if (resolvedInputs.get(requested) !== file) throw new Error("A shared check input now points to another file. Allocate a new workspace with the intended inputs.");
    }
    if (script && scriptFile && !path.isAbsolute(script) && !checker) {
      const name = path.basename(script);
      const alternatives = [...new Set(resolvedInputs.values())].filter(file => path.basename(file) === name);
      if (alternatives.length === 1) {
        throw new Error(`Checker ${JSON.stringify(script)} is missing relative to the case directory ${JSON.stringify(workspace.directory)}. ` +
          `Use the declared absolute checker path ${JSON.stringify(alternatives[0])} in the command. The case working directory stays the same.`);
      }
    }
    return { workspaceId, workspace, resolvedInputs, command, scriptFile };
  }

  async run(args: Record<string, unknown>, execute: (command: string, cwd: string) => Promise<string>): Promise<string> {
    this.runtime.assertTool("run_task_check", args);
    const { workspaceId, workspace, resolvedInputs, command, scriptFile } = this.validateCheck(this.approvalArguments(args));
    const inputs = new Map([...new Set(resolvedInputs.values())].map(file => [file, fileHash(fs.readFileSync(file))]));
    const checkerPath = scriptFile ? path.relative(workspace.directory, scriptFile) : undefined;
    const outsideCase = checkerPath === ".." || Boolean(checkerPath && (checkerPath.startsWith(`..${path.sep}`) || path.isAbsolute(checkerPath)));
    const sharedChecker = outsideCase && scriptFile && inputs.has(scriptFile) ? scriptFile : undefined;
    const snapshot = this.snapshot(workspace.directory, sharedChecker);
    if (sharedChecker && checkerPath && snapshot.files[checkerPath]?.sha256 !== inputs.get(sharedChecker)) {
      throw new Error("The shared checker changed while binding its version. Read the current script and retry in the case workspace.");
    }
    const environmentHash = this.environment();
    const prior = [...this.records.values()].reverse().find(r => r.passed && r.inputsStable && r.evidenceId &&
      r.workspaceId === workspaceId && r.command === command && r.environmentHash === environmentHash && r.snapshot.digest === snapshot.digest &&
      JSON.stringify([...r.inputs]) === JSON.stringify([...inputs]) && this.current(r.inputs));
    if (args.reuse === true && args.independent !== true && prior) {
      return JSON.stringify({ reused: true, check_id: prior.id, original_evidence_id: prior.evidenceId,
        result: prior.result, dependency_status: "declared_snapshot; semantic coverage still requires independent review" });
    }
    const id = randomUUID();
    // Full immutable fixture text remains in the journal, not in every model prompt.
    this.runtime.note("standard_check_snapshot", { id, workspaceId, inputs: Object.fromEntries(inputs), snapshot });
    const result = await execute(command, workspace.directory);
    const inputIssues = [];
    try {
      // Files created by the check are outputs. Only pre-run inputs need to match.
      const changed = this.changedSnapshotInputs(workspace.directory, snapshot);
      if (changed.length) inputIssues.push(`Workspace inputs changed: ${JSON.stringify(changed.slice(0, 8))}. Run checks that replace generated files in a fresh case.`);
    } catch (error) { inputIssues.push(`Could not confirm the workspace snapshot after execution: ${error instanceof Error ? error.message : String(error)}`); }
    if ([...(workspace.sharedInputs ?? [])].some(([requested, file]) => this.authorizedFile(requested) !== file)) {
      inputIssues.push("A shared check input changed its file binding during execution.");
    }
    if (!this.current(inputs)) inputIssues.push("At least one declared input changed during execution.");
    if (environmentHash !== this.environment()) inputIssues.push("The check environment changed during execution.");
    const inputsStable = inputIssues.length === 0;
    const passed = inputsStable && !this.runtime.signal.aborted && !/^\[Error:|^Error:|\[exit code: (?!0\])/m.test(result);
    const record: RecordedCheck = { id, workspaceId, command, inputs, snapshot, passed, inputsStable, result,
      environmentHash, independent: args.independent === true, checkerPath };
    this.records.set(id, record);
    const body = JSON.stringify({ check_id: id, passed, inputs_stable: inputsStable, snapshot_id: id,
      declared_dependencies: Object.fromEntries(inputs), dependency_status: "declared_snapshot; external/dynamic dependencies are not automatically established",
      ...(inputIssues.length ? { input_issues: inputIssues } : {}),
      ...(!passed && inputsStable && /\bAssertionError\b|Expected values to be strictly equal/.test(result) ? {
        failure_guidance: "Compare the failing assertion with the original requirement. Fix the implementation or correct an assumption the request does not require, then rerun the check.",
      } : {}),
      result });
    return passed ? body : `[Error: Check failed or its implementation inputs changed]\n${body}`;
  }

  observe(entry: ToolEvidence): void {
    if (entry.name !== "run_task_check") return;
    try {
      const start = entry.result.indexOf("{");
      const value = JSON.parse(entry.result.slice(start));
      const record = this.records.get(value.check_id);
      if (!record) return;
      if (!value.reused) record.evidenceId = entry.id;
      this.evidence.set(entry.id, record);
    } catch { /* Failed/unknown records never become check proof. */ }
  }
  proof(id: string): { current: boolean; record: RecordedCheck } | undefined {
    const record = this.evidence.get(id);
    if (!record) return;
    return { current: record.passed && record.inputsStable && record.environmentHash === this.environment() && this.current(record.inputs), record };
  }
  describe(id: string) {
    const proof = this.proof(id);
    if (!proof) return undefined;
    const { record } = proof;
    const relativeScript = record.checkerPath;
    const source = relativeScript ? record.snapshot.files[relativeScript] : undefined;
    const checkerFile = source?.text !== undefined && relativeScript
      ? { path: relativeScript, sha256: source.sha256, total_characters: source.text.length } : undefined;
    const inline = /^(?:(?:node|bun)\s+(?:-e|--eval)|python(?:3)?\s+-c)(?:\s+|=)(?:"(?:[^"\\]|\\.)*"|'[^']*')$/is.test(record.command);
    return { checker_file: checkerFile, checker_source: checkerFile && source?.text !== undefined && source.text.length <= 8000
        ? { path: checkerFile.path, text: source.text, sha256: checkerFile.sha256, complete: true as const } : null,
      checker_inline_command: inline,
      check_id: record.id, original_evidence_id: record.evidenceId, current: proof.current,
      scope: record.workspaceId, environment_sha256: record.environmentHash, inputs: Object.fromEntries(record.inputs), snapshot_id: record.id,
      command: record.command, dependencies_complete: false, independent_execution_requested: record.independent,
      note: "Runtime-captured declared inputs and immutable fixture snapshot. Review command/code for omitted dependencies and semantic coverage; aliases of one evidence ID are not independent executions." };
  }
  checkerSnapshot(checkId: string, relativePath: string, byteLimit: number) {
    const file = this.records.get(checkId)?.snapshot.files[relativePath];
    if (file?.text === undefined || file.bytes > byteLimit) return;
    return { path: relativePath, sha256: file.sha256, text: file.text, complete: true };
  }
  readSnapshot(args: Record<string, unknown>): string {
    const record = this.records.get(String(args.check_id ?? ""));
    if (!record) return "[Error: unknown check snapshot]";
    const name = typeof args.path === "string" ? args.path : undefined;
    if (!name) return JSON.stringify({ check_id: record.id, files: Object.entries(record.snapshot.files).map(([path, f]) => ({ path, sha256: f.sha256, bytes: f.bytes })) });
    const file = Object.hasOwn(record.snapshot.files, name) ? record.snapshot.files[name] : undefined;
    if (!file || file.text === undefined) return "[Error: unknown or non-text snapshot file]";
    const offset = args.offset ?? 0;
    if (!Number.isSafeInteger(offset) || Number(offset) < 0) return "[Error: invalid snapshot offset]";
    return JSON.stringify({ check_id: record.id, path: name, sha256: file.sha256, total_characters: file.text.length,
      content: file.text.slice(Number(offset), Number(offset) + 12_000), next_offset: Number(offset) + 12_000 < file.text.length ? Number(offset) + 12_000 : null });
  }
}
