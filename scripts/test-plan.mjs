import { isStandardFixtureReview, standardFixtureFinish, standardFixtureAssessment } from "./standard-fixture.mjs";
// Plan-first turns: a planner agent writes the steps, a worker agent executes
// them one at a time, and the top-right info card shows the plan as a timeline.
//
//   * the planner's answer is read leniently (bare JSON, fenced JSON, an object
//     behind a sentence, a numbered list) and anything unusable falls back to a
//     plain turn instead of failing it,
//   * each step runs on its own, in order, with the whole plan and its own step
//     in the system prompt — a step never starts before the previous one ended,
//   * the card draws pending steps lit, the running step as a highlighted row,
//     finished steps dark, top to bottom, with connectors between the nodes,
//   * a failed step stops the plan; a paused turn stops it without leaving a
//     step looking alive,
//   * the plan and its progress are saved with the session and come back on
//     reload, and
//   * the browser session plans the same way and publishes the plan.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "neutrino-plan-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

const { ChatScreen } = await import("../dist/screens/chat.js");
const { WebSession } = await import("../dist/web/session.js");
const { LLMClient } = await import("../dist/llm/client.js");
const { Buffer: ScreenBuffer } = await import("../dist/terminal/buffer.js");
const { loadSession, saveConfig } = await import("../dist/config.js");
const { defaultState } = await import("../dist/state.js");
const plan = await import("../dist/llm/plan.js");

const { C } = await import("../dist/colors.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out: ${label}`);
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// 1. Reading the planner's answer
// ---------------------------------------------------------------------------
{
  const json = JSON.stringify({
    goal: "build the scene",
    steps: [{ title: "Model the case from box.png", detail: "match the reference" }, { title: "Model the monitor" }],
  });
  let parsed = plan.parsePlan(json);
  assert.equal(parsed.steps.length, 2, "bare JSON is a plan");
  assert.equal(parsed.goal, "build the scene");
  assert.equal(parsed.steps[0].detail, "match the reference");
  assert.equal(parsed.steps[0].status, "pending", "a parsed step starts pending");

  parsed = plan.parsePlan("Sure! Here is the plan:\n```json\n" + json + "\n```\nEnjoy.");
  assert.equal(parsed?.steps.length, 2, "fenced JSON behind a sentence is still read");

  parsed = plan.parsePlan('{"steps": ["first action", "second action"]}');
  assert.deepEqual(parsed.steps.map((step) => step.title), ["first action", "second action"], "string steps are accepted");

  parsed = plan.parsePlan("1. Model the case\n2、Model the monitor\n3) Animate the camera");
  assert.equal(parsed?.steps.length, 3, "a numbered list is a usable plan");

  assert.equal(plan.parsePlan("Just one step: model it."), null, "prose without steps is not a plan");
  assert.equal(plan.parsePlan("- only one bullet"), null, "a single step is an answer, not a plan");
  assert.equal(plan.parsePlan("[Error: 401 unauthorized]"), null, "a failed planner answer is not a plan");
  assert.equal(plan.parsePlan('{"steps": []}'), null, "an empty plan is not a plan");
  const singleGroup = { title: "Connect and test the public route", kind: "implement", targets: ["src/entry.ts", "src/route.ts"],
    detail: "Exercise the route using its actual public entry point." };
  const oneStep = plan.resolveStandardPlan(JSON.stringify({ steps: [singleGroup] }), "Implement the route and verify it.", ".");
  assert.deepEqual(oneStep.steps, [{ ...singleGroup, status: "pending" }]);
  assert.equal(plan.resolveStandardPlan("- only one bullet", "Respond to the request.", "."), null);
  assert.equal(plan.resolveStandardPlan('{"steps":[', "Implement the route and verify it.", "."), null);

  const many = plan.parsePlan(JSON.stringify({ steps: Array.from({ length: 30 }, (_, i) => `step ${i}`) }));
  assert.equal(many.steps.length, plan.PLAN_MAX_STEPS, "the step count is bounded");

  assert.equal(plan.parsePlan('{"steps": [{"title": "  spaced   out  "}, {"title": "two"}]}').steps[0].title, "spaced out",
    "titles are folded into one line");
}

{
  const shared = { kind: "implement", work_group: "public dispatch" };
  const request = "Expose a working public dispatch route and verify it independently.";
  const steps = [
    { title: "Wire the exported dispatch route", targets: ["src/entry.ts"], acceptance_criteria: ["Import the public route"], ...shared },
    { title: "Connect the route to its handler", targets: ["src/handler.ts"], acceptance_criteria: ["Call the route in a smoke check"], ...shared },
    { title: "Implement a separate reporting field", kind: "implement", work_group: "reporting", targets: ["src/handler.ts"] },
    { title: "Run independent acceptance", kind: "verify", independent: true },
  ];
  const parsed = plan.parsePlan(JSON.stringify({ steps }));
  const compact = plan.coalesceStandardPlan(parsed, request);
  assert.equal(compact.steps.length, 3);
  assert.equal(parsed.steps.length, 4, "coalescing preserves the original plan object");
  assert.deepEqual(compact.steps[0].targets, ["src/entry.ts", "src/handler.ts"]);
  assert.ok(compact.steps[0].detail.includes("Connect the route to its handler"));
  const directive = plan.renderStepDirective("Current step: {{step}}\n{{detail}}", compact, 0);
  assert.match(directive, /Import the public route[\s\S]*Call the route in a smoke check/);
  assert.equal(compact.steps[1].title, steps[2].title);
  assert.equal(compact.steps[2].independent, true);
  assert.equal(plan.coalesceStandardPlan(parsed, "1. Wire the route\n2. Connect the handler separately"), parsed);
  const unknown = plan.normalizePlan({ steps: [steps[0], { ...steps[1], targets: [] }] });
  assert.equal(plan.coalesceStandardPlan(unknown, request).steps.length, 2);
  const dependent = plan.normalizePlan({ steps: [{ ...steps[0], id: "entry" }, { ...steps[1], dependsOn: ["entry"] }] });
  assert.equal(plan.coalesceStandardPlan(dependent, request), dependent);
}

{
  const request = "Implement the public initializer on a branch from main, test it and commit the changes.";
  const preparation = { title: "Create feature branch from main and inspect initialization internals", kind: "deliver",
    detail: "Create the feature branch from main and read the initializer sources." };
  const implementation = { title: "Implement the public initializer", kind: "implement", work_group: "initializer", targets: ["src/init.ts"],
    acceptance_criteria: ["The exported initializer returns the configured value"] };
  const focused = { title: "Run the focused public check", kind: "implement", work_group: "initializer", targets: ["test/init.test.ts"] };
  const verification = { title: "Run independent acceptance", kind: "verify", independent: true };
  const parsed = plan.normalizePlan({ steps: [preparation, implementation, focused, verification] });
  const merged = plan.coalesceStandardPlan(parsed, request);
  assert.equal(merged.steps.length, 2);
  assert.equal(parsed.steps.length, 4);
  assert.equal(merged.steps[0].title, implementation.title);
  assert.equal(merged.steps[0].kind, "implement");
  const directive = plan.renderStepDirective("Current step: {{step}}\n{{detail}}", merged, 0);
  assert.match(directive, /1\. Create feature branch[\s\S]*Verify the current branch before editing[\s\S]*2\. Implement the public initializer[\s\S]*3\. Run the focused public check/);
  assert.match(directive, /exported initializer returns the configured value/);
  assert.equal(merged.steps[1].independent, true);

  const separate = plan.coalesceStandardPlan(parsed, `${request} After inspection, wait for\nmy confirmation before editing.`);
  assert.equal(separate.steps[0].title, preparation.title);
  const independent = plan.normalizePlan({ steps: [{ ...preparation, independent: true }, implementation] });
  assert.equal(plan.coalesceStandardPlan(independent, request).steps.length, 2);
  const branchOnly = plan.normalizePlan({ steps: [{ ...preparation, title: "Create a branch from main" }, implementation] });
  assert.equal(plan.coalesceStandardPlan(branchOnly, request).steps.length, 2);
  const delivery = { title: "Run the suite and commit changes", kind: "deliver" };
  const linked = plan.normalizePlan({ steps: [
    { title: "Inspect supporting modules", kind: "inspect" }, branchOnly.steps[0], implementation,
    { title: "Add regression cases", kind: "implement", targets: ["test/api.ts"] }, delivery, verification,
  ] });
  const ordered = plan.coalesceStandardPlan(linked, request);
  assert.equal(ordered.steps.length, 2);
  assert.match(ordered.steps[0].detail, /Inspect supporting modules[\s\S]*Create a branch[\s\S]*Implement the public initializer[\s\S]*Add regression cases[\s\S]*commit changes/);
  assert.deepEqual(ordered.steps[0].targets, ["src/init.ts", "test/api.ts"]);
  assert.equal(ordered.steps[1].independent, true);
  assert.equal(plan.coalesceStandardPlan(linked, request + " Make separate commits.").steps.length, 6);
  assert.equal(plan.coalesceStandardPlan(linked, request + " Wait for approval before editing.").steps.length, 6);
  assert.equal(plan.coalesceStandardPlan(linked, "Implement the public initializer.").steps.length, 6);
  const chinese = plan.normalizePlan({ steps: [{ ...preparation, title: "从主分支创建功能分支并检查初始化源码" }, implementation] });
  assert.equal(plan.coalesceStandardPlan(chinese, "在新的功能分支上实现并验证初始化功能").steps.length, 1);
  assert.equal(plan.coalesceStandardPlan(chinese, "先检查并等待我确认，然后再编辑源码").steps.length, 2);
}

// ---------------------------------------------------------------------------
// 1b. When a request is worth planning
// ---------------------------------------------------------------------------
{
  const { needsPlan, PLAN_LENGTH_LIMIT } = plan;

  // One action, short, nothing to split: no planner round-trip.
  for (const simple of [
    "Run the test suite.",
    "给这个函数加个注释",
    "修一下登录页的按钮样式",
    "what does src/app.ts do?",
    "把它改成 --port",
    "解释一下这段代码",
  ]) {
    assert.equal(needsPlan(simple), false, `a simple request is not planned: ${simple}`);
  }

  // More than one thing, a brief, a list, or an explicit ask: plan it.
  for (const planned of [
    "Build the case from box.png, then model the monitor",
    "运行测试，并且把报错修掉",
    "先看一眼现在的实现，再决定怎么改",
    "1. 改配置\n2. 更新文档",
    "帮我列个计划",
    "按步骤来：先改配置",
    "Please plan this out before you start.",
    "x".repeat(PLAN_LENGTH_LIMIT + 10),
  ]) {
    assert.equal(needsPlan(planned), true, `this request is worth planning: ${planned.slice(0, 30)}`);
  }

  // One trailing full stop is one sentence; two are two.
  assert.equal(needsPlan("Fix the failing test."), false);
  assert.equal(needsPlan("Fix the failing test. It times out."), true);
  assert.equal(needsPlan("看一下这个报错。为什么？"), true);

  // 并发 / 合并 / 再运行一次 are not sequencing words.
  assert.equal(needsPlan("把并发数改成 4"), false);
  assert.equal(needsPlan("合并这两个分支"), false);
  assert.equal(needsPlan("再运行一次测试"), false);

  console.log("ok plan: only requests that need steps are planned");
}

// ---------------------------------------------------------------------------
// 2. Prompt text built from a plan
// ---------------------------------------------------------------------------
{
  const state = {
    goal: "the scene",
    steps: [
      { title: "Model the case", detail: "use box.png", status: "pending" },
      { title: "Animate the camera", status: "pending" },
    ],
  };
  assert.equal(plan.planSpec(state), "1. Model the case\n   detail: use box.png\n2. Animate the camera");

  const message = plan.planMessage(state);
  assert.ok(message.startsWith("Plan · 2 steps"), `plan message header (got ${message.split("\n")[0]})`);
  assert.ok(message.includes("1. Model the case") && message.includes("2. Animate the camera"), "every step is listed");
  assert.ok(message.includes("1. Model the case — use box.png"), "the detail stays on the step's line");

  const directive = plan.renderStepDirective(
    "step {{index}} of {{total}} — {{step}}\n{{plan}}\n{{detail}}",
    state,
    1,
  );
  assert.ok(directive.includes("step 2 of 2"), "the index is 1-based for the model");
  assert.ok(directive.includes("Model the case"), "the whole plan is repeated");
  assert.ok(directive.includes("Animate the camera"), "including the current step");
  assert.ok(!directive.includes("{{"), "every placeholder is substituted");

  const input = plan.buildPlannerInput({ request: "do it", cwd: "C:/work", transcript: "USER: earlier" });
  assert.ok(input.includes("Working directory: C:/work"));
  assert.ok(input.includes("USER: earlier"));
  assert.ok(input.trimEnd().endsWith("Current request:\ndo it"), "the request comes last");
}

// ---------------------------------------------------------------------------
// 3. The card as a vertical timeline
// ---------------------------------------------------------------------------
{
  const state = {
    goal: "",
    steps: [
      { title: "Model the case", status: "done" },
      { title: "Model the monitor", status: "active" },
      { title: "Animate the camera", status: "pending" },
    ],
  };
  const rows = plan.planCardRows(state, { width: 50, maxRows: 20 });
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["header", "step-done", "connector", "step-active", "connector", "step-pending"],
    "one node per step, in order, joined by a connector",
  );
  assert.equal(rows[0].text, "Plan · 1/3", "the header counts finished steps");
  assert.ok(rows[1].text.startsWith("✓ 1."), "a finished step is ticked");
  assert.ok(rows[3].text.startsWith("● 2."), "the running step is the filled node");
  assert.ok(rows[5].text.startsWith("○ 3."), "a step still to come is an open node");

  state.steps[2].status = "done";
  assert.equal(plan.planCardRows(state, { width: 50, maxRows: 20 })[0].text, "Plan · 2/3", "counts follow the states");
  state.steps[2].status = "failed";
  assert.match(plan.planCardRows(state, { width: 50, maxRows: 20 })[0].text, /· failed/, "a failure shows in the header");
  state.steps[2].status = "pending";
  state.stopped = true;
  assert.match(plan.planCardRows(state, { width: 50, maxRows: 20 })[0].text, /· stopped/, "a stopped plan says so");

  // A long plan is windowed around the running step instead of being cut off at
  // the top: the reader needs to know about the steps on both sides.
  const long = {
    goal: "",
    steps: Array.from({ length: 9 }, (_, i) => ({
      title: `step number ${i + 1}`,
      status: i < 6 ? "done" : i === 6 ? "active" : "pending",
    })),
  };
  const narrow = plan.planCardRows(long, { width: 40, maxRows: 8 });
  assert.ok(narrow.length <= 8, `the card respects its row budget (got ${narrow.length})`);
  assert.ok(narrow.some((row) => row.kind === "step-active"), "the running step is always in the window");
  assert.ok(narrow.some((row) => row.kind === "more"), "steps outside the window are counted, not dropped silently");

  // Width is measured in columns, so a CJK plan cannot overflow the card.
  const cjk = { goal: "", steps: [{ title: "按照 box.png 对机箱进行建模", status: "pending" }, { title: "第二部分", status: "active" }] };
  for (const row of plan.planCardRows(cjk, { width: 24, maxRows: 10 })) {
    assert.ok(plan.planRowsWidth([row]) <= 24, `row fits its width: ${row.text}`);
  }
}

// ---------------------------------------------------------------------------
// 4. Plan bookkeeping
// ---------------------------------------------------------------------------
{
  const saved = { goal: "", steps: [{ title: "a", status: "done" }, { title: "b", status: "active" }] };
  const restored = plan.resumePlan(saved);
  assert.equal(restored.steps[1].status, "pending", "a reloaded plan has no step running");
  assert.equal(restored.stopped, true, "and it says why it is not running");

  const fresh = { goal: "", steps: [{ title: "a", status: "pending" }] };
  assert.equal(plan.advancePlan(fresh, 0, "active"), true);
  assert.equal(fresh.steps[0].status, "active");
  assert.equal(fresh.stopped ?? false, false);
  assert.equal(plan.stopPlan(fresh), true, "stopping moves the running step back to pending");
  assert.equal(fresh.steps[0].status, "pending");
  assert.equal(fresh.stopped, true);
  assert.equal(plan.stopPlan(fresh), false, "stopping twice is a no-op");

  assert.equal(plan.lastRequestText([{ role: "user", content: "old" }, { role: "assistant", content: "x" }, { role: "user", content: "new" }]), "new");
  const transcript = plan.planTranscript([
    { role: "user", content: "first" },
    { role: "tool", name: "read_file", result: "z".repeat(2000) },
    { role: "user", content: "second" },
  ]);
  assert.ok(transcript.includes("USER: first"));
  assert.ok(transcript.includes("TOOL read_file"), "tool output is named");
  assert.ok(transcript.length < 700, `tool output is clipped (got ${transcript.length})`);
  assert.ok(!transcript.includes("second"), "the current request is not duplicated");
}

// ---------------------------------------------------------------------------
// 5. A planned turn in the terminal
// ---------------------------------------------------------------------------

const PLAN_JSON = JSON.stringify({
  goal: "build the scene",
  steps: [
    { title: "Model the case from box.png", detail: "match the size in the reference" },
    { title: "Model the monitor from vision.jpg" },
    { title: "Animate the camera", detail: "push in, orbit, pull back" },
  ],
});

const calls = [];
let scripted = [];
const originalStream = LLMClient.prototype.streamTurn;
LLMClient.prototype.streamTurn = async function* (messages, tools, options) {
  this.toolCalls = [];
  this.outcome = { status: "completed" };
  // Keep this suite's call list focused on planner/worker UI transitions.
  if (isStandardFixtureReview(messages)) { yield standardFixtureAssessment; return; }
  calls.push({ messages: JSON.parse(JSON.stringify(messages)), tools: (tools ?? []).length, maxOutputTokens: options?.maxOutputTokens });
  const next = scripted.shift();
  if (!next) throw new Error("Unexpected model request in the plan fixture");
  if (next.gate) await next.gate;
  if (next.throw) throw next.throw;
  if (next.outcome) this.outcome = next.outcome;
  const finish = standardFixtureFinish(messages, tools, next.text);
  if (finish) { this.toolCalls = [finish]; return; }
  yield next.text;
};

const screens = [];

function makeScreen() {
  const screen = new ChatScreen("");
  screen.app = { width: 100, height: 32, state: defaultState(), render() {}, popScreen() {}, showToast() {} };
  screen.onActivate();
  screens.push(screen);
  return screen;
}

function draw(screen, w = 100, h = 32) {
  screen.app.width = w;
  screen.app.height = h;
  const buf = new ScreenBuffer(w, h);
  screen.render(buf);
  return buf;
}

const rows = (buf) => buf.cells.map((row) => row.map((cell) => cell.ch).join("").trimEnd());
const textOf = (buf) => rows(buf).join("\n");
const rowOf = (buf, needle) => rows(buf).findIndex((row) => row.includes(needle));
/** The cell of the first occurrence of `glyph` on the row that contains `needle`. */
function cellOf(buf, needle, glyph) {
  const y = rowOf(buf, needle);
  assert.ok(y >= 0, `row "${needle}" is on screen`);
  const row = buf.cells[y];
  const x = row.findIndex((cell) => cell.ch === glyph);
  assert.ok(x >= 0, `"${glyph}" is on the row with "${needle}"`);
  return row[x].style;
}

try {
  saveConfig({ plan_first: true });

  // 5a. The planner's steps are executed in order, one agent loop each.
  {
    calls.length = 0;
    const screen = makeScreen();
    const gate = deferred();
    scripted = [
      { text: PLAN_JSON },
      { text: "STEP-ONE-REPLY" },
      { text: "STEP-TWO-REPLY", gate: gate.promise },
      { text: "STEP-THREE-REPLY" },
    ];

    screen.liveSend("Describe the case, then explain the monitor design and camera movement");
    await waitFor(() => screen.plan?.steps[1]?.status === "active", "the second step to start");

    assert.match(calls[0].messages[0].content, /"kind": "implement", "targets": \["path\/to\/file"\]/);
    // The plan so far, straight from the state machine.
    assert.deepEqual(screen.plan.steps.map((step) => step.status), ["done", "active", "pending"]);
    assert.equal(screen.plan.steps[0].detail, "match the size in the reference", "details survive parsing");
    assert.equal(screen.showInfo, true, "the card opens as soon as the plan is written");

    // The plan is an ordinary message in the transcript, ahead of the work.
    const transcript = screen.messages.filter((message) => message.role !== "system");
    assert.equal(transcript[0].role, "user");
    assert.equal(transcript[1].role, "assistant");
    assert.ok(transcript[1].content.includes("Plan · 3 steps"), "the user sees the steps as a message");
    assert.ok(transcript[1].content.includes("Model the monitor from vision.jpg"));

    // The card: nodes top to bottom, three distinct states.
    const buf = draw(screen);
    const text = textOf(buf);
    assert.match(text, /Plan · 1\/3/, "the header counts the finished step");
    const y1 = rowOf(buf, "1. Model the case from box.png");
    const y2 = rowOf(buf, "2. Model the monitor from vision.jpg");
    const y3 = rowOf(buf, "3. Animate the camera");
    assert.ok(y1 >= 0 && y2 >= 0 && y3 >= 0, "every step is on the card");
    assert.ok(y1 < y2 && y2 < y3, "steps read top to bottom in execution order");
    assert.ok(rows(buf)[y1 + 1].includes("│"), "the nodes are joined by a connector");

    // Colours carry the state: done dark, running highlighted, pending lit.
    const done = cellOf(buf, "1. Model the case", "✓");
    assert.deepEqual(done.fg, C.dim, "a finished step is drawn dark");
    const active = cellOf(buf, "2. Model the monitor", "●");
    assert.deepEqual(active.fg, C.accent, "the running step is drawn in the accent colour");
    assert.deepEqual(active.bg, C.highlightBg, "on a highlighted bar");
    const pending = cellOf(buf, "3. Animate the camera", "○");
    assert.deepEqual(pending.fg, C.assistant, "a pending step stays lit");

    // Every step saw the plan and its own place in it, and nothing else ran.
    gate.resolve();
    await waitFor(() => !screen.busy, "the plan to finish");
    assert.deepEqual(screen.plan.steps.map((step) => step.status), ["done", "done", "done"]);
    assert.equal(screen.plan.stopped ?? false, false, "a finished plan is not stopped");

    assert.equal(calls.length, 4, "one planner request plus one request per step");
    assert.equal(calls[0].tools, 0, "the planner gets no tools: it only writes the plan");
    for (let i = 1; i <= 3; i++) {
      assert.ok(calls[i].tools > 0, `step ${i} runs with the tools`);
      const handoff = calls[i].messages.at(-1).content;
      assert.ok(handoff.includes(`step ${i} of 3`), `step ${i} is told which step it is`);
      assert.equal(calls[i].messages.filter(m => m.content?.startsWith("Plan · 3 steps")).length, 1);
      assert.equal(calls[i].messages.some(m => m.content?.includes("2. Model the monitor from vision.jpg")), true);
      assert.doesNotMatch(handoff, /Working plan:/);
      if (i > 1) {
        assert.equal(calls[i].tools, calls[i - 1].tools);
        assert.deepEqual(calls[i].messages.slice(0, -2), calls[i - 1].messages, "handoff appends to the previous prompt");
      }
    }

    // On screen: every node is finished and drawn dark.
    const finished = draw(screen);
    assert.match(textOf(finished), /Plan · 3\/3 · done/);
    for (const title of ["1. Model the case", "2. Model the monitor", "3. Animate the camera"]) {
      assert.deepEqual(cellOf(finished, title, "✓").fg, C.dim, `${title} is dark once finished`);
    }

    // The plan is part of the saved conversation, with its progress.
    const saved = loadSession(screen.sessionId);
    assert.equal(saved.plan.steps.length, 3);
    assert.deepEqual(saved.plan.steps.map((step) => step.status), ["done", "done", "done"]);

    // Reopening the conversation shows the same card without re-running anything.
    const reopened = new ChatScreen("");
    reopened.app = { width: 100, height: 32, state: defaultState(), render() {}, popScreen() {} };
    reopened.loadedMessages = saved.messages;
    reopened.loadedPlan = saved.plan;
    reopened.onActivate();
    screens.push(reopened);
    reopened.showInfo = true;
    const restored = textOf(draw(reopened));
    assert.match(restored, /Plan · 3\/3 · done/, "a saved plan comes back on reload");
    assert.ok(restored.includes("2. Model the monitor from vision.jpg"));

    console.log("ok tui: the planner writes the steps, the worker runs them in order, the card follows");
  }

  // 5b. A planner answer that is not a plan leaves the turn exactly as before.
  {
    calls.length = 0;
    const screen = makeScreen();
    scripted = [{ text: "I would simply answer, but here is a paragraph." }, { text: "ok" }];
    screen.liveSend("say hello, then say goodbye");
    await waitFor(() => !screen.busy, "the unplanned turn to finish");
    assert.equal(screen.plan, null, "no plan is invented");
    assert.equal(calls.length, 2, "the planner was asked once, then the worker answered directly");
    const text = textOf(draw(screen));
    assert.ok(!text.includes("Plan · "), "no plan message is added");
    assert.ok(text.includes("ok"), "the worker answered the request itself");
    console.log("ok tui: an unusable plan falls back to a plain turn");
  }

  {
    calls.length = 0;
    saveConfig({ plan_first: true, task_budget_scope: "task", task_max_tokens: 100_000,
      task_review_reserve_tokens: 20_000, task_max_output_tokens: 16_384 });
    const screen = makeScreen();
    const request = "Describe the case, then explain the monitor design with the supplied materials.";
    scripted = [{ text: '{"steps":[', outcome: { status: "failed", error: { code: "output_limit", message: "Planner budget reached" } } },
      { text: "The full request can be handled in this turn." }];
    screen.liveSend(request);
    await waitFor(() => !screen.busy, "the planner output limit to fall back");
    assert.equal(screen.plan, null);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].tools, 0);
    assert.equal(calls[0].maxOutputTokens, 8192);
    assert.ok(calls[1].tools > 0);
    assert.equal(calls[1].maxOutputTokens, 16_384);
    assert.ok(calls[1].messages.some(message => message.role === "user" && message.content === request));
    assert.doesNotMatch(textOf(draw(screen)), /Planner budget reached/);
    saveConfig({ plan_first: true });
    console.log("ok tui: capped planner truncation keeps the full request and normal executor budget");
  }

  // 5c. Planning can be turned off, by config and by the environment.
  {
    calls.length = 0;
    saveConfig({ plan_first: false });
    const screen = makeScreen();
    scripted = [{ text: "direct answer" }];
    screen.liveSend("answer directly");
    await waitFor(() => !screen.busy, "the direct turn to finish");
    assert.equal(calls.length, 1, "no planner request when planning is off");
    assert.equal(screen.plan, null);
    assert.ok(textOf(draw(screen)).includes("direct answer"));

    calls.length = 0;
    saveConfig({ plan_first: true });
    process.env.NEUTRINO_PLAN = "off";
    const envOff = makeScreen();
    scripted = [{ text: "direct again" }];
    envOff.liveSend("answer directly");
    await waitFor(() => !envOff.busy, "the env-off turn to finish");
    assert.equal(calls.length, 1, "NEUTRINO_PLAN=off wins over the config");
    delete process.env.NEUTRINO_PLAN;
    saveConfig({ plan_first: true });
    console.log("ok tui: planning is on by default and can be switched off");
  }

  // 5c-bis. A simple request never asks the planner at all.
  {
    calls.length = 0;
    saveConfig({ plan_first: true });
    delete process.env.NEUTRINO_PLAN;
    const screen = makeScreen();
    scripted = [{ text: "The case is a compact rectangular enclosure." }];
    screen.liveSend("Describe the case in one sentence.");
    await waitFor(() => !screen.busy, "the simple turn to finish");
    assert.equal(calls.length, 1, "a one-action request costs one model call, not two");
    assert.equal(screen.plan, null, "and no plan is invented for it");
    const text = textOf(draw(screen));
    assert.ok(!text.includes("Plan · "), "no plan rows are shown");
    assert.ok(!text.includes("**Plan**"), "and no plan message is written");
    assert.ok(text.includes("compact rectangular enclosure"), "the answer is there");
    console.log("ok tui: a simple request runs in one pass, without the planner");
  }

  // 5d. Pausing mid-plan leaves no step running.
  {
    calls.length = 0;
    const screen = makeScreen();
    const gate = deferred();
    scripted = [
      { text: PLAN_JSON },
      { text: "ONE" },
      { text: "TWO", gate: gate.promise },
      { text: "THREE" },
    ];
    screen.liveSend("build it, then verify it");
    await waitFor(() => screen.plan?.steps[1]?.status === "active", "the second step to start");

    // ESC closes the card, the next two presses pause the turn.
    for (let i = 0; i < 3; i++) screen.onKey({ name: "escape", ctrl: false, meta: false, shift: false });
    assert.equal(screen.paused, true, "the turn is paused");
    assert.equal(screen.plan.steps[1].status, "pending", "a paused step is no longer marked as running");
    assert.equal(screen.plan.stopped, true, "and the plan says it stopped");

    screen.showInfo = true;
    const text = textOf(draw(screen));
    assert.match(text, /Plan · 1\/3 · stopped/, "the card explains that the plan is not running");
    assert.ok(!text.includes("●"), "nothing looks active after the pause");

    gate.resolve();
    await sleep(30);
    console.log("ok tui: pausing a plan stops it instead of leaving a step alive");
  }

  // 5e. A step that fails stops the plan; the rest is never started.
  {
    calls.length = 0;
    const screen = makeScreen();
    scripted = [
      { text: PLAN_JSON },
      { text: "", throw: new Error("provider exploded") },
      { text: "SHOULD-NOT-RUN" },
    ];
    screen.liveSend("build it, then verify it");
    await waitFor(() => !screen.busy, "the failed turn to end");
    assert.deepEqual(screen.plan.steps.map((step) => step.status), ["failed", "pending", "pending"],
      "only the step that ran is marked, the rest stays for a re-plan");
    assert.equal(calls.length, 2, "a failed step stops the plan instead of continuing");
    const text = textOf(draw(screen));
    assert.match(text, /Plan · 0\/3 · failed/);
    assert.ok(!text.includes("SHOULD-NOT-RUN"));
    console.log("ok tui: a failed step stops the plan and leaves the rest pending");
  }

  // 5f. Without a plan the card is still the token card it always was.
  {
    const screen = makeScreen();
    screen.tokens = { prompt: 11, completion: 22 };
    screen.showInfo = true;
    const text = textOf(draw(screen));
    assert.ok(text.includes("Tokens"), "the token card still opens");
    assert.ok(text.includes("Prompt: 11") && text.includes("Total: 33"));
    assert.ok(!text.includes("Plan ·"), "no plan rows without a plan");
    console.log("ok tui: the card still shows token usage when nothing is planned");
  }

  // ---- browser ---------------------------------------------------------

  // 6. The browser session plans the same way and publishes the plan.
  {
    calls.length = 0;
    saveConfig({ plan_first: true });
    const model = { name: "test", url: "", api_key: "test", supports_streaming: true };
    const session = new WebSession(
      { id: "plan-web", provider: "test", model: "test", intensity: "High", cwd: process.cwd(), messages: [] },
      model,
    );
    session.start();
    try {
      scripted = [{ text: PLAN_JSON }, { text: "one" }, { text: "two" }, { text: "three" }];
      session.liveSend("Describe the scene, then explain the camera movement");
      await waitFor(() => session.liveSnapshot().busy, "the web turn to start");
      await waitFor(() => !session.liveSnapshot().busy, "the web turn to finish");

      const snapshot = session.liveSnapshot();
      assert.equal(snapshot.busy, false);
      assert.ok(snapshot.plan, "the snapshot carries the plan for the browser to draw");
      assert.deepEqual(snapshot.plan.steps.map((step) => step.status), ["done", "done", "done"]);
      assert.ok(snapshot.messages.some((message) => message.content?.includes("Plan · 3 steps")),
        "the plan message is part of the transcript");
      assert.equal(calls.length, 4, "the browser plans once and runs three steps");
      for (let i = 2; i <= 3; i++) {
        assert.deepEqual(calls[i].messages.slice(0, -2), calls[i - 1].messages, "the Web handoff keeps the previous prompt");
        assert.match(calls[i].messages.at(-1).content, new RegExp(`step ${i} of 3`));
        assert.equal(calls[i].messages.filter(m => m.content?.startsWith("Plan · 3 steps")).length, 1);
        assert.doesNotMatch(calls[i].messages.at(-1).content, /Working plan:/);
      }

      const saved = loadSession("plan-web");
      assert.equal(saved.plan.steps.length, 3, "the browser session saves the plan too");
      console.log("ok web: plans a turn, publishes the plan and saves its progress");
    } finally {
      session.dispose();
    }
  }
} finally {
  LLMClient.prototype.streamTurn = originalStream;
  for (const screen of screens) screen.onDeactivate();
  delete process.env.NEUTRINO_PLAN;
  fs.rmSync(testHome, { recursive: true, force: true });
}

console.log("PLAN TESTS PASSED");
