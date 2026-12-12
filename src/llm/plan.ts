/**
 * Plan-first turns.
 *
 * A request is answered in two passes. A *planner* agent turns the user's text
 * into an ordered list of independent steps; a *worker* agent is then handed one
 * step at a time and never sees the rest of the plan as work it may start. That
 * split is what makes the later work explicit: every step names one deliverable,
 * so it can be executed, verified and shown on its own.
 *
 * This module is deliberately free of I/O: it parses the planner's answer, turns
 * the plan into prompt text, and lays the plan out as the rows of the info card.
 * The model calls themselves live in the two agent loops.
 */
import { displayWidth, ellipsize } from "../width.js";
import fs from "node:fs";
import path from "node:path";
import type { ModelInfo } from "../config.js";
import { deepSeekEffort, type StreamOptions } from "./client.js";
import { currentTask, type TaskRuntime } from "./runtime.js";
import type { ToolDefinition } from "./tools.js";

/** `active` is the step the worker is on; the rest are its past and future. */
export type PlanStepStatus = "pending" | "active" | "done" | "failed" | "blocked" | "cancelled" | "skipped";

export interface PlanStep {
  id?: string;
  dependsOn?: string[];
  acceptanceCriteria?: string[];
  evidenceIds?: string[];
  artifacts?: string[];
  summary?: string;
  deliverable?: string;
  /** One imperative action, in the language of the request. */
  title: string;
  /** What the step needs: files, parameters, acceptance criteria. */
  detail?: string;
  status: PlanStepStatus;
  /** Standard-only planning hints. They never grant file permissions. */
  kind?: "inspect" | "implement" | "verify" | "deliver";
  targets?: string[];
  workGroup?: string;
  independent?: boolean;
  mergedFrom?: string[];
}

/** The plan of one user turn, persisted with the session. */
export interface PlanState {
  /** The request restated in one line. */
  goal: string;
  steps: PlanStep[];
  /** The turn stopped before the last step: paused, cancelled, or interrupted. */
  stopped?: boolean;
}

/**
 * Unstructured one-step replies run as plain turns. The ceiling keeps the
 * card readable and the turn's cost proportionate.
 */
export const PLAN_MIN_STEPS = 2;
export const PLAN_MAX_STEPS = 10;
export const PLAN_MAX_TITLE = 160;
export const PLAN_MAX_DETAIL = 400;

// -------------------------------------------------------------- when to plan

/**
 * A request longer than this many columns is treated as a brief and planned.
 * In practice that is roughly eighty Chinese characters or one hundred and
 * eighty ASCII ones — past that, "one action" is already unlikely.
 */
export const PLAN_LENGTH_LIMIT = 180;

/** The user brought their own structure: numbered steps or bullets. */
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)、])\s+/m;

/**
 * Wording that means "more than one thing to do".
 *
 * Chinese has no spaces, so the weak conjunctions only count after punctuation
 * ("，并且…") or as a clear pair ("先…再…"): otherwise 合并, 并发 and 再运行一次
 * would all read as sequencing.
 */
const SEQUENCING =
  /然后|接着|随后|之后再|并且|以及|[，,；;]\s*并|先[^。！？\n]{0,40}再|\b(?:then|after that|afterwards|finally|also|next|followed by)\b/iu;

/** An explicit plan request: the user wants steps, however small the task. */
const PLAN_REQUEST = /计划|规划|步骤|拆(?:分|解)|\bplan\b|\bsteps?\b/iu;

/** Sentence terminators; an English full stop only counts before whitespace. */
function sentenceMarks(text: string): number {
  const cjk = text.match(/[。！？!?]/gu)?.length ?? 0;
  const dots = text.match(/\.(?=\s|$)/gu)?.length ?? 0;
  return cjk + dots;
}

/**
 * Does this request need a plan at all?
 *
 * Planning costs a model round-trip before any work starts, and for "rename
 * this variable" that round-trip is pure friction. A request is planned only
 * when it shows a reason to be split into steps: it asks for more than one
 * thing, brings its own structure (a list), reads as a brief (long), or asks
 * for a plan. Everything else runs in one pass, where the system prompt still
 * has the agent state the steps it is taking in its own answer.
 */
export function needsPlan(request: string): boolean {
  const text = request.trim();
  if (!text) return false;
  if (PLAN_REQUEST.test(text)) return true;
  if (LIST_LINE.test(text)) return true;
  if (SEQUENCING.test(text)) return true;
  if (sentenceMarks(text) >= 2) return true;
  return displayWidth(text) > PLAN_LENGTH_LIMIT;
}

/** Standard keeps the explicit plan switch/request. One read-only lookup with
 * extra constraints does not need a separate planning-model invocation. */
export function needsStandardPlan(request: string): boolean {
  const text = request.trim();
  if (PLAN_REQUEST.test(text) || LIST_LINE.test(text) || SEQUENCING.test(text)) return needsPlan(text);
  const readOnly = /^(?:please\s+)?(?:read|show|display|explain|inspect)\b|^(?:请)?(?:读取|查看|解释)/i.test(text);
  const mutating = /\b(?:write|create|modify|implement|build|delete|install|fix|rename|update)\b|写入|创建|实现|构建|删除|安装|修复|重命名/i.test(text.replace(/\b(?:do not|don't|never)\s+(?:edit|modify|write|delete)\b/ig, ""));
  return readOnly && !mutating ? false : needsPlan(text);
}

/** The planner decomposes work; it does not pre-solve the implementation. */
export const STANDARD_PLANNING_CONTRACT = [
  "Return a compact executable outline, not the implementation or a proof of its algorithm. Include kind (inspect/implement/verify/deliver) and concrete targets on each step.",
  "For a single code change, use one implementation step covering inspection, edits, regression tests, project checks and requested delivery in that order. Include branch creation from the specified base before editing and a requested commit after checks.",
  "For a new public entry point, include its supporting changes in the same step so it delivers one working path and a focused check through it. Give any coupled implementation entries the same short work_group label.",
  "Use separate steps for independent deliverables, unresolved prerequisites, requested findings or separate executions. Mark independent true only for actually required separate checks. Batch related input variations in a reusable checker and isolate configurable outputs. Preserve required fixed paths.",
  "Preserve every constraint and input variation as acceptance references. Planning hints never authorize paths or tools. Leave coding and test construction to the executor. Output only the requested plan JSON.",
].join(" ");

/** Give a budgeted planner room for its outline instead of spending it on reasoning. */
export function standardPlanningOptions(model: ModelInfo, provider: string, runtime?: TaskRuntime):
    Pick<StreamOptions, "jsonOutput" | "maxOutputTokens" | "minimizeReasoning"> {
  if (runtime?.budgetOutputFloor === undefined) return { jsonOutput: true };
  const limit = 8192;
  return {
    jsonOutput: true,
    maxOutputTokens: Math.min(runtime.outputLimit ?? limit, limit),
    ...(deepSeekEffort(model, provider, "low") ? { minimizeReasoning: true } : {}),
  };
}

const BRANCH_SETUP_WITH_INSPECTION = /^(?:(?:create|check out|checkout|switch to)\b.*\bbranch\b.*\b(?:and|then)\s+(?:inspect|read|review)\b|(?:从[^。；]+)?(?:创建|切换到|检出)[^。；]*分支(?:，?并|后|再)(?:检查|查看|读取|阅读))/iu;
const SEPARATE_INSPECTION = /\b(?:wait|pause|stop)\b.*\b(?:approval|confirmation|review)\b|\b(?:stop|pause) after (?:the )?inspection\b|\b(?:report|present|share)\b.*\bfindings\b.*\b(?:before|first)\b|等待(?:我)?(?:确认|批准)|等我(?:确认|批准)|(?:确认|批准)后再|先汇报|单独(?:检查|审查|汇报)/iu;

const COMMIT_ACTION = /\bcommit\b|提交(?:代码|更改|改动|变更|到|并|$)/iu;

/** Keep the operations for a requested commit in one executor turn. Each
 * original action and its ordering survive, including the branch prerequisite. */
function groupCommitWork(plan: PlanState, request: string): PlanState {
  if (!COMMIT_ACTION.test(request) || /\b(?:separate|independent|multiple) commits?\b|分别提交|分次提交|分开提交/iu.test(request) ||
      /\b(?:no|never|without|do not|don't)\b[^.\n]*\bcommit\b|(?:不要|禁止|不得)[^。\n]*提交/iu.test(request)) return plan;
  const steps = plan.steps;
  const end = steps.map(step => COMMIT_ACTION.test(step.title + " " + (step.detail ?? ""))).lastIndexOf(true);
  if (end < 1) return plan;
  const work = steps.slice(0, end + 1);
  const implementation = work.find(step => step.kind === "implement");
  if (!implementation || work.some(step => step.independent || step.status !== "pending" || !step.kind) ||
      new Set(work.flatMap(step => step.workGroup ? [step.workGroup] : [])).size > 1) return plan;
  const actions = work.flatMap(step => step.mergedFrom ?? [step.title + (step.detail ? ": " + step.detail : "")]);
  const grouped: PlanStep = {
    ...implementation,
    mergedFrom: actions,
    detail: "Complete the following actions together in order. Apply setup restrictions to setup only. " +
      "Use paths and commands verified in the project. Follow the original request for the scope of delivery.\n" +
      actions.map((action, index) => `${index + 1}. ${action}`).join("\n"),
    targets: [...new Set(work.flatMap(step => step.targets ?? []))],
    acceptanceCriteria: [...new Set(work.flatMap(step => step.acceptanceCriteria ?? []))],
  };
  return { ...plan, steps: [grouped, ...steps.slice(end + 1)] };
}

/** Merge model-planned work on shared targets or in an explicit work group. An opening
 * branch-and-inspect step can also lead the implementation as its ordered first action. */
export function coalesceStandardPlan(plan: PlanState | null, request: string, cwd = "."): PlanState | null {
  if (!plan || /^\s*(?:[-*•]\s+|\d+[.)、]\s*)/m.test(request) || plan.steps.some(s => s.id || s.dependsOn?.length)) return plan;
  const concrete = (step: PlanStep) => new Set((step.targets ?? []).filter(t => !/[?*{}]/.test(t)).map(t => path.resolve(cwd, t)));
  const userWantsSeparateInspection = SEPARATE_INSPECTION.test(request.replace(/\s+/g, " "));
  const steps: PlanStep[] = [];
  for (const original of plan.steps) {
    const step = { ...original, ...(original.targets ? { targets: [...original.targets] } : {}) };
    const prior = steps.at(-1);
    let implementation = false;
    if (prior && !prior.independent && !step.independent &&
      ["inspect", "implement"].includes(prior.kind ?? "") && ["inspect", "implement"].includes(step.kind ?? "") &&
        (prior.kind === "implement" || step.kind === "implement") &&
        (!prior.workGroup || !step.workGroup || prior.workGroup === step.workGroup)) {
      const previousTargets = concrete(prior);
      const currentTargets = concrete(step);
      const sameGroup = prior.kind === "implement" && step.kind === "implement" &&
        prior.status === "pending" && step.status === "pending" && Boolean(prior.workGroup && prior.workGroup === step.workGroup);
      implementation = (sameGroup && previousTargets.size > 0 && currentTargets.size > 0) ||
        [...previousTargets].some(file => currentTargets.has(file));
    }
    const preparation = steps.length === 1 && prior && (prior.kind === "deliver" || prior.kind === "inspect") &&
      step.kind === "implement" && prior.status === "pending" && step.status === "pending" &&
      !prior.independent && !step.independent && (!prior.workGroup || prior.workGroup === step.workGroup) &&
      concrete(step).size > 0 && BRANCH_SETUP_WITH_INSPECTION.test(prior.title) &&
      !userWantsSeparateInspection && !SEPARATE_INSPECTION.test(`${prior.title} ${prior.detail ?? ""}`);
    if (preparation) implementation = true;
    const delivery = prior?.kind === "verify" && step.kind === "deliver" && !prior.independent && !step.independent;
    if (!prior || (!implementation && !delivery)) { steps.push(step); continue; }
    const parts = prior.mergedFrom ?? [`${prior.title}${prior.detail ? ": " + prior.detail : ""}` +
      (preparation ? " Verify the current branch before editing." : "")];
    prior.mergedFrom = [...parts, `${step.title}${step.detail ? ": " + step.detail : ""}`];
    prior.detail = prior.mergedFrom.map((text, i) => `${i + 1}. ${text}`).join("\n");
    if (preparation || (implementation && prior.kind === "inspect")) prior.title = step.title;
    prior.kind = implementation ? "implement" : "verify";
    if (implementation && !prior.workGroup && step.workGroup) prior.workGroup = step.workGroup;
    prior.targets = [...new Set([...(prior.targets ?? []), ...(step.targets ?? [])])];
    prior.acceptanceCriteria = [...new Set([...(prior.acceptanceCriteria ?? []), ...(step.acceptanceCriteria ?? [])])];
  }
  const result = { ...plan, steps };
  return userWantsSeparateInspection || PLAN_REQUEST.test(request) ? result : groupCommitWork(result, request);
}

// ------------------------------------------------------------------ parsing

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizeStep(value: unknown): PlanStep | null {
  if (typeof value === "string") {
    const title = cleanText(value, PLAN_MAX_TITLE);
    return title ? { title, status: "pending" } : null;
  }
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  // Models name the same field differently; accept the common spellings rather
  // than rejecting a plan over a key name.
  const title = cleanText(o.title ?? o.step ?? o.task ?? o.action, PLAN_MAX_TITLE);
  if (!title) return null;
  const detail = cleanText(o.detail ?? o.description ?? o.how ?? o.acceptance, PLAN_MAX_DETAIL);
  const id = cleanText(o.id, 80);
  const workGroup = cleanText(o.workGroup ?? o.work_group, 81);
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 10).map(v => cleanText(v, PLAN_MAX_DETAIL)) : undefined;
  const dependsOn = strings(o.dependsOn ?? o.depends_on);
  const acceptanceCriteria = strings(o.acceptanceCriteria ?? o.acceptance_criteria)?.filter(Boolean);
  const kind = ["inspect", "implement", "verify", "deliver"].includes(String(o.kind)) ? o.kind as PlanStep["kind"] : undefined;
  const targets = strings(o.targets)?.filter(target => target && !/[?*{}]/.test(target));
  return { title, status: "pending", ...(kind ? { kind } : {}), ...(targets?.length ? { targets } : {}),
    ...(workGroup && workGroup.length <= 80 ? { workGroup } : {}),
    ...(o.independent === true ? { independent: true } : {}), ...(detail ? { detail } : {}), ...(id ? { id } : {}),
    ...(dependsOn ? { dependsOn } : {}), ...(acceptanceCriteria ? { acceptanceCriteria } : {}) };
}

/** Turn an already-parsed planner answer into a plan, or null when unusable. */
export function normalizePlan(value: unknown, minSteps = PLAN_MIN_STEPS): PlanState | null {
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const rawSteps = Array.isArray(value) ? value : Array.isArray(o.steps) ? o.steps : Array.isArray(o.plan) ? o.plan : null;
  if (!rawSteps) return null;
  const steps: PlanStep[] = [];
  for (const item of rawSteps) {
    const step = normalizeStep(item);
    if (step) steps.push(step);
    if (steps.length >= PLAN_MAX_STEPS) break;
  }
  if (steps.length < minSteps) return null;
  const goal = cleanText(o.goal ?? o.title ?? o.summary ?? o.request, 240);
  return { goal, steps };
}

/**
 * Every top-level `{…}` block in the text, in order.
 *
 * A planner is asked for bare JSON but models still wrap it in a fence or add a
 * sentence before it; scanning for a balanced object finds it without guessing
 * where the JSON starts and stops. Strings and escapes are tracked so a brace
 * inside a step title cannot end the scan early.
 */
function jsonCandidates(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return out;
}

/** A numbered or bulleted list, for a planner that answered in prose. */
function planFromList(text: string, minSteps = PLAN_MIN_STEPS): PlanState | null {
  const steps: PlanStep[] = [];
  for (const line of text.split("\n")) {
    // "1." "1)" "1、" and bullets all show up in practice, with or without a
    // space after the marker.
    const match = /^\s*(?:\d+\s*[.):、]\s*|[-*•]\s+)(.+)$/.exec(line);
    if (!match) continue;
    const title = cleanText(match[1], PLAN_MAX_TITLE);
    if (!title) continue;
    steps.push({ title, status: "pending" });
    if (steps.length >= PLAN_MAX_STEPS) break;
  }
  if (steps.length < minSteps) return null;
  return { goal: "", steps };
}

/**
 * Read a planner answer. JSON first, because that is what the prompt asks for,
 * then a numbered list so a model that ignores the format still produces a
 * usable plan. Anything else is "no plan": the turn then runs as before.
 */
export function parsePlan(text: string, minSteps = PLAN_MIN_STEPS): PlanState | null {
  const raw = String(text ?? "").trim();
  if (!raw || /^\[Error/.test(raw)) return null;
  for (const candidate of jsonCandidates(raw)) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    const plan = normalizePlan(value, minSteps);
    if (plan) return plan;
  }
  return planFromList(raw, minSteps);
}

/** A typed single work group retains its target and verification details. */
export function resolveStandardPlan(answer: string, request: string, cwd: string): PlanState | null {
  const parsed = parsePlan(answer) ?? parsePlan(answer, 1);
  return parsed && (parsed.steps.length > 1 || parsed.steps[0].kind)
    ? coalesceStandardPlan(parsed, request, cwd) : null;
}

// ---------------------------------------------------------------- prompting

export interface PlannerInput {
  /** The request being planned. */
  request: string;
  /** The conversation before that request, oldest first. */
  transcript?: string;
  /** Directory the work happens in. */
  cwd?: string;
}

/**
 * The user turn handed to the planner agent. The planner gets no tools, so
 * everything it needs to make the steps concrete is in this text: where the
 * work happens, what was said before, and what is being asked now.
 */
export function buildPlannerInput(input: PlannerInput): string {
  const parts: string[] = [];
  if (input.cwd) parts.push(`Working directory: ${input.cwd}`);
  const transcript = (input.transcript ?? "").trim();
  if (transcript) parts.push(`Conversation so far (oldest first):\n${transcript}`);
  parts.push(`Current request:\n${input.request.trim()}`);
  return parts.join("\n\n");
}

/** The plan as numbered text: what the worker and the reviewers read. */
export function planSpec(plan: PlanState): string {
  return plan.steps
    .map((step, i) => `${i + 1}. ${step.title}${step.detail ? `\n   detail: ${step.detail}` : ""}`)
    .join("\n");
}

/**
 * The plan as the user reads it in the transcript. It is an ordinary assistant
 * message on purpose: it is saved, replayed, folded and sent back to the model
 * exactly like any other answer.
 *
 * A detail stays on its step's line: markdown renderers fold an indented line
 * into the list item before it, which would run two steps together in the log.
 */
export function planMessage(plan: PlanState): string {
  const count = plan.steps.length;
  const lines = [`Plan · ${count} step${count === 1 ? "" : "s"}`];
  if (plan.goal) lines.push(`> ${plan.goal}`);
  plan.steps.forEach((step, i) => {
    lines.push(`${i + 1}. ${step.title}${step.detail ? ` — ${step.detail}` : ""}`);
  });
  return lines.join("\n");
}

/**
 * The executor's directive for the current step. Older templates can still
 * interpolate the complete plan.
 */
export function renderStepDirective(template: string, plan: PlanState, index: number): string {
  const step = plan.steps[index];
  const detail = [step?.detail ? `Detail for this step: ${step.detail}` : "",
    step?.targets?.length ? `Planner target paths (hints only)\n${JSON.stringify(step.targets)}` : "",
    step?.acceptanceCriteria?.length ? `Acceptance criteria for this step:\n${step.acceptanceCriteria.map(item => `- ${item}`).join("\n")}` : ""]
    .filter(Boolean).join("\n");
  return template
    .replace(/\{\{index\}\}/g, String(index + 1))
    .replace(/\{\{total\}\}/g, String(plan.steps.length))
    .replace(/\{\{plan\}\}/g, planSpec(plan))
    .replace(/\{\{step\}\}/g, step?.title ?? "")
    .replace(/\{\{detail\}\}/g, detail)
    .trim();
}

/** How far a plan got. Used by the card header and by tests. */
export function planProgress(plan: PlanState): { done: number; total: number; active: number } {
  let done = 0;
  let active = -1;
  plan.steps.forEach((step, i) => {
    if (step.status === "done") done++;
    if (step.status === "active" && active < 0) active = i;
  });
  return { done, total: plan.steps.length, active };
}

// ------------------------------------------------------- plan bookkeeping
//
// Both agent loops (terminal and browser) keep the same plan state machine, so
// the transitions live here instead of being copied into each of them.

/** A plan loaded from disk was, by definition, no longer running. */
export function resumePlan(loaded: PlanState | null | undefined): PlanState | null {
  if (!loaded || !Array.isArray(loaded.steps)) return null;
  // Session files are hand-editable: drop entries that are not steps rather
  // than rendering "undefined" in the card.
  const steps = loaded.steps.filter((step) => step && typeof step.title === "string" && step.title.trim());
  if (steps.length === 0) return null;
  loaded.steps = steps;
  for (const step of steps) {
    if (!["pending", "active", "done", "failed", "blocked", "cancelled", "skipped"].includes(step.status)) {
      step.status = "pending";
    }
    if (step.status === "active") {
      // Its worker is gone: the card must not claim a step is running, and the
      // plan is now a record of where the turn stopped.
      step.status = "pending";
      loaded.stopped = true;
    }
  }
  return loaded;
}

/** Point the plan at one step. Returns false when there was nothing to change. */
export function advancePlan(plan: PlanState | null, index: number, status: PlanStepStatus): boolean {
  const step = plan?.steps[index];
  if (!plan || !step) return false;
  step.status = status;
  if (status === "active") plan.stopped = false;
  return true;
}

/** A turn that cannot continue must not leave a step looking alive. */
export function stopPlan(plan: PlanState | null): boolean {
  if (!plan) return false;
  const active = plan.steps.find((step) => step.status === "active");
  if (!active) return false;
  active.status = "pending";
  plan.stopped = true;
  return true;
}

/** The message shape both loops share: enough to tell the planner what happened. */
export interface TranscriptMessage {
  role: string;
  content?: string;
  name?: string;
  result?: string;
}

/** The user message a turn answers. */
export function lastRequestText(messages: readonly TranscriptMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "user") return message.content ?? "";
  }
  return "";
}

/** How many earlier messages and how much of each the planner is shown. */
const PLANNER_TRANSCRIPT_MESSAGES = 8;
const PLANNER_TRANSCRIPT_CHARS = 600;
const PLANNER_TOOL_CHARS = 400;

/**
 * The exchanges before the current request, for the planner.
 *
 * Tool output is clipped hard: the planner needs to know what was done, not to
 * re-read it, and a long log must not crowd the request out of its own plan.
 */
export function planTranscript(messages: readonly TranscriptMessage[]): string {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  if (lastUser < 0) return "";
  const from = Math.max(0, lastUser - PLANNER_TRANSCRIPT_MESSAGES);
  const lines: string[] = [];
  for (let i = from; i < lastUser; i++) {
    const message = messages[i];
    if (message.role === "system") continue;
    if (message.role === "tool") {
      lines.push(`TOOL ${message.name ?? "tool"}: ${clipText(message.result ?? "", PLANNER_TOOL_CHARS)}`);
    } else if (message.role === "summary") {
      lines.push(`SUMMARY: ${clipText(message.content ?? "", PLANNER_TOOL_CHARS)}`);
    } else {
      lines.push(`${message.role.toUpperCase()}: ${clipText(message.content ?? "", PLANNER_TRANSCRIPT_CHARS)}`);
    }
  }
  return lines.join("\n");
}

function clipText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

// ------------------------------------------------------------------ card UI

/**
 * One row of the info card. The kind carries the meaning (and therefore the
 * colour); the text is what goes on screen.
 */
export type PlanRowKind =
  | "header"
  | "step-active"
  | "step-done"
  | "step-pending"
  | "step-failed"
  | "step-blocked"
  | "step-cancelled"
  | "step-skipped"
  | "connector"
  | "more"
  | "line";

export interface PlanRow {
  kind: PlanRowKind;
  text: string;
}

// Deliberately plain glyphs: every one of these is already used elsewhere in the
// terminal UI, so a font that draws those lines draws the plan too.
const STEP_GLYPH: Record<PlanStepStatus, string> = {
  pending: "○",
  active: "●",
  done: "✓",
  failed: "✗",
  blocked: "!",
  cancelled: "⊘",
  skipped: "–",
};

/**
 * Lay the plan out as a vertical timeline, top to bottom in execution order.
 *
 * A finished step is drawn dark, a step still to come is drawn lit, and the step
 * being worked on is the one highlighted row — so the card reads as "these are
 * done, this is running, these are next" without a legend. When the plan is
 * longer than the room, a window around the running step is shown with the
 * number of steps above and below it, rather than dropping the middle.
 */
export function planCardRows(plan: PlanState, options: { width: number; maxRows: number }): PlanRow[] {
  const width = Math.max(12, Math.floor(options.width));
  const maxRows = Math.max(2, Math.floor(options.maxRows));
  const steps = plan.steps;
  const { done } = planProgress(plan);
  const failed = steps.some((step) => step.status === "failed");
  let header = `Plan · ${done}/${steps.length}`;
  if (failed) header += " · failed";
  else if (done === steps.length) header += " · done";
  else if (plan.stopped) header += " · stopped";
  const rows: PlanRow[] = [{ kind: "header", text: ellipsize(header, width) }];
  const available = maxRows - rows.length;
  if (available <= 0) return rows;

  const focus = (() => {
    const active = steps.findIndex((step) => step.status === "active");
    if (active >= 0) return active;
    const firstFailed = steps.findIndex((step) => step.status === "failed");
    if (firstFailed >= 0) return firstFailed;
    const firstPending = steps.findIndex((step) => step.status === "pending");
    if (firstPending >= 0) return firstPending;
    return Math.max(0, steps.length - 1);
  })();

  // A step occupies a node row plus the connector below it, except the last
  // visible one; the "… more" markers take a row each.
  let span = Math.max(1, Math.min(steps.length, Math.floor((available + 1) / 2)));
  let start = 0;
  let end = steps.length;
  for (;;) {
    start = Math.max(0, Math.min(focus - Math.floor(span / 2), steps.length - span));
    end = start + span;
    const markers = (start > 0 ? 1 : 0) + (end < steps.length ? 1 : 0);
    if (span * 2 - 1 + markers <= available || span <= 1) break;
    span -= 1;
  }

  const plural = (n: number): string => `step${n === 1 ? "" : "s"}`;
  if (start > 0) {
    rows.push({ kind: "more", text: ellipsize(`… ${start} earlier ${plural(start)}`, width) });
  }
  for (let i = start; i < end; i++) {
    const step = steps[i];
    rows.push({
      kind: `step-${step.status}`,
      text: ellipsize(`${STEP_GLYPH[step.status]} ${i + 1}. ${step.title}`, width),
    });
    if (i < end - 1) rows.push({ kind: "connector", text: "│" });
  }
  if (end < steps.length) {
    const later = steps.length - end;
    rows.push({ kind: "more", text: ellipsize(`… ${later} later ${plural(later)}`, width) });
  }
  return rows;
}

/** The width a card row actually needs, in columns. */
export function planRowsWidth(rows: PlanRow[]): number {
  let width = 0;
  for (const row of rows) width = Math.max(width, displayWidth(row.text));
  return width;
}

/** Pro plans use explicit step acceptance instead of inferring success from prose. */
export const FINISH_STEP_TOOL = "finish_step";
export const FINISH_STEP_DEFINITION: ToolDefinition = {
  type: "function", function: {
    name: FINISH_STEP_TOOL,
    description: "Record acceptance of one plan step. Only the main coordinator can accept steps. For done, reference actual successful evidence IDs or existing artifact paths, or provide the final text deliverable. Use blocked/failed for unresolved work. Finishing a reply never completes plan steps automatically.",
    parameters: { type: "object", properties: {
      step_id: { type: "string" },
      status: { type: "string", enum: ["done", "blocked", "failed", "skipped"] },
      summary: { type: "string" },
      evidence_ids: { type: "array", items: { type: "string" } },
      artifact_paths: { type: "array", items: { type: "string" } },
      deliverable: { type: "string", description: "The actual final content, only for a text deliverable." },
      reason: { type: "string" },
    }, required: ["step_id", "status", "summary", "reason"] },
  },
};

export function preparePlan(plan: PlanState): PlanState {
  const ids = new Set<string>();
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    step.id ||= `step-${i + 1}`;
    if (ids.has(step.id)) throw new Error("Plan contains duplicate step IDs");
    const dependencies = step.dependsOn ?? (i ? [plan.steps[i - 1].id!] : []);
    if (dependencies.some(id => !ids.has(id))) throw new Error("Plan dependencies must refer to earlier steps");
    ids.add(step.id);
    step.dependsOn = dependencies;
    step.acceptanceCriteria ??= [step.detail || step.title];
  }
  return plan;
}

export function finishPlanStep(plan: PlanState | null, args: Record<string, unknown>, runtime: TaskRuntime): string {
  if (currentTask()?.runId !== runtime.rootRunId) return "[Error: only the root coordinator can accept plan steps]";
  const step = plan?.steps.find(entry => entry.id === args.step_id);
  if (!plan || !step) return "[Error: unknown plan step_id]";
  const status = String(args.status);
  if (!["done", "blocked", "failed", "skipped"].includes(status) || typeof args.summary !== "string" || !args.summary.trim()) {
    return "[Error: finish_step requires a valid status and a nonempty summary]";
  }
  const ids = Array.isArray(args.evidence_ids) ? args.evidence_ids.filter((id): id is string => typeof id === "string") : [];
  const artifacts = Array.isArray(args.artifact_paths) ? args.artifact_paths.filter((p): p is string => typeof p === "string") : [];
  if (status === "done") {
    if (step.dependsOn?.some(id => plan.steps.find(entry => entry.id === id)?.status !== "done")) return "[Error: step dependencies have not been completed]";
    if (ids.some(id => !runtime.evidence.some(entry => entry.id === id && entry.status === "completed"))) return "[Error: completion references missing or unsuccessful evidence]";
    if (artifacts.some(p => !fs.existsSync(path.resolve(runtime.cwd, p)))) return "[Error: completion references a missing artifact]";
    if (!ids.length && !artifacts.length && !(typeof args.deliverable === "string" && args.deliverable.trim())) {
      return "[Error: done requires actual evidence, an existing artifact, or the final text deliverable]";
    }
  }
  step.status = status as PlanStepStatus;
  step.summary = args.summary.trim();
  if (typeof args.deliverable === "string") step.deliverable = args.deliverable;
  step.evidenceIds = ids;
  step.artifacts = artifacts;
  plan.stopped = plan.steps.some(entry => ["blocked", "failed", "cancelled"].includes(entry.status));
  const next = plan.steps.find(entry => entry.status === "pending" && entry.dependsOn?.every(id => plan.steps.find(s => s.id === id)?.status === "done"));
  if (status === "done" && next) next.status = "active";
  return JSON.stringify({ step_id: step.id, status: step.status, summary: step.summary });
}

export function settlePlan(plan: PlanState | null, cancelled = false): void {
  if (!plan) return;
  for (const step of plan.steps) if (step.status === "active") step.status = cancelled ? "cancelled" : "blocked";
  if (plan.steps.some(step => step.status !== "done" && step.status !== "skipped")) plan.stopped = true;
}
