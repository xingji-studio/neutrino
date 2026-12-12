import fs from "node:fs";
import path from "node:path";
import { listSessions, loadSession, saveSession, sessionDir, type Mode, type SessionData, type ToolMessage } from "../config.js";
import { requestWithGoal } from "../goal.js";
import { TaskStore, withRecoveryLease } from "./controller.js";

export interface RecoveryCandidate { source: SessionData; mode: Mode; autoResume: boolean; reason: string }

function latestInput(source: SessionData): string | undefined {
  const lastUser = source.messages.filter(message => message.role === "user").at(-1);
  return lastUser?.role === "user" ? lastUser.content : undefined;
}

function needsRecovery(source: SessionData, directory: string): boolean {
  const task = source.task_run;
  if (!task) return Boolean(source.client_id && source.pending_input && source.pending_input === latestInput(source));
  const awaitingRecovery = task.state === "interrupted" && task.stopReason === "owner_lost_recoverable";
  // An older UI with no controller journal owns its own checkpoint.
  return Boolean(task.spec && (source.pending_input || awaitingRecovery || ["running", "cancelling"].includes(task.state)) &&
    fs.existsSync(path.join(directory, "events.jsonl")));
}

/** Reconcile durable operation results before constructing any new executor.
 * An unknown write/command is a visible blocker, never an automatic replay.
 */
export function recoverStoredTasks(): RecoveryCandidate[] {
  const candidates: RecoveryCandidate[] = [];
  for (const mode of ["standard", "pro"] as Mode[]) for (const meta of listSessions(mode)) {
    const source = loadSession(meta.id, mode);
    if (!source) continue;
    const directory = path.join(sessionDir(mode), "tasks", source.id, "controller");
    if (!needsRecovery(source, directory)) continue;
    try {
      const candidate = withRecoveryLease(directory, () => {
        // The previous executor may have checkpointed after the initial scan.
        const current = loadSession(meta.id, mode);
        if (current && needsRecovery(current, directory)) return reconcileStoredTask(current, mode, directory);
      });
      if (candidate) candidates.push(candidate);
    } catch (error) {
      // Without an exclusive lease, leave the saved session alone.
      candidates.push({ source, mode, autoResume: false, reason: `recovery_error: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  return candidates;
}

function reconcileStoredTask(source: SessionData, mode: Mode, directory: string): RecoveryCandidate {
  const task = source.task_run;
  if (!task) return { source, mode, autoResume: true, reason: "accepted_input_before_attempt" };
  const input = latestInput(source);
  const pendingMatches = Boolean(source.pending_input && source.pending_input === input);
  let autoResume = false;
  let reason: string;
  try {
    const store = new TaskStore(directory);
    const record = store.record;
    if (record?.spec) task.spec = record.spec;
    if (store.unknownTools().length) {
      task.state = "blocked"; reason = "tool_outcome_unknown";
    } else if (record && ["completed", "failed", "cancelled", "partial", "blocked"].includes(record.state)) {
      autoResume = pendingMatches && !["cancelling", "cancelled"].includes(task.state) &&
        ["completed", "failed", "partial"].includes(record.state);
      task.state = record.state as typeof task.state;
      reason = record.reason ?? `durable_${record.state}_recovered`;
    } else if (task.state === "cancelling" || record?.state === "cancelling") {
      task.state = "cancelled"; reason = "pause_completed_after_restart";
    } else {
      task.state = "interrupted"; reason = "owner_lost_recoverable";
      // The next attempt may start before the checkpoint clears its queued input.
      const startingQueuedAttempt = pendingMatches && record?.state === "running" &&
        record.phase === "starting" && record.attemptId !== task.rootRunId;
      if (task.spec && input !== undefined && (!source.pending_input || startingQueuedAttempt) &&
        (input === task.spec.latestInput || requestWithGoal(input, source.goal) === task.spec.latestInput)) {
        // Older journals stored the goal-prefixed request as the latest input.
        task.spec = { ...task.spec, latestInput: input };
        autoResume = true;
      }
      if (!autoResume) reason = source.pending_input ? "queued_input_requires_review" : "task_input_requires_review";
    }
    for (const message of source.messages) {
      if (message.role !== "tool") continue;
      const tool = message as ToolMessage & { evidenceId?: string; executionStatus?: string };
      if (tool.executionStatus || (tool.result && tool.result !== "…")) continue;
      const evidence = tool.evidenceId ? store.tools.get(tool.evidenceId) : undefined;
      if (evidence?.status) {
        tool.result = evidence.result ?? ""; tool.evidenceId = evidence.id; tool.executionStatus = evidence.status;
      } else if (evidence) {
        tool.result = "[Execution outcome unknown: execution started but no durable result was committed. See task recovery state.]";
        tool.executionStatus = "unknown";
      } else {
        tool.result = "[Interrupted before execution: this proposed tool was not executed]";
        tool.executionStatus = "cancelled";
      }
    }
    const goal = source.goal;
    if (goal) {
      const usage = store.goalUsage(goal, task);
      if (usage.legacyAttemptTokens !== undefined) task.counts.tokens = usage.legacyAttemptTokens;
      if (usage.tokensUsed > goal.tokensUsed) {
        goal.tokensUsed = usage.tokensUsed;
        goal.updatedAt = new Date().toISOString();
      }
      if (goal.status === "active" && goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget) {
        goal.status = "budget_exhausted";
        goal.reason = "Goal token budget exhausted during recovery.";
        goal.updatedAt = new Date().toISOString();
        if (autoResume) {
          autoResume = false;
          reason = "goal_token_budget";
        }
      } else if (goal.status === "budget_exhausted" && usage.latestIsGoal && autoResume) {
        autoResume = false;
        reason = "goal_token_budget";
      }
    }
  } catch (error) {
    task.state = "blocked"; reason = `recovery_error: ${error instanceof Error ? error.message : String(error)}`;
    autoResume = false;
  }
  task.stopReason = task.state === "completed" ? undefined : reason;
  if (task.standard && task.state !== "completed") {
    task.standard.status = "partial";
    task.standard.unresolved = [reason];
  }
  saveSession(source.messages, source.model, source.provider, source.intensity, source.cwd, source.id,
    source.tokens, source.context, source.approval_mode, source.plan, mode, source.pro_preset,
    source.agent_mode, task, source.fast_run, source.title, source.goal,
    { client_id: source.client_id, input_receipts: source.input_receipts, input_receipt_hashes: source.input_receipt_hashes, pending_input: source.pending_input });
  return { source, mode, autoResume, reason };
}
