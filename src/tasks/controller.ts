import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { GoalState } from "../goal.js";

export interface TaskSpec {
  taskId: string;
  revision: number;
  objective: string;
  latestInput: string;
}
export interface TaskOwner { pid: number; instance: string; startedAt: string; leaseId: string }
export interface TaskRecord {
  spec: TaskSpec;
  attemptId: string;
  owner: TaskOwner;
  state: string;
  phase: string;
  at: string;
  reason?: string;
}
interface Transaction {
  version: 1; seq: number; previous: string; record: TaskRecord;
  event: { type: string; data: unknown }; hash: string;
}
interface AttemptUsage {
  start: TaskRecord;
  goal?: Pick<GoalState, "id" | "tokensUsed"> | null;
  settled: number;
  reservations: Map<number, number>;
}
interface UsageCheckpoint {
  rootRunId?: string;
  counts?: { tokens: number };
}
export interface RecoverableTool { id: string; runId?: string; name: string; arguments: Record<string, unknown>; result?: string; status?: string }
export class TaskOwnershipError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "TaskOwnershipError"; }
}

const INSTANCE = randomUUID();
const STARTED = new Date().toISOString();
const active = new Set<TaskController>();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const continuation = (text: string) => /^(?:开始|继续|接着|接着做|继续做|继续执行|开始吧|继续吧|恢复|重试|go ahead|continue|resume|retry|start)[\s?!？！。.!]*$/i.test(text.trim());
const terminal = (state?: string) => ["completed", "failed", "cancelled", "partial", "blocked", "interrupted"].includes(state ?? "");
const safeToRepeat = new Set(["read_file", "list_files", "web_search", "read_task_evidence", "finish_step", "finish_task", "finish_standard_task"]);

/** EPERM means a process may still exist; uncertainty never permits a second writer. */
export function ownerAlive(owner: TaskOwner): boolean {
  if (owner.pid === process.pid) return owner.instance === INSTANCE;
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function parseOwner(text: string): TaskOwner {
  try {
    const owner = JSON.parse(text) as TaskOwner | null;
    if (owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
        typeof owner.instance === "string" && typeof owner.leaseId === "string" && owner.leaseId) return owner;
  } catch { /* The record cannot identify an owner. */ }
  throw new TaskOwnershipError("owner_unknown", "Task owner record cannot be verified; automatic takeover is blocked");
}

/** Single fsynced transaction contains both the state transition and its event.
 * The checksum chain detects corruption; a torn last record is the only suffix
 * recovery may discard. A partial write is never interpreted as a completion.
 */
export class TaskStore {
  readonly file: string;
  record?: TaskRecord;
  readonly tools = new Map<string, RecoverableTool>();
  private readonly attempts = new Map<string, AttemptUsage>();
  private seq = 0;
  private digest = "";
  private validBytes = 0;
  private torn = false;
  private writeFailure?: TaskOwnershipError;

  constructor(readonly directory: string) {
    this.file = path.join(directory, "events.jsonl");
    if (!fs.existsSync(this.file)) return;
    const bytes = fs.readFileSync(this.file);
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (end < 0) { this.torn = true; break; }
      const text = bytes.subarray(offset, end).toString("utf8");
      let tx: Transaction;
      try { tx = JSON.parse(text) as Transaction; }
      catch { throw new TaskOwnershipError("task_store_corrupt", `Task transaction is corrupt at byte ${offset}`); }
      const { hash: actual, ...payload } = tx;
      if (tx.version !== 1 || tx.seq !== this.seq + 1 || tx.previous !== this.digest || hash(JSON.stringify(payload)) !== actual) {
        throw new TaskOwnershipError("task_store_corrupt", `Task transaction checksum failed at byte ${offset}`);
      }
      this.apply(tx);
      offset = end + 1;
      this.validBytes = offset;
    }
  }
  private apply(tx: Transaction): void {
    this.seq = tx.seq; this.digest = tx.hash;
    const previous = this.record;
    const record = tx.record;
    // Older executors wrote an interruption on exit even after logging a pause.
    this.record = record.state === "interrupted" && previous?.attemptId === record.attemptId && previous.state === "cancelling"
      ? { ...record, state: "cancelled", phase: "ended", reason: previous.reason ?? record.reason }
      : record;
    const data = tx.event.data as RecoverableTool;
    if (tx.event.type === "tool_started") this.tools.set(data.id, structuredClone(data));
    if (tx.event.type === "tool_finished") this.tools.set(data.id, structuredClone(data));
    if (tx.event.type === "reconciled") this.tools.set(data.id, structuredClone(data));
    if (tx.event.type === "attempt_started") {
      const start = tx.event.data as Pick<AttemptUsage, "goal"> | undefined;
      this.attempts.set(record.attemptId, { start: record, goal: start?.goal, settled: 0, reservations: new Map() });
    } else if (tx.event.type === "model_started" || tx.event.type === "model_finished") {
      this.applyModelUsage(tx);
    }
  }
  private applyModelUsage(tx: Transaction): void {
    const attempt = this.attempts.get(tx.record.attemptId);
    const data = tx.event.data as { request: number; inputTokens: number; outputTokens: number; tokens: number };
    if (!attempt || !data || !Number.isSafeInteger(data.request) || data.request <= 0) return;
    if (tx.event.type === "model_started") {
      if (Number.isFinite(data.inputTokens) && Number.isFinite(data.outputTokens)) {
        attempt.reservations.set(data.request, Math.max(1, Math.ceil(data.inputTokens)) + Math.max(1, Math.ceil(data.outputTokens)));
      }
    } else if (Number.isSafeInteger(data.tokens) && data.tokens >= 0 && attempt.reservations.delete(data.request)) {
      attempt.settled += data.tokens;
    }
  }
  goalUsage(goal: GoalState, checkpoint?: UsageCheckpoint): { tokensUsed: number; legacyAttemptTokens?: number; latestIsGoal: boolean } {
    const charged = (attempt: AttemptUsage) => {
      let tokens = attempt.settled;
      for (const reservation of attempt.reservations.values()) tokens += reservation;
      return tokens;
    };
    let tokensUsed = goal.tokensUsed;
    for (const attempt of this.attempts.values()) {
      // A cumulative starting balance makes recovery idempotent even when a
      // session checkpoint has already incorporated part of this attempt.
      if (attempt.goal?.id === goal.id) tokensUsed = Math.max(tokensUsed, attempt.goal.tokensUsed + charged(attempt));
    }
    const checkpointAttempt = checkpoint?.rootRunId ? this.attempts.get(checkpoint.rootRunId) : undefined;
    const legacy = checkpointAttempt?.goal === undefined && checkpointAttempt &&
      Date.parse(checkpointAttempt.start.at) >= Date.parse(goal.createdAt) &&
      (checkpointAttempt.start.spec.objective === goal.objective ||
        checkpointAttempt.start.spec.objective.startsWith("Persistent user goal: " + goal.objective + "\n\nLatest user instruction: "));
    let legacyAttemptTokens: number | undefined;
    if (legacy && checkpoint?.counts && Number.isSafeInteger(checkpoint.counts.tokens) && checkpoint.counts.tokens >= 0) {
      // Older journals lack a goal ID. Use only the matching session attempt
      // and subtract the tokens already present in its paired checkpoint.
      const tokens = charged(checkpointAttempt);
      if (tokens > checkpoint.counts.tokens) {
        legacyAttemptTokens = tokens;
        tokensUsed = Math.max(tokensUsed, goal.tokensUsed + tokens - checkpoint.counts.tokens);
      }
    }
    const latest = this.record ? this.attempts.get(this.record.attemptId) : undefined;
    return { tokensUsed: Math.min(tokensUsed, Number.MAX_SAFE_INTEGER), legacyAttemptTokens,
      latestIsGoal: latest?.goal?.id === goal.id || Boolean(legacy && latest === checkpointAttempt) };
  }
  commit(record: TaskRecord, type: string, data: unknown): void {
    if (this.writeFailure) throw this.writeFailure;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const payload = { version: 1 as const, seq: this.seq + 1, previous: this.digest, record, event: { type, data } };
    const tx = { ...payload, hash: hash(JSON.stringify(payload)) };
    const bytes = Buffer.from(JSON.stringify(tx) + "\n");
    const fd = fs.openSync(this.file, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
    try {
      try {
        if (this.torn) fs.ftruncateSync(fd, this.validBytes);
        if (fs.writeSync(fd, bytes, 0, bytes.length, this.validBytes) !== bytes.length) {
          throw new Error("Task transaction was only partially written");
        }
        fs.fsyncSync(fd);
      } catch (error) {
        try {
          fs.ftruncateSync(fd, this.validBytes);
          fs.fsyncSync(fd);
          this.torn = false;
        } catch {
          // The tail can contain a complete transaction. Only a fresh scan can determine the next sequence.
          this.writeFailure = new TaskOwnershipError("task_store_write_uncertain", "Task transaction rollback could not be persisted. Reopen the task journal before writing again.");
        }
        throw error;
      }
      this.torn = false;
      this.validBytes += bytes.length;
      this.apply(tx);
    } finally { fs.closeSync(fd); }
  }
  pendingTools(): RecoverableTool[] { return [...this.tools.values()].filter(tool => !tool.status); }
  unknownTools(): RecoverableTool[] { return this.pendingTools().filter(tool => !safeToRepeat.has(tool.name)); }
}

/** The atomically linked lease serializes execution and recovery of a session. */
class TaskLease {
  readonly owner: TaskOwner = { pid: process.pid, instance: INSTANCE, startedAt: STARTED, leaseId: randomUUID() };
  private readonly lock: string;

  constructor(directory: string) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.lock = path.join(directory, "owner.lock");
    this.acquire();
  }
  private acquire(): void {
    const candidate = `${this.lock}.${this.owner.leaseId}`;
    const fd = fs.openSync(candidate, "wx", 0o600);
    let claim: string | undefined;
    try {
      try { fs.writeFileSync(fd, JSON.stringify(this.owner)); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      const old = this.readOwner();
      if (old) {
        if (ownerAlive(old)) {
          throw new TaskOwnershipError("task_owned", "This conversation already has an executor; attach to it instead of starting another");
        }
        claim = this.claimRetirement(old, candidate);
        const current = this.readOwner();
        if (current && current.leaseId !== old.leaseId) {
          throw new TaskOwnershipError("owner_changed", "Task owner changed during recovery");
        }
        if (current) fs.unlinkSync(this.lock);
      }
      try { fs.linkSync(candidate, this.lock); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        throw new TaskOwnershipError("task_owned", "This conversation already has an executor");
      }
    } finally {
      if (claim) {
        // Keep the claim itself in place so observers always find the same
        // successor slot, even if a failed claimant releases while still alive.
        try { fs.linkSync(candidate, `${claim}.released`); } catch { /* A dead claimant can still be replaced. */ }
      }
      try { fs.unlinkSync(candidate); } catch { /* Temporary link cleanup does not change lease ownership. */ }
    }
  }
  private readOwner(): TaskOwner | undefined {
    try { return parseOwner(fs.readFileSync(this.lock, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  private claimRetirement(old: TaskOwner, candidate: string): string {
    let key = hash(old.leaseId);
    for (;;) {
      const claim = path.join(path.dirname(this.lock), `retired-${key}`);
      try { fs.linkSync(candidate, claim); return claim; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }

      let contents: string;
      try { contents = fs.readFileSync(claim, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      // An older executor can still be between creating this marker and
      // unlinking the original lock. An empty file cannot identify that process.
      if (contents === "") {
        throw new TaskOwnershipError("legacy_retirement_owner_unknown",
          `Cannot verify the owner of legacy retirement record ${claim}. Stop older Neutrino executors before clearing this record.`);
      }
      // Each immutable claim has one successor slot.
      const claimant = parseOwner(contents);
      if (!fs.existsSync(`${claim}.released`) && ownerAlive(claimant)) {
        throw new TaskOwnershipError("recovery_in_progress", "Another process is reconciling the previous executor");
      }
      key = hash(`${key}\0${claimant.leaseId}`);
    }
  }
  check(): void {
    if (this.readOwner()?.leaseId !== this.owner.leaseId) throw new TaskOwnershipError("owner_changed", "The execution lease changed; old executor is fenced out");
  }
  release(): void {
    try {
      if (this.readOwner()?.leaseId === this.owner.leaseId) fs.unlinkSync(this.lock);
    } catch { /* An absent/replaced lease never belongs to this attempt. */ }
  }
}

/** Hold the same lease an executor acquires before altering a saved session. */
export function withRecoveryLease<T>(directory: string, reconcile: () => T): T | undefined {
  let lease: TaskLease;
  try { lease = new TaskLease(directory); }
  catch (error) {
    if (error instanceof TaskOwnershipError && ["task_owned", "owner_changed", "recovery_in_progress"].includes(error.code)) return;
    throw error;
  }
  try { return reconcile(); }
  finally { lease.release(); }
}

export class TaskController {
  readonly store: TaskStore;
  readonly owner: TaskOwner;
  readonly spec: TaskSpec;
  readonly goalStartTokens?: number;
  private record: TaskRecord;
  private released = false;
  private readonly lease: TaskLease;
  private heartbeat?: NodeJS.Timeout;

  constructor(directory: string, attemptId: string, request: string,
    previous?: UsageCheckpoint & { state: string; spec?: TaskSpec; standard?: { requirements: Array<{ text: string }> } },
    latestInput = request, goal?: GoalState) {
    this.lease = new TaskLease(directory);
    this.owner = this.lease.owner;
    try {
      this.store = new TaskStore(directory);
      this.goalStartTokens = goal ? this.store.goalUsage(goal, previous).tokensUsed : undefined;
      const saved = this.store.record;
      const savedSpec = previous?.spec ?? saved?.spec;
      const legacyObjective = previous?.standard?.requirements.map(item => item.text).join("\n\n");
      const oldObjective = savedSpec?.objective ?? legacyObjective;
      const incomplete = (previous?.state ?? saved?.state) !== "completed";
      const reuse = incomplete && !!oldObjective && (continuation(latestInput) || latestInput === savedSpec?.latestInput ||
        request === savedSpec?.latestInput || request === oldObjective);
      this.spec = reuse ? { ...(savedSpec ?? { taskId: randomUUID(), revision: 1, objective: oldObjective! }), latestInput }
        : { taskId: randomUUID(), revision: 1, objective: request, latestInput };
      this.record = { spec: this.spec, attemptId, owner: this.owner, state: "running", phase: "starting", at: new Date().toISOString() };
      if (saved && !terminal(saved.state)) {
        this.store.commit({ ...saved, state: "interrupted", phase: "recovery", reason: "owner_lost_unknown", at: this.record.at }, "interrupted", { previousOwner: saved.owner });
      }
      const unknown = this.store.unknownTools();
      if (unknown.length) {
        this.store.commit({ ...this.record, state: "blocked", phase: "reconciling", reason: "tool_outcome_unknown" }, "recovery_blocked",
          { tools: unknown.map(tool => ({ id: tool.id, name: tool.name })) });
        throw new TaskOwnershipError("tool_outcome_unknown", `Recovery requires checking previous tool outcomes before retrying: ${unknown.map(tool => `${tool.name} (${tool.id})`).join(", ")}`);
      }
      for (const tool of this.store.pendingTools()) this.store.commit(this.record, "reconciled", {
        ...tool, status: "cancelled", result: "Interrupted read-only operation; safe to retry in a new attempt",
      });
      this.store.commit(this.record, "attempt_started", {
        owner: this.owner, goal: goal ? { id: goal.id, tokensUsed: this.goalStartTokens } : null,
      });
      active.add(this);
      this.heartbeat = setInterval(() => { try { this.event("owner_heartbeat", {}); } catch { /* Runtime checks fail closed before another operation. */ } }, 10_000);
      this.heartbeat.unref();
    } catch (error) { this.release(); throw error; }
  }
  check(): void {
    if (this.released) throw new TaskOwnershipError("attempt_ended", "The task attempt no longer owns execution");
    this.lease.check();
  }
  event(type: string, data: unknown): void {
    this.check();
    const value = data as Record<string, unknown>;
    let phase = this.record.phase;
    if (type === "model_started") phase = "model";
    if (type === "model_progress") phase = "model";
    if (type === "approval_started") phase = "approval";
    if (type === "tool_started") phase = "tool";
    if (type === "tool_finished" || type === "model_finished" || type === "approval_finished" || type === "approval_failed") phase = "executing";
    const state = type === "finished" ? String(value.state) : type === "cancelling" ? "cancelling" : this.record.state;
    if (state === "completed" && this.store.pendingTools().length) throw new TaskOwnershipError("pending_tools", "Pending tool outcomes prevent task completion");
    const next = { ...this.record, at: new Date().toISOString(), phase, state,
      ...(type === "cancelling" ? { reason: String(value.reason) } : {}) };
    this.store.commit(next, type, data);
    this.record = next;
  }
  finish(state: string, reason?: string): void {
    if (this.released) return;
    try {
      this.check();
      if (state === "interrupted" && this.record.state === "cancelling") {
        state = "cancelled";
        reason = this.record.reason ?? reason;
      }
      if (state === "completed" && this.store.pendingTools().length) throw new TaskOwnershipError("pending_tools", "Pending tool outcomes prevent task completion");
      this.record = { ...this.record, state, phase: terminal(state) ? "ended" : "recovery", reason, at: new Date().toISOString() };
      this.store.commit(this.record, "attempt_ended", { state, reason });
    } finally { this.release(); }
  }
  private release(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    active.delete(this);
    this.lease.release();
    this.released = true;
  }
}

process.on("exit", code => {
  for (const controller of [...active]) {
    try { controller.finish("interrupted", `process_exit:${code}`); } catch { /* A hard failure remains recoverable as unknown. */ }
  }
});
