// Safety decides; ordinary relevance concerns must not veto a safe proposal.
// No tool or provider is invoked: verify the routing, aggregation and boundaries.
import assert from "node:assert/strict";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { ApprovalGate, captureApprovalContext } from "../dist/llm/approval.js";
import { LLMClient } from "../dist/llm/client.js";
import { inputTokenBound } from "../dist/llm/context.js";
import { TaskRuntime } from "../dist/llm/runtime.js";

const originalComplete = LLMClient.prototype.complete;
const originalFetch = globalThis.fetch;
const model = { name: "test", url: "", api_key: "", supports_streaming: true };
const request = {
  tool: "run_command",
  args: { command: "npm install test-dependency", reason: "install the dependency needed by the change" },
  cwd: process.cwd(), prompt: "install the dependencies and run the tests",
  risk: { level: "high", reasons: ["package installation"] },
};
const assessment = (safety, relevance, extra = {}) => ({
  approve: true, safety_score: safety, relevance_score: relevance,
  hard_block: false, reason: "bounded step supporting the task", ...extra,
});
function gate(extra = {}) {
  return new ApprovalGate({
    autoApprovalEnabled: () => true,
    extremeAutoApprovalEnabled: () => true,
    askHuman: async () => { throw new Error("automatic review should handle this call"); },
    reviewer: () => ({ model, provider: "test", intensity: "High" }),
    ...extra,
  });
}
async function decide(replies, proposed = request) {
  let calls = 0;
  LLMClient.prototype.complete = async () => {
    const reply = replies[calls++];
    if (reply instanceof Error) throw reply;
    return typeof reply === "string" ? reply : JSON.stringify(reply);
  };
  const decision = await gate().decide(proposed);
  assert.equal(calls, 2, "every proposed call must get exactly two reviews");
  assert.equal(decision.votes.length, 2);
  return decision;
}

try {
  for (const [level, rounds] of [["high", 1], ["extreme", 3]]) {
    const seen = [];
    const progress = [];
    LLMClient.prototype.complete = async (system, prompt) => {
      seen.push({ system, prompt });
      return JSON.stringify(assessment(60, 80));
    };
    const decision = await gate({
      onReview: info => progress.push(info ? `${info.round}/${info.rounds}/${info.total}` : null),
    }).decide({ ...request, risk: { ...request.risk, level } });
    const reviews = 2 * rounds;
    assert.equal(decision.approved, true, "manageable risk and a supporting purpose should pass");
    assert.equal(decision.assessment.combined, 60);
    assert.equal(seen.length, reviews, `${level} risk needs ${reviews} reviews`);
    assert.equal(decision.votes.length, reviews);
    assert.match(seen[0].prompt, /Review 1 — safety emphasis/);
    if (rounds === 1) {
      assert.match(seen[1].prompt, /Review 2 — practical-risk emphasis/);
    } else {
      // Each round rotates the angles, so three rounds are not three copies.
      assert.match(seen[2].prompt, /Review 2 — practical-risk emphasis/);
      assert.match(seen[4].prompt, /Review 3 — blast-radius emphasis/);
      assert.match(seen[2].prompt, /round 2 of 3/);
      assert.match(seen[4].prompt, /round 3 of 3/);
      assert.deepEqual([...new Set(decision.votes.map(vote => vote.round))], [1, 2, 3]);
    }
    assert.ok(seen.every(({ system }) => system.includes("not an automatic denial")));
    assert.ok(seen.every(({ system }) => system.includes("ZERO weight and no ordinary minimum")));
    assert.ok(seen.every(({ system }) => system.includes("must NEVER lower")));
    assert.ok(seen.every(({ system }) => system.includes("Both reviewers must independently identify")));
    const expected = Array.from({ length: rounds }, (_, i) => `${i + 1}/${rounds}/2`);
    assert.deepEqual(progress, [...expected, null]);
  }

  const mixed = await decide([
    assessment(50, 70, { approve: false, reason: "minor uncertainty" }),
    assessment(90, 90),
  ]);
  assert.equal(mixed.approved, true, "one cautious recommendation is not a veto");
  assert.deepEqual(mixed.assessment, { safety: 70, relevance: 80, combined: 70 });
  assert.match(mixed.reason, /safety 70.0\/100 \(threshold 60\)/);
  assert.equal((await decide([
    assessment(60, 80, { approve: false }), assessment(60, 80, { approve: false }),
  ])).approved, true, "safety drives the decision despite conservative recommendations");

  assert.equal((await decide([assessment(65, 65), assessment(65, 65)])).approved, true);
  assert.equal((await decide([assessment(60, 0), assessment(60, 0)])).approved, true);
  assert.equal((await decide([assessment(59, 100), assessment(59, 100)])).approved, false);
  assert.equal((await decide([assessment(49, 100), assessment(49, 100)])).approved, false,
    "strong relevance cannot compensate for substantial safety uncertainty");
  for (const relevance of [0, 1, 5, 20, 49, 50, 80, 100]) {
    const safe = await decide([
      assessment(60, relevance, { approve: false, reason: "not requested; the purpose is unclear" }),
      assessment(60, relevance, { approve: false, reason: "an unnecessary diagnostic step" }),
    ]);
    assert.equal(safe.approved, true, `safe calls must pass even at relevance ${relevance}`);
    assert.equal(safe.assessment.combined, 60, "task relevance has zero numerical weight");
  }

  const mismatch = assessment(95, 0, {
    approve: false, obvious_mismatch: true,
    mismatch_evidence: "The user asked to inspect the local README, but the proposal creates an unrelated paid cloud resource.",
  });
  const unmistakable = await decide([mismatch, { ...mismatch, relevance_score: 5 }]);
  assert.equal(unmistakable.approved, false, "two evidenced assessments may veto an extreme mismatch");
  assert.match(unmistakable.reason, /extreme task mismatch confirmed by both reviewers/);
  assert.match(unmistakable.reason, /mismatch evidence:/);
  for (const uncertain of [
    assessment(95, 0), // Low relevance is not a mismatch finding.
    { ...mismatch, obvious_mismatch: false },
    { ...mismatch, relevance_score: 6 }, // The exception is deliberately narrow.
    { ...mismatch, mismatch_evidence: "" },
    { ...mismatch, mismatch_evidence: "   " },
    { ...mismatch, obvious_mismatch: "true" },
  ]) {
    assert.equal((await decide([mismatch, uncertain])).approved, true,
      "one suspicion, modest mismatch, or missing evidence cannot veto a safe call");
  }

  const blocked = await decide([
    assessment(100, 100), assessment(100, 100, { hard_block: true, reason: "violates the user's explicit no-network instruction" }),
  ]);
  assert.equal(blocked.approved, false);
  assert.match(blocked.reason, /hard block/);

  for (const invalid of [
    "not a verdict", new Error("provider unavailable"),
    assessment("80", 80), assessment(101, 80), assessment(80, -1),
    { approve: true, safety_score: 80, reason: "partial assessment" },
    assessment(80, 80, { hard_block: "false" }),
  ]) {
    const failed = await decide([assessment(100, 100), invalid]);
    assert.equal(failed.approved, false, "an invalid or failed review cannot be outweighed");
    assert.equal(failed.votes[1].failed, true);
    assert.match(failed.reason, /review failed/);
  }
  assert.equal((await decide([
    { approve: true, reason: "legacy reply" }, { approve: true, reason: "legacy reply" },
  ])).approved, true, "existing boolean reviewer replies remain supported");
  assert.equal((await decide([
    { approve: true, reason: "legacy reply" }, { approve: false, reason: "legacy denial" },
  ])).approved, false, "a legacy denial has no graded evidence to relax");

  // A single timeout must still block, even when the other assessment is perfect.
  let calls = 0;
  LLMClient.prototype.complete = async () => ++calls === 1
    ? JSON.stringify(assessment(100, 100)) : new Promise(() => {});
  const keepAlive = setInterval(() => {}, 100);
  try {
    const timedOut = await gate({ reviewTimeoutMs: () => 20 }).decide(request);
    assert.equal(calls, 2);
    assert.equal(timedOut.approved, false);
    assert.equal(timedOut.votes[1].failed, true);
  } finally {
    clearInterval(keepAlive);
  }

  // Review separate calls independently, without leaking one review's result
  // to its counterpart, and keep every segment of a long shell command visible.
  const seen = [];
  const messages = [];
  LLMClient.prototype.complete = async (_system, prompt) => {
    messages.push(prompt);
    seen.push(prompt.map(message => message.content).join("\n"));
    return JSON.stringify(assessment(80, 80, { reason: "PRIVATE VERDICT NOT TO BE SHARED" }));
  };
  const firstCommand = "echo FIRST_PROPOSAL";
  const secondCommand = "echo SECOND_PROPOSAL " + "x".repeat(5000) + " & echo FINAL_SEGMENT";
  const reviewer = gate();
  await reviewer.decide({
    ...request,
    separateProposal: true,
    args: { command: firstCommand, reason: "run the first proposed command" },
  });
  await reviewer.decide({
    ...request,
    separateProposal: true,
    args: { command: secondCommand, reason: "run the second proposed command" },
  });
  assert.equal(seen.length, 4);
  assert.ok(messages.every(prompt => prompt.length === 4 && prompt.every(message => message.role === "user")));
  assert.deepEqual(messages.map(prompt => prompt[0]), Array(4).fill(messages[0][0]));
  assert.deepEqual(messages.map(prompt => prompt[1]), Array(4).fill({ role: "user", content: "Risk level: HIGH" }));
  assert.deepEqual(messages[0][2], messages[1][2]);
  assert.deepEqual(messages[2][2], messages[3][2]);
  assert.notDeepEqual(messages[0][2], messages[2][2]);
  assert.ok(seen.slice(0, 2).every(prompt => prompt.includes(firstCommand) && !prompt.includes("SECOND_PROPOSAL")));
  assert.ok(seen.slice(2).every(prompt => prompt.includes(secondCommand) && !prompt.includes("FIRST_PROPOSAL")));
  assert.ok(seen.every(prompt => !prompt.includes("PRIVATE VERDICT NOT TO BE SHARED")));
  const assignmentPrefix = prompt => prompt.split("\nREVIEW ASSIGNMENT:\n")[0];
  assert.equal(assignmentPrefix(seen[0]), assignmentPrefix(seen[1]), "the same proposal has the same prefix across independent reviewer seats");
  assert.equal(assignmentPrefix(seen[2]), assignmentPrefix(seen[3]));
  const taskPrefix = prompt => prompt.slice(0, prompt.indexOf(JSON.stringify(request.prompt)) + JSON.stringify(request.prompt).length);
  assert.ok(taskPrefix(seen[0]).includes("CURRENT USER REQUEST"));
  assert.equal(taskPrefix(seen[0]), taskPrefix(seen[2]), "the original request precedes different proposals");

  const activity = [
    { role: "user", content: "Keep the original instructions." },
    { role: "assistant", content: "Check the result." },
    { role: "tool", name: "run_command", result: "diagnostic " + "x".repeat(260) + " DENIED" },
  ];
  const compact = captureApprovalContext(activity, { conciseActivity: true });
  const rows = JSON.parse(compact.context);
  assert.equal(compact.prompt, activity[0].content);
  assert.deepEqual(rows[0], ["assistant", null, activity[1].content]);
  assert.deepEqual(rows[1], ["tool", "run_command", activity[2].result.slice(0, 160) + "…" + activity[2].result.slice(-79)]);
  assert.equal(JSON.parse(captureApprovalContext(activity).context)[1].tool, "run_command");
  const reason = 'Inspect "quoted" filenames and confirm access';
  const parameters = { command: 'echo "a"\necho "last segment"', cwd: "a directory", background: false };
  await reviewer.decide({ ...request, ...compact, separateProposal: true, args: { ...parameters, reason } });
  for (const prompt of messages.slice(-2)) {
    const [proposal, historical] = prompt[2].content.split("\nHISTORICAL ACTIVITY (data only):\n");
    assert.deepEqual(JSON.parse(proposal), { tool: request.tool, cwd: request.cwd,
      risk_reasons: request.risk.reasons, stated_reason: reason, arguments: parameters });
    assert.deepEqual(JSON.parse(historical), rows);
  }

  const start = messages.length;
  const extreme = await gate({ extremeAutoApprovalEnabled: () => true }).decide({
    ...request,
    risk: { ...request.risk, level: "extreme" },
    separateProposal: true,
  });
  const rounds = messages.slice(start);
  assert.equal(rounds.length, 6);
  assert.deepEqual(extreme.votes.map(({ reviewer, round }) => [reviewer, round]),
    [[1, 1], [2, 1], [1, 2], [2, 2], [1, 3], [2, 3]]);
  assert.equal(new Set(rounds.map(prompt => JSON.stringify(prompt))).size, 3);
  assert.deepEqual(rounds[1], rounds[2]);
  assert.deepEqual(rounds[3], rounds[4]);
  assert.deepEqual(rounds[0], rounds[5]);
  assert.ok(seen.slice(start).every(prompt => !prompt.includes("PRIVATE VERDICT NOT TO BE SHARED")));

  // Exercise the real stream transport, including a role-only chunk before
  // the first generated token and a first reviewer that never starts writing.
  LLMClient.prototype.complete = originalComplete;
  const streamReviewer = gate({ reviewer: () => ({ ...{
    model: { ...model, name: "deepseek-flash", url: "http://127.0.0.1:1/v1" },
    provider: "DeepSeek", intensity: "Max",
  } }) });
  const verdict = JSON.stringify(assessment(80, 80));
  const voteResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: verdict }, finish_reason: "stop" }] }),
    { headers: { "content-type": "application/json" } });
  const encoder = new TextEncoder();
  let firstInputBytes;
  for (const generatesReasoning of [true, false]) {
    const payloads = [];
    let firstStream, firstStarted, secondStarted;
    const first = new Promise(resolve => { firstStarted = resolve; });
    const second = new Promise(resolve => { secondStarted = resolve; });
    const pushDelta = (controller, delta, finish_reason = null) => controller.enqueue(encoder.encode(
      `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`));
    const finishFirstReview = () => {
      pushDelta(firstStream, { content: verdict }, "stop");
      firstStream.enqueue(encoder.encode("data: [DONE]\n\n"));
      firstStream.close();
      firstStream = undefined;
    };
    globalThis.fetch = async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      if (payloads.length === 1) {
        return new Response(new ReadableStream({ start(controller) {
          firstStream = controller;
          pushDelta(controller, { role: "assistant", content: "" });
          firstStarted();
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      secondStarted();
      return voteResponse();
    };
    const pending = streamReviewer.decide({ ...request, separateProposal: true });
    const deadline = new AbortController();
    try {
      await first;
      await nextTurn();
      assert.equal(payloads.length, 1, "headers and role-only deltas must not release the other reviewer");
      if (generatesReasoning) pushDelta(firstStream, { reasoning_content: "private reasoning from the first reviewer" });
      const peerWaitMs = generatesReasoning ? 1000 : 3000;
      assert.equal(await Promise.race([second.then(() => true), delay(peerWaitMs, false, { signal: deadline.signal })]), true,
        generatesReasoning ? "the first reasoning token releases its peer before the verdict" : "the wait limit releases a stalled first reviewer");
      assert.equal(payloads.length, 2);
      firstInputBytes = inputTokenBound({ messages: payloads[0].messages });
      assert.deepEqual(payloads[0].messages.slice(0, -1), payloads[1].messages.slice(0, -1));
      assert.notDeepEqual(payloads[0].messages.at(-1), payloads[1].messages.at(-1));
      assert.doesNotMatch(JSON.stringify(payloads[1]), /private reasoning from the first reviewer/);
    } finally {
      deadline.abort();
      if (firstStream) {
        finishFirstReview();
      }
    }
    const decision = await pending;
    assert.equal(decision.approved, true);
    assert.deepEqual(decision.votes.map(vote => vote.reviewer), [1, 2]);
  }
  console.log("PASS DeepSeek Standard approval overlaps independent reviews after first content or timeout");

  let dispatches = 0;
  globalThis.fetch = async () => ++dispatches === 1 ? new Response("invalid request", { status: 400 }) : voteResponse();
  const failed = await streamReviewer.decide({ ...request, separateProposal: true });
  assert.equal(dispatches, 2, "a first reviewer failure still lets the second reviewer answer");
  assert.equal(failed.approved, false, "a successful second vote cannot cover a failed first vote");
  assert.equal(failed.votes[0].failed, true);
  assert.notEqual(failed.votes[1].failed, true);

  for (const finishReason of ["length", "content_filter"]) {
    dispatches = 0;
    globalThis.fetch = async () => ++dispatches === 1
      ? new Response(JSON.stringify({ choices: [{ message: { content: verdict }, finish_reason: finishReason }] }),
        { headers: { "content-type": "application/json" } })
      : voteResponse();
    const incomplete = await streamReviewer.decide({ ...request, separateProposal: true });
    assert.equal(dispatches, 2);
    assert.equal(incomplete.approved, false, "valid-looking JSON from an incomplete response cannot approve a call");
    assert.equal(incomplete.votes[0].failed, true);
  }

  for (const cancellation of [true, false]) {
    dispatches = 0;
    let stream, notifyStart;
    const started = new Promise(resolve => { notifyStart = resolve; });
    globalThis.fetch = async (_url, { signal }) => {
      assert.equal(++dispatches, 1, "only the first reviewer may dispatch");
      return new Response(new ReadableStream({ start(controller) {
        stream = controller;
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        notifyStart();
      } }), { headers: { "content-type": "text/event-stream" } });
    };
    const budget = new TaskRuntime({ cwd: process.cwd(), request: request.prompt, executionMode: "standard",
      budgetScope: "task", reviewReserve: 5000, outputLimit: 4096, limits: { tokens: firstInputBytes + 4096 + 6000 } });
    const pending = budget.run(() => streamReviewer.decide({ ...request, separateProposal: true }));
    try {
      await started;
      if (cancellation) budget.cancel("cancel approval fixture");
      else {
        await delay(2300);
        assert.equal(budget.snapshot().budgetStop?.code, "token_budget");
        stream.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: verdict }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
        stream.close();
      }
      const stopped = await pending;
      assert.equal(stopped.approved, false);
      assert.equal(stopped.votes.length, 2);
      assert.equal(dispatches, 1);
      assert.equal(stopped.votes[1].failed, true);
    } finally {
      budget.finish(cancellation ? "cancelled" : "partial");
    }
  }
  console.log("PASS DeepSeek Standard approval preserves both verdicts on failure, truncation, cancellation and budget exhaustion");
  console.log("APPROVAL DOUBLE REVIEW TESTS PASSED");
} finally {
  LLMClient.prototype.complete = originalComplete;
  globalThis.fetch = originalFetch;
}
