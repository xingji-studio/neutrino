import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), "tmp-neutrino-prompt-cache-")));
const oldFetch = globalThis.fetch;
const environment = Object.fromEntries(["NEUTRINO_HOME", "NEUTRINO_PLUGIN_HOME"].map(key => [key, process.env[key]]));
process.env.NEUTRINO_HOME = path.join(root, "home");
process.env.NEUTRINO_PLUGIN_HOME = path.join(root, "plugins");
const { LLMClient } = await import("../dist/llm/client.js");
const { cacheableSystemMessage, markPromptDispatched } = await import("../dist/llm/prompt-cache.js");
const { TaskRuntime } = await import("../dist/llm/runtime.js");
const { StandardTask } = await import("../dist/llm/standard.js");
const { executeTool, getToolDefinitions } = await import("../dist/llm/tools.js");
const { DiagnosticRecorder, DiagnosticRequest } = await import("../dist/llm/diagnostics.js");
const { ChatScreen } = await import("../dist/screens/chat.js");
const { WebSession } = await import("../dist/web/session.js");
const { loadAgentPrompt } = await import("../dist/config.js");
const { loadProPrompt } = await import("../dist/pro/config.js");
const { prepareContext, inputTokenBound, measureMainPrompt, standardRuntimeNotice, commandEvidenceExcerpt } = await import("../dist/llm/context.js");
const runtimes = [];
const captured = [];
const tools = [{ type: "function", function: { name: "read_file", description: "Read current file", parameters: {
  type: "object", properties: { path: { type: "string" } }, required: ["path"],
} } }];
const model = { name: "claude-sonnet-4-6", url: "https://api.anthropic.com/v1", api_key: "fixture-key", supports_streaming: false };
const usage = { input_tokens: 13, cache_read_input_tokens: 1200, cache_creation_input_tokens: 300, output_tokens: 7 };
const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
for (const [prototype, fields] of [[ChatScreen.prototype, { activeAgentMode: "standard" }],
  [WebSession.prototype, { mode: "standard", activeAgentMode: "standard" }]]) {
  const runtime = new TaskRuntime({ request: "Describe the repository layout.", cwd: root, executionMode: "standard" });
  runtimes.push(runtime);
  const task = new StandardTask(runtime);
  const agent = Object.assign(Object.create(prototype), { ...fields, messages: [], context: null, standardTask: task,
    goals: { instructions: () => "" } });
  assert.match(task.instructions(), /Completion checkpoint initially required: false/);
  await runtime.run(async () => {
    const history = [{ role: "user", content: "Describe the repository layout." }];
    const before = agent.buildApiMessages(history);
    runtime.recordTool("run_command", { command: "Get-ChildItem" }, "repository entries", "completed");
    const after = agent.buildApiMessages(history);
    assert.equal(task.required, true);
    assert.equal(after[0].content, before[0].content,
      "tool evidence does not rewrite the TUI or Web system prompt at a plan handoff");
  });
}
console.log("PASS TUI and Web Standard system prompts stay stable when execution evidence changes completion requirements");
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body); captured.push({ url, body });
  return body.model.startsWith("claude")
    ? json({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage })
    : json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1513, completion_tokens: 7, total_tokens: 1520 } });
};
async function request(messages, options = {}) {
  const client = new LLMClient(options.model ?? model, options.provider ?? "Anthropic", "High");
  let text = "";
  for await (const chunk of client.streamTurn(messages, options.tools ?? tools, { retry: { attempts: 1 }, ...options.stream })) text += chunk;
  assert.equal(text, "OK"); assert.equal(client.outcome.status, "completed");
  return { client, body: captured.at(-1).body };
}
const controls = body => (body.cache_control ? 1 : 0) + (body.tools ?? []).filter(tool => tool.cache_control).length +
  (Array.isArray(body.system) ? body.system : []).filter(block => block.cache_control).length +
  body.messages.reduce((n, message) => n + (Array.isArray(message.content) ? message.content.filter(block => block.cache_control).length : 0), 0);

try {
  const stable = "Fixed agent instructions. ".repeat(250);
  const first = cacheableSystemMessage(stable + "\n\nStep: inspect", stable);
  const messages = [first, { role: "user", content: "Implement the feature." }];
  const original = structuredClone({ messages, tools });
  const a = await request(messages);
  const b = await request([cacheableSystemMessage(stable + "\n\nStep: verify", stable), ...messages.slice(1)]);
  assert.deepEqual(a.body.cache_control, { type: "ephemeral" });
  assert.deepEqual(a.body.system[0], { type: "text", text: stable, cache_control: { type: "ephemeral" } });
  assert.equal(a.body.system.map(block => block.text).join(""), first.content, "splitting a system block preserves every character");
  assert.deepEqual(a.body.tools, b.body.tools);
  assert.deepEqual(a.body.system[0], b.body.system[0], "step changes leave an explicitly written static prefix reusable");
  assert.notEqual(a.body.system[1].text, b.body.system[1].text);
  assert.equal(controls(a.body), 3);
  assert.deepEqual({ messages, tools }, original, "cache decoration never mutates input definitions or transcript");
  assert.deepEqual(a.client.usage, { prompt: 1513, completion: 7, total: 1520 }, "cached reads AND writes remain in context and budget accounting");
  console.log("PASS Anthropic: automatic conversation cache plus independent tools/static-prefix breakpoints; exact prompt and input objects preserved");

  // Many intervening blocks must not make the static prefix depend on the tail's lookback window.
  const history = Array.from({ length: 48 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `history ${i}` }));
  const c = await request([first, ...history]);
  const d = await request([first, ...history, { role: "user", content: "Continue" }]);
  assert.deepEqual(c.body.system, d.body.system);
  assert.deepEqual(c.body.messages, d.body.messages.slice(0, -1));
  assert.deepEqual(c.body.system[0].cache_control, { type: "ephemeral" });

  const signed = [
    { type: "thinking", thinking: "preserve this verbatim", signature: "signed-value" },
    { type: "tool_use", id: "t1", name: "read_file", input: { path: "file.ts" } },
  ];
  const toolHistory = [first, { role: "user", content: "Inspect" }, { role: "assistant", anthropic_content: signed },
    { role: "tool", tool_call_id: "t1", content: "current contents" }];
  const e = await request(toolHistory);
  assert.deepEqual(e.body.messages[1].content, signed);
  assert.deepEqual(e.body.messages[2].content, [{ type: "tool_result", tool_use_id: "t1", content: "current contents" }]);
  assert.equal("cache_control" in signed[0], false);
  assert.equal("cache_control" in signed[1], false);
  for (const count of [2, 3, 4]) {
    const blocks = Array.from({ length: count }, (_, i) => ({ type: "text", text: `imported ${i}`, cache_control: { type: "ephemeral" } }));
    const result = await request([first, { role: "assistant", anthropic_content: blocks }, { role: "user", content: "next" }]);
    assert.equal(controls(result.body), count, "imported explicit cache policies take precedence");
    assert.deepEqual(result.body.messages[0].content, blocks);
  }
  const imported = [{ type: "text", text: "last block", cache_control: { type: "ephemeral", ttl: "1h" } }];
  const f = await request([first, { role: "assistant", anthropic_content: imported }]);
  assert.equal(f.body.cache_control, undefined, "do not add a conflicting automatic TTL to an already marked last block");
  assert.equal(controls(f.body), 1, "a short-TTL breakpoint must not precede an imported long-TTL breakpoint");
  console.log("PASS append-only history, 48-block conversations, signed thinking/tool results, imported breakpoint limits and TTLs");

  const proxy = await request(messages, { model: { ...model, url: "https://proxy.invalid/v1" } });
  assert.equal(proxy.body.system, first.content);
  assert.equal(controls(proxy.body), 0, "custom Anthropic-compatible gateways retain their original wire protocol");

  const openAI = { name: "gpt-4.1", url: "https://api.openai.com/v1", api_key: "fixture-key", supports_streaming: false };
  const oa = await request(messages, { model: openAI, provider: "OpenAI" });
  const ob = await request([cacheableSystemMessage(stable + "\n\nNew task metadata", stable), { role: "user", content: "different request" }], { model: openAI, provider: "OpenAI" });
  assert.match(oa.body.prompt_cache_key, /^neutrino:[a-f0-9]{55}$/);
  assert.equal(oa.body.prompt_cache_key, ob.body.prompt_cache_key, "routing follows the reusable prefix, not the request suffix or random client identity");
  assert.equal(oa.body.messages[0].content, first.content);
  assert.ok(oa.body.messages.every(message => !("cachePrefixLength" in message)));
  const changedTools = structuredClone(tools); changedTools[0].function.description += " with changed semantics";
  assert.notEqual((await request(messages, { model: openAI, provider: "OpenAI", tools: changedTools })).body.prompt_cache_key, oa.body.prompt_cache_key);
  assert.notEqual((await request([cacheableSystemMessage("Different prefix", "Different prefix"), messages[1]], { model: openAI, provider: "OpenAI" })).body.prompt_cache_key, oa.body.prompt_cache_key);
  for (const other of [
    { ...openAI, url: "https://compatible.invalid/v1" },
    { ...openAI, name: "gpt-5.6" }, { ...openAI, name: "gpt-6.2" },
    { ...openAI, name: "deepseek-flash", url: "https://api.deepseek.com/v1" },
  ]) {
    const result = await request(messages, { model: other, provider: "OpenAI" });
    assert.equal(result.body.prompt_cache_key, undefined);
    assert.ok(result.body.messages.every(message => !("cachePrefixLength" in message)));
  }
  console.log("PASS stable private OpenAI routing keys, model/tool/prefix isolation, modern automatic routing and compatible endpoint isolation");

  for (const [prototype, mode] of [[ChatScreen.prototype, "standard"], [WebSession.prototype, "standard"], [WebSession.prototype, "pro"]]) {
    const agent = Object.assign(Object.create(prototype), { mode, activeAgentMode: "standard", messages: [], context: null,
      standardTask: null, goals: { instructions: () => "\n\nPersistent goal: keep going" } });
    const api = agent.buildApiMessages([{ role: "user", content: "request" }], mode === "pro" ? "Pro task directive" : undefined);
    const base = mode === "pro" ? loadProPrompt("main_model") : loadAgentPrompt("standard");
    assert.equal(api[0].content.slice(0, api[0].cachePrefixLength), base);
    assert.equal(api[0].content, base + "\n\nPersistent goal: keep going" + (mode === "pro" ? "\n\nPro task directive" : ""));
  }
  const runtime = new TaskRuntime({ request: "fixture", cwd: root }); runtimes.push(runtime);
  let suffix = 0;
  runtime.plugins = { toolPolicy: () => undefined, requestSuffix: async () => `\nPlugin request suffix ${++suffix}`, pins: [], diagnostics: [], ui: [] };
  await runtime.run(async () => {
    const p = await request([{ role: "system", content: stable }, messages[1]]);
    const q = await request([{ role: "system", content: stable }, messages[1]]);
    assert.deepEqual(p.body.system[0], q.body.system[0]);
    assert.notEqual(p.body.system[1].text, q.body.system[1].text);
    const hinted = await request(messages);
    assert.equal(hinted.body.system[0].text, stable, "a hook preserves the caller's more precise static boundary");
    assert.equal(messages[0].content, first.content);
  });
  console.log("PASS TUI, Web, Pro builders and changing request.before hooks retain stable boundaries and original instructions");

  // A second round used to rewrite already-sent duplicate tool results even far
  // below context limits, throwing away the provider's cached conversation tail.
  const body = "A current file observation. ".repeat(180);
  const historyWithDuplicates = () => [
    { role: "system", content: "Keep all original constraints." }, { role: "user", content: "Implement and verify." },
    ...Array.from({ length: 3 }, (_, i) => [
      { role: "assistant", content: "Inspect", tool_calls: [{ id: `read-${i}`, type: "function", function: { name: "read_file", arguments: '{"path":"file.ts"}' } }] },
      { role: "tool", tool_call_id: `read-${i}`, content: `${body}\n[Task evidence: e${i}; status=completed]` },
    ]).flat(),
    { role: "assistant", content: "Next action" },
  ];
  const deepseek = { name: "deepseek-flash", url: "https://api.deepseek.com/v1", api_key: "fixture-key", supports_streaming: false };
  const dispatched = historyWithDuplicates();
  const beforeDispatch = structuredClone(dispatched);
  const sent = await request(dispatched, { model: deepseek, provider: "DeepSeek" });
  let compacted = 0;
  const contextOptions = { tools, capacity: 1_000_000, workingSet: true,
    createClient() { throw new Error("Small histories need no compression request"); },
    onCheckpoint(stats) { compacted += stats.deduplicated_bodies; } };
  await prepareContext({ ...contextOptions, messages: dispatched });
  assert.deepEqual(dispatched, beforeDispatch, "an already-sent prefix stays unchanged while capacity is ample");
  assert.equal(compacted, 0);
  const sentAgain = await request(dispatched, { model: deepseek, provider: "DeepSeek" });
  assert.deepEqual(sentAgain.body.messages, sent.body.messages, "new clients retain the same serialized provider prefix");
  const unsent = historyWithDuplicates();
  await prepareContext({ ...contextOptions, messages: unsent });
  assert.ok(compacted > 0, "unsent duplicate bodies still get the original early token reduction");
  compacted = 0;
  await prepareContext({ ...contextOptions, messages: dispatched,
    remainingBudget: inputTokenBound({ messages: dispatched, tools }) + 10_000 });
  assert.equal(compacted, 0, "budget compaction never rewrites sent tool bodies");
  assert.ok(dispatched.length < beforeDispatch.length, "budget pressure drops complete exchanges");
  for (const message of dispatched.filter(m => m.role === "tool")) {
    assert.deepEqual(message, beforeDispatch.find(m => m.tool_call_id === message.tool_call_id));
  }
  console.log("PASS provider-independent dispatched-prefix preservation, unsent deduplication and budget-pressure compaction");

  const requestAnchor = { role: "user", content: "Fixed task. ".repeat(210) };
  const growingHistory = [
    { role: "system", content: "Fixed instructions. ".repeat(960) },
    requestAnchor,
  ];
  const largeSchema = [{ type: "function", function: { name: "probe", description: "Fixed tool. ".repeat(850), parameters: { type: "object" } } }];
  const activeStep = standardRuntimeNotice("You are executing step 2 of 3.");
  const measuredContext = { previousMainPrompt: { inputBytes: 160_000, inputTokens: 40_000 } };
  let firstGroup, previousMainPrompt;
  for (let round = 1; round <= 84; round++) {
    if (round === 20) growingHistory.push(activeStep);
    const id = `probe-${round}`;
    growingHistory.push({ role: "assistant", content: `Worked on step ${round}`, reasoning_content: `full thinking for step ${round}`,
      tool_calls: [{ id, type: "function", function: { name: "probe", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: `Result #${round} `.repeat(560) + `\n[Task evidence: ${id}; status=completed]` });
    if (round === 1) firstGroup = growingHistory.slice(0, 4);
    const before = growingHistory.slice();
    await prepareContext({ ...contextOptions, previousMainPrompt: previousMainPrompt ?? measuredContext.previousMainPrompt,
      messages: growingHistory, tools: largeSchema, outputLimit: 32768,
      activeStep: round >= 20 ? activeStep : undefined, remainingBudget: 3_000_000 });
    assert.deepEqual(growingHistory.slice(0, 4), firstGroup, "the original request and inspection prefix stay intact");
    for (const [index, message] of growingHistory.entries()) {
      if (message.tool_calls?.length) {
        assert.ok(before.includes(message), "retained assistant reasoning is unmodified");
        assert.equal(growingHistory[index + 1]?.tool_call_id, message.tool_calls[0].id);
      }
    }
    if (round >= 20) assert.ok(growingHistory.includes(activeStep), "the latest execution step survives packing");
    markPromptDispatched(growingHistory);
    const bytes = inputTokenBound({ messages: growingHistory, tools: largeSchema });
    previousMainPrompt = measureMainPrompt(growingHistory, bytes, bytes / 4, previousMainPrompt);
  }
  assert.equal(growingHistory.some(message => message.content?.startsWith("Working context checkpoint")), false,
    "steady growth preserves its successful prefix until the hard context limit requires packing");
  const checkpointedHistory = growingHistory.slice();
  let hardLimitCheckpoint;
  await prepareContext({ ...contextOptions, messages: checkpointedHistory, tools: largeSchema, capacity: 96_000,
    outputLimit: 32_768, activeStep, remainingBudget: 3_000_000, previousMainPrompt,
    onCheckpoint(stats) { hardLimitCheckpoint = stats; } });
  assert.ok(hardLimitCheckpoint?.compacted && hardLimitCheckpoint.retained_request_boundary > 0,
    "a hard-limit checkpoint retains the newest successful request boundary that fits");
  assert.ok(checkpointedHistory.some(message => message.content?.startsWith("Working context checkpoint")));

  {
    const exchange = (id, size) => [
      { role: "assistant", reasoning_content: `Full reasoning for ${id}`,
        tool_calls: [{ id, type: "function", function: { name: "probe", arguments: "{}" } }] },
      { role: "tool", tool_call_id: id, content: id + "x".repeat(size) },
    ];
    const head = growingHistory.slice(0, 2);
    const shorter = [...head, activeStep, ...exchange("first-observation", 79_000)];
    const cached = [...shorter, ...exchange("second-observation", 36_000)];
    const previous = [...cached, ...exchange("old-observation", 73_000), ...exchange("optional-recent", 16_000)];
    const required = exchange("latest-result", 5_500);
    const transcript = [...previous, ...required];
    const bytes = messages => inputTokenBound({ messages, tools: largeSchema });
    let measured = measureMainPrompt(shorter, bytes(shorter), bytes(shorter) / 4);
    measured = measureMainPrompt(cached, bytes(cached), bytes(cached) / 4, measured);
    measured = measureMainPrompt(previous, bytes(previous), bytes(previous) / 4, measured);
    assert.ok(bytes(previous) < 240_000 && bytes(transcript) > 240_000);
    let checkpoint;
    await prepareContext({ ...contextOptions, capacity: 96_000, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activeStep, previousMainPrompt: measured, onCheckpoint(stats) { checkpoint = stats; } });
    assert.equal(checkpoint.retained_request_boundary, cached.length);
    assert.deepEqual(transcript.slice(0, cached.length), cached);
    assert.deepEqual(transcript.slice(-2), required);
    assert.equal(transcript.some(m => m.tool_call_id === "optional-recent"), false);
  }
  console.log("PASS a previous request boundary takes priority over optional recent exchanges");

  {
    const head = [{ role: "system", content: "Stable instructions" }, requestAnchor];
    const earlier = [...head, { role: "assistant", content: "a".repeat(142_000) }];
    const last = [...earlier, { role: "assistant", content: "b".repeat(47_000) }];
    const call = { role: "assistant", reasoning_content: "Check the current revision.",
      tool_calls: [{ id: "current-result", type: "function", function: { name: "read_file", arguments: "{}" } }] };
    const result = { role: "tool", tool_call_id: "current-result", content: "c".repeat(25_000) };
    const transcript = [...last, { role: "assistant", content: "💡".repeat(40_000) }, call, result];
    const measure = (messages, previous) => {
      const bytes = inputTokenBound({ messages, tools });
      return measureMainPrompt(messages, bytes, Math.ceil(bytes / 4), previous);
    };
    let summarized = false;
    let checkpoint;
    await prepareContext({ ...contextOptions, messages: transcript, capacity: 96_000,
      previousMainPrompt: measure(last, measure(earlier)), onCheckpoint(stats) { checkpoint = stats; },
      createClient() { summarized = true; throw new Error("A shorter cached request already fits"); } });
    assert.equal(summarized, false);
    assert.equal(checkpoint.retained_request_boundary, earlier.length);
    assert.deepEqual(transcript.slice(0, earlier.length), earlier);
    assert.deepEqual(transcript.slice(-2), [call, result]);
  }
  console.log("PASS mixed-width context retains a fitting request boundary and the latest tool exchange without another model request");

  {
    const cachedPrefix = [growingHistory[0], { role: "user", content: "Inspect the current project state." },
      { role: "assistant", tool_calls: [{ id: "long-read", type: "function",
        function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "long-read", content: "Stable observation. ".repeat(17_000) }];
    const prefixBytes = inputTokenBound({ messages: cachedPrefix, tools: largeSchema });
    assert.ok(prefixBytes > 240_000, "the successful prompt exceeds Standard's 60,000-token soft working set");
    markPromptDispatched(cachedPrefix);
    const previousPrompt = measureMainPrompt(cachedPrefix, prefixBytes, Math.ceil(prefixBytes / 4));
    const step = standardRuntimeNotice("Continue with the next planned step.");
    const optionalHistory = { role: "assistant", content: "Superseded intermediate note. ".repeat(2000) };
    const latestCall = { role: "assistant", tool_calls: [{ id: "latest", type: "function",
      function: { name: "run_task_check", arguments: "{}" } }] };
    const latestResult = { role: "tool", tool_call_id: "latest", content: "Latest check passed." };
    const transcript = [...cachedPrefix, step, optionalHistory, latestCall, latestResult];
    const transcriptBytes = inputTokenBound({ messages: transcript, tools: largeSchema });
    const remainingBudget = transcriptBytes + 4096 + 32_768 + 1024;
    let checkpoint;
    await prepareContext({ ...contextOptions, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activeStep: step, remainingBudget, previousMainPrompt: previousPrompt,
      onCheckpoint(stats) { checkpoint = stats; } });
    assert.ok(checkpoint?.compacted);
    assert.equal(checkpoint.retained_request_boundary, cachedPrefix.length,
      "a confirmed boundary remains reusable above the soft working-set target when hard limits allow it");
    assert.deepEqual(transcript.slice(0, cachedPrefix.length), cachedPrefix);
    assert.equal(transcript.includes(optionalHistory), false, "optional history yields space to preserve the cached prefix");
    assert.equal(transcript[transcript.indexOf(latestResult) - 1], latestCall);
    assert.ok(inputTokenBound({ messages: transcript, tools: largeSchema }) + 32_768 + 1024 <= remainingBudget);
  }
  console.log("PASS a dispatched prefix above the soft working set survives when hard context and budget limits allow it");

  {
    const history = [growingHistory[0], { role: "user", content: "Earlier request. ".repeat(2200) },
      { role: "assistant", content: "Earlier response. ".repeat(1600) }, requestAnchor, activeStep];
    const previousObservation = { role: "assistant", content: "Previously inspected state. ".repeat(1550) };
    const shared = [...history, previousObservation];
    const later = { role: "assistant", content: "A superseded diagnostic. ".repeat(3500) };
    const required = [
      { role: "assistant", reasoning_content: "The new check uses the latest revision.",
        tool_calls: [{ id: "continued-check", type: "function", function: { name: "probe", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "continued-check", content: "Latest verification. ".repeat(2000) },
    ];
    const previous = [...shared, later];
    const transcript = [...previous, ...required];
    const bytes = messages => inputTokenBound({ messages, tools: largeSchema });
    const anchor = measureMainPrompt(shared, bytes(shared), bytes(shared) / 4);
    const measured = measureMainPrompt(previous, bytes(previous), bytes(previous) / 4, anchor);
    assert.ok(bytes(previous) < 240_000 && bytes(transcript) > 240_000);
    assert.ok(bytes([...shared, ...required]) > 160_000, "the verified boundary and needed evidence exceed the soft target");

    let checkpoint;
    await prepareContext({ ...contextOptions, capacity: 96_000, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activeStep, previousMainPrompt: measured, onCheckpoint(stats) { checkpoint = stats; } });
    assert.equal(checkpoint.retained_request_boundary, shared.length);
    assert.ok(checkpoint.after_bytes <= 240_000);
    assert.deepEqual(transcript.slice(0, shared.length), shared, "earlier turns stay before the user's current request");
    assert.deepEqual(transcript.slice(-2), required);
    assert.equal(transcript.includes(later), false);
  }
  console.log("PASS multi-turn packing keeps the original request order and a cached boundary using spare room above the soft target");

  const priorCheckpoint = checkpointedHistory.findIndex(message => message.content?.startsWith("Working context checkpoint"));
  const cachedPrefix = checkpointedHistory.slice(0, priorCheckpoint + 1);
  const failedChecks = ["variant-one", "variant-two"].flatMap(id => [
    { role: "assistant", reasoning_content: "Tentative analysis. ".repeat(3100),
      tool_calls: [{ id, type: "function", function: { name: "run_task_check", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: `Verifier reported an assertion failure.\n[Task evidence: ${id}; status=failed]` },
  ]);
  const recentCall = { role: "assistant", reasoning_content: "Check the newest result.",
    tool_calls: [{ id: "recent", type: "function", function: { name: "run_task_check", arguments: "{}" } }] };
  const recentResult = { role: "tool", tool_call_id: "recent", content: "Latest variant passed with updated inputs." };
  const mixedHistory = [...cachedPrefix, ...(cachedPrefix.includes(activeStep) ? [] : [activeStep]),
    ...failedChecks, recentCall, recentResult];
  const tightBudget = 270_000;
  assert.ok(inputTokenBound({ messages: mixedHistory, tools: largeSchema }) + 32768 > tightBudget);
  markPromptDispatched(mixedHistory.slice(0, -2));
  await prepareContext({ ...contextOptions, ...measuredContext, messages: mixedHistory, tools: largeSchema, outputLimit: 32768,
    activeStep, remainingBudget: tightBudget });
  assert.ok(cachedPrefix.every((message, index) => mixedHistory[index] === message),
    "large older failures must not displace the cached checkpoint when the budget shrinks");
  assert.ok(inputTokenBound({ messages: mixedHistory, tools: largeSchema }) + 32768 < tightBudget);
  assert.ok(mixedHistory.includes(recentCall));
  assert.equal(mixedHistory[mixedHistory.indexOf(recentCall) + 1], recentResult);
  assert.ok(mixedHistory.includes(activeStep));
  for (const id of ["variant-one", "variant-two"]) {
    assert.ok(mixedHistory.some(message => message.content?.includes(`Task evidence: ${id}; status=failed`)),
      "omitted failing exchanges leave an evidence reference");
  }
  console.log("PASS oversized historical failures leave evidence references without replacing the cached checkpoint");

  await prepareContext({ ...contextOptions, messages: growingHistory, tools: largeSchema, outputLimit: 32768,
    activeStep, remainingBudget: 68_000 });
  assert.ok(growingHistory.includes(requestAnchor) && growingHistory.includes(activeStep), "budget pressure preserves the actual user request and active step");
  assert.ok(inputTokenBound({ messages: growingHistory, tools: largeSchema }) + 32768 < 68_000);
  const recentRead = { role: "assistant", reasoning_content: "Confirm the patch after its tests ran.",
    tool_calls: [{ id: "recent-read", type: "function", function: { name: "read_file", arguments: '{"path":"src/feature.ts"}' } }] };
  const readResult = { role: "tool", tool_call_id: "recent-read", content: `Latest implementation:\n${"const value = source();\n".repeat(520)}` };
  const closingHistory = [...mixedHistory.slice(0, 2), activeStep, ...failedChecks, recentRead, readResult];
  const closingBudget = 55_000;
  const progress = "Recorded task progress: run_task_check passed, evidence-id=current-check.";
  await prepareContext({ ...contextOptions, messages: closingHistory, tools: largeSchema, outputLimit: 32768,
    budgetOutputFloor: 4096, activeStep, remainingBudget: closingBudget, evidenceBrief: () => progress });
  assert.ok(closingHistory.includes(readResult), "fit a smaller response before discarding the latest complete exchange");
  assert.equal(closingHistory[closingHistory.indexOf(readResult) - 1], recentRead);
  assert.ok(closingHistory.some(message => message.content?.includes(progress)), "a small progress summary survives tight packing");
  assert.ok(inputTokenBound({ messages: closingHistory, tools: largeSchema }) + 4096 < closingBudget);

  const savedPrefix = [...growingHistory.slice(0, 2), {
    role: "assistant", reasoning_content: "Inspect the prior state.",
    tool_calls: [{ id: "cached-read", type: "function", function: { name: "read_file", arguments: "{}" } }],
  }, { role: "tool", tool_call_id: "cached-read", content: "Recorded initial state. ".repeat(1500) }];
  const savedBytes = inputTokenBound({ messages: savedPrefix, tools: largeSchema });
  markPromptDispatched(savedPrefix);
  const savedPrompt = measureMainPrompt(savedPrefix, savedBytes, Math.ceil(savedBytes / 4));
  const rebuiltPrefix = JSON.parse(JSON.stringify(savedPrefix));
  const nextStepMessages = [...rebuiltPrefix, activeStep];
  const nextStepBytes = inputTokenBound({ messages: nextStepMessages, tools: largeSchema });
  const nextStepPrompt = measureMainPrompt(nextStepMessages, nextStepBytes, Math.ceil(nextStepBytes / 4), savedPrompt);
  assert.deepEqual(nextStepPrompt.history.boundaries, [savedPrefix.length, nextStepMessages.length],
    "a plan handoff preserves request boundaries across reconstructed API message objects");
  markPromptDispatched(nextStepMessages);
  const recentEvidence = [recentRead, readResult];
  const withPrefix = inputTokenBound({ messages: [...nextStepMessages, ...recentEvidence], tools: largeSchema }) + 4096;
  const withoutPrefix = inputTokenBound({ messages: [...nextStepMessages.slice(0, 2), ...recentEvidence], tools: largeSchema }) + 4096;
  assert.ok(withPrefix * 0.6 < savedBytes && savedBytes > withoutPrefix);
  for (const inputRoom of [withPrefix, withoutPrefix]) {
    const transcript = [...nextStepMessages, ...failedChecks, ...recentEvidence];
    const remainingBudget = inputRoom + 32_768 + 1024;
    let checkpoint;
    await prepareContext({ ...contextOptions, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activeStep, remainingBudget, previousMainPrompt: nextStepPrompt, onCheckpoint(stats) { checkpoint = stats; } });
    const fits = inputRoom === withPrefix;
    assert.ok(checkpoint?.compacted && checkpoint.budget_limited);
    assert.equal(checkpoint.retained_request_boundary, fits ? nextStepMessages.length : 0);
    if (fits) {
      assert.deepEqual(transcript.slice(0, nextStepMessages.length), nextStepMessages);
      assert.ok(checkpoint.after_bytes > inputRoom * 0.6, "the dispatched boundary only fits beyond the soft packing target");
    } else {
      assert.ok(!transcript.includes(rebuiltPrefix.at(-1)), "drop the saved exchange when even the full input allowance cannot fit it");
    }
    assert.ok(inputTokenBound({ messages: transcript, tools: largeSchema }) + 32_768 + 1024 <= remainingBudget);
    assert.ok(transcript.includes(activeStep) && transcript.includes(readResult));
    assert.equal(transcript[transcript.indexOf(readResult) - 1], recentRead);
    for (const id of ["variant-one", "variant-two"]) {
      assert.ok(transcript.some(message => message.content?.includes(`Task evidence: ${id}; status=failed`)));
    }
  }
  console.log("PASS budget packing keeps a dispatched boundary when it fits alongside full output and recent evidence");
  {
    const [system, request] = savedPrefix;
    const plan = { role: "assistant", content: "Plan · 2 steps\n1. Inspect original state\n2. Verify the result" };
    const earlier = { role: "assistant", content: "Old discussion. ".repeat(3000) };
    const prefix = [system, request, plan, earlier];
    const previous = measureMainPrompt(prefix, inputTokenBound({ messages: prefix, tools: largeSchema }), 15_000);
    const latest = [activeStep, ...recentEvidence];
    const transcript = [...prefix, ...latest];
    const inputRoom = inputTokenBound({ messages: [system, request, plan, ...latest], tools: largeSchema }) + 4096;
    await prepareContext({ ...contextOptions, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activePlan: plan, activeStep, remainingBudget: inputRoom + 32_768 + 1024, previousMainPrompt: previous });
    assert.deepEqual(transcript.slice(0, 3), [system, request, plan], "hard packing retains the complete plan with the brief");
    assert.equal(transcript.filter(message => message === plan).length, 1);
    assert.ok(!transcript.includes(earlier), "the prior boundary cannot fit this request");
    assert.ok(transcript.includes(activeStep));
    assert.deepEqual(transcript.slice(-2), recentEvidence);
  }
  console.log("PASS Standard retains a single full plan when only the brief and latest exchange can fit");
  {
    const prefix = [...savedPrefix.slice(0, -1), { ...savedPrefix.at(-1), content: "Recorded initial state. ".repeat(450) }];
    const prefixBytes = inputTokenBound({ messages: prefix, tools: largeSchema });
    const previous = measureMainPrompt(prefix, prefixBytes, Math.ceil(prefixBytes / 4));
    const notice = standardRuntimeNotice("A fresh completion check is required.", true);
    const required = [activeStep, notice, ...recentEvidence];
    const inputRoom = inputTokenBound({ messages: [...prefix, ...required], tools: largeSchema }) + 2048;
    const remainingBudget = inputRoom + 4096 + 1024;
    assert.ok(inputTokenBound({ messages: [...prefix.slice(0, 2), ...required], tools: largeSchema }) >
      remainingBudget - 32_768 - 1024, "even the required new evidence needs a smaller output allowance");
    const transcript = [...prefix, activeStep, notice, ...failedChecks, ...recentEvidence];
    let checkpoint;
    await prepareContext({ ...contextOptions, messages: transcript, tools: largeSchema, outputLimit: 32_768,
      activeStep, remainingBudget, budgetOutputFloor: 4096, previousMainPrompt: previous,
      onCheckpoint(stats) { checkpoint = stats; } });
    assert.ok(checkpoint?.compacted && checkpoint.budget_limited);
    assert.equal(checkpoint.retained_request_boundary, prefix.length);
    assert.deepEqual(transcript.slice(0, prefix.length), prefix);
    assert.ok(transcript.includes(activeStep) && transcript.includes(notice));
    assert.deepEqual(transcript.slice(-2), recentEvidence, "the latest tool call and its full result stay together");
    for (const id of ["variant-one", "variant-two"]) {
      assert.ok(transcript.some(message => message.content?.includes(`Task evidence: ${id}; status=failed`)));
    }
    assert.ok(inputTokenBound({ messages: transcript, tools: largeSchema }) <= inputRoom);
  }
  console.log("PASS a budget checkpoint retains the dispatched prefix and full recent exchange with a smaller output allowance");
  {
    const prefix = [...savedPrefix.slice(0, -1), { ...savedPrefix.at(-1), content: "Recorded initial state. ".repeat(450) }];
    const measure = messages => inputTokenBound({ messages, tools: largeSchema });
    const previous = measureMainPrompt(prefix, measure(prefix), Math.ceil(measure(prefix) / 4));
    markPromptDispatched(prefix);
    const pending = standardRuntimeNotice("Identify the missing fact before repeating another inspection.");
    const budget = standardRuntimeNotice("Working allowance is limited.", true);
    const newest = [...recentEvidence, pending, budget];
    const inputRoom = measure([...prefix, activeStep, ...newest]) + 2048;
    const options = { ...contextOptions, tools: largeSchema, outputLimit: 32_768, reservedReview: true,
      activeStep, remainingBudget: inputRoom + 4096 + 1024, budgetOutputFloor: 4096, previousMainPrompt: previous };
    const transcript = [...prefix, activeStep, ...failedChecks, ...newest];
    await prepareContext({ ...options, messages: transcript });
    assert.deepEqual(transcript.slice(0, prefix.length), prefix, "the cached prefix remains reusable");
    assert.deepEqual(transcript.slice(-4), newest, "a new progress notice survives alongside a budget warning");
    assert.ok(measure(transcript) <= inputRoom);
    markPromptDispatched([pending]);
    const next = [...prefix, activeStep, ...failedChecks, ...newest];
    await prepareContext({ ...options, messages: next });
    assert.ok(!next.includes(pending), "a delivered progress notice is no longer required at checkpoints");
    assert.equal(next.at(-1), budget);
  }
  console.log("PASS a new progress notice survives a budget checkpoint until dispatched");
  {
    const runtime = new TaskRuntime({ request: "Verify the current result with an independent review.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 500_000, limits: { tokens: 5_000_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const system = { role: "system", content: "Stable instruction. ".repeat(1000) };
    const brief = { role: "user", content: "Keep the original task and check the newest result." };
    const step = standardRuntimeNotice("Verify the current change.");
    const saved = [system, brief, step, { role: "assistant", content: "Retained observation. ".repeat(2200) }];
    const measure = history => inputTokenBound({ messages: history, tools });
    const anchor = measureMainPrompt(saved, measure(saved), measure(saved) / 4);
    markPromptDispatched(saved);

    const evidence = runtime.recordTool("run_command", { command: "verify exact revision" }, "failed expected result\n[exit code: 1]", "failed");
    const call = { role: "assistant", content: "Check the updated result", reasoning_content: "Prior reasoning. ".repeat(10_000),
      tool_calls: [{ id: "latest", type: "function", function: { name: "run_command", arguments: JSON.stringify(evidence.arguments) } }] };
    const tool = task.modelToolMessage({ name: evidence.name, result: evidence.result, evidenceId: evidence.id, executionStatus: evidence.status },
      "latest", saved);
    const transcript = [...saved, call, tool];
    let checkpoint;
    await prepareContext({ ...contextOptions, messages: transcript, previousMainPrompt: anchor, activeStep: step,
      outputLimit: 32_768, reservedReview: runtime.budgetOutputFloor !== undefined, remainingBudget: 4_000_000,
      onCheckpoint(stats) { checkpoint = stats; } });
    assert.equal(checkpoint.retained_request_boundary, saved.length);
    assert.deepEqual(transcript.slice(0, saved.length), saved);
    assert.ok(!transcript.includes(call) && !transcript.includes(tool), "packing removes the whole exchange from outside the retained prefix");
    const contents = transcript.at(-1).content;
    const { executor_message, entries: [latest] } = JSON.parse(contents.slice(contents.indexOf("\n") + 1));
    assert.equal(executor_message, call.content);
    assert.equal(latest.id, evidence.id);
    assert.equal(latest.status, "failed");
    assert.equal(latest.output, tool.content);
    assert.equal(JSON.parse(task.readEvidence({ evidence_id: latest.id, field: "result" })).content, evidence.result);

    const closeoutPrefix = [{ ...system, content: "Stable instruction." }, brief, step,
      { role: "assistant", content: "Retained observation. ".repeat(750) }];
    const check = runtime.recordTool("run_task_check", { command: "node verify.mjs" },
      JSON.stringify({ check_id: "scoped-latest", passed: true, result: "Verified the current revision." }), "completed");
    const checkCall = { ...call, reasoning_content: "Prior reasoning. ".repeat(160), tool_calls: [{ id: "check", type: "function", function: {
      name: check.name, arguments: JSON.stringify(check.arguments),
    } }] };
    const checkResult = task.modelToolMessage({ name: check.name, result: check.result, evidenceId: check.id, executionStatus: check.status },
      "check", closeoutPrefix);
    const closeout = [...closeoutPrefix, checkCall, checkResult];
    const inputRoom = measure(closeoutPrefix) + 1024;
    const remainingBudget = inputRoom + 4096 + 1024;
    markPromptDispatched(closeoutPrefix);
    await prepareContext({ ...contextOptions, messages: closeout, activeStep: step, reservedReview: true,
      previousMainPrompt: measureMainPrompt(closeoutPrefix, measure(closeoutPrefix), measure(closeoutPrefix) / 4),
      budgetOutputFloor: 4096, outputLimit: 32_768, remainingBudget });
    assert.deepEqual(closeout.slice(0, closeoutPrefix.length), closeoutPrefix);
    assert.ok(measure(closeout) <= inputRoom, "the retained prefix and newest check fit the hard input budget together");
    assert.ok(closeout.at(-1).content.includes(check.id) && closeout.at(-1).content.includes("Verified the current revision."));
    assert.ok(!closeout.includes(checkCall) && !closeout.includes(checkResult));
    assert.deepEqual(JSON.parse(JSON.parse(task.readEvidence({ evidence_id: latest.id, field: "arguments" })).content), evidence.arguments);
    assert.equal(runtime.evidence[0], evidence);
  }
  console.log("PASS a long exchange becomes recorded evidence only at a checkpoint, with its full result and exact ledger reference");
  {
    const runtime = new TaskRuntime({ request: "Verify the change and preserve prior failures.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 500_000, limits: { tokens: 5_000_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const system = { role: "system", content: "Keep the original request and permissions." };
    const brief = { role: "user", content: runtime.originalRequest };
    const plan = { role: "assistant", content: "Plan · 1 step\n1. Verify the changed file" };
    const step = standardRuntimeNotice("Verify the changed file.");
    const exchange = (evidence, reasoning_content = "") => [{ role: "assistant", reasoning_content,
      tool_calls: [{ id: evidence.id, type: "function", function: { name: evidence.name, arguments: JSON.stringify(evidence.arguments) } }],
    }, task.modelToolMessage({ name: evidence.name, result: evidence.result, evidenceId: evidence.id, executionStatus: evidence.status },
      evidence.id, [])];
    const failed = runtime.recordTool("run_command", { command: "verify fixture" }, "fixture failed\n[exit code: 1]", "failed");
    const denied = runtime.recordTool("run_command", { command: "change protected fixture" }, "operation denied", "denied");
    const prefix = [system, brief, plan, step, ...exchange(failed, "Earlier reasoning. ".repeat(2400)), ...exchange(denied)];
    const prefixBytes = inputTokenBound({ messages: prefix, tools });
    const previousMainPrompt = measureMainPrompt(prefix, prefixBytes, Math.ceil(prefixBytes / 4));
    markPromptDispatched(prefix);
    for (const rows of [450, 1800]) {
      const latest = runtime.recordTool("read_file", { path: "fixture.txt", match: "current evidence" },
        "current evidence line\n".repeat(rows), "completed");
      const current = exchange(latest);
      const progressNotice = standardRuntimeNotice("Verify the current result using the evidence already recorded.");
      const budgetNotice = standardRuntimeNotice("The working budget is nearly spent.", true);
      const messages = [...prefix, ...current, progressNotice, budgetNotice];
      const remainingBudget = 40_000;
      await prepareContext({ ...contextOptions, messages, activeStep: step, activePlan: plan, previousMainPrompt,
        reservedReview: true, remainingBudget, outputLimit: 32_768, budgetOutputFloor: 4096,
        evidenceBrief: (maxEntries, shown) => task.evidenceBrief(maxEntries, shown) });
      assert.deepEqual(messages.slice(0, 3), [system, brief, plan]);
      assert.ok(messages.includes(step));
      assert.ok(messages.includes(progressNotice) && messages.indexOf(progressNotice) < messages.indexOf(budgetNotice),
        "tight-budget fallback preserves the unsent progress notice ahead of the budget warning when it fits");
      assert.ok(inputTokenBound({ messages, tools }) <= remainingBudget - 4096 - 1024);
      const checkpoint = messages.find(message => message.content?.startsWith("Budget checkpoint."));
      assert.ok(checkpoint?.content.includes(`Task evidence: ${failed.id}; status=failed`));
      assert.ok(checkpoint.content.includes(`Task evidence: ${denied.id}; status=denied`));
      if (rows === 450) {
        assert.deepEqual(messages.slice(messages.indexOf(current[0]), messages.indexOf(current[0]) + 2), current);
        assert.doesNotMatch(checkpoint.content, new RegExp(`"id":"${latest.id}"`),
          "the complete latest exchange already carries the ledger entry");
      } else {
        assert.ok(!messages.includes(current[0]) && !messages.includes(current[1]));
        assert.match(checkpoint.content, /Latest tool results/);
        assert.ok(checkpoint.content.includes(`Task evidence: ${latest.id}; status=completed`));
      }
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: latest.id, field: "result" })).content, latest.result.slice(0, 12_000));
    }
    const oversizedPlan = { ...plan, content: plan.content + "\n" + "Future plan details. ".repeat(3000) };
    const largeResult = runtime.recordTool("read_file", { path: "fixture.txt", match: "current evidence" },
      "current evidence line\n".repeat(1800), "completed");
    const supersededBudget = standardRuntimeNotice("A quarter of the working budget remains.", true);
    const closeoutBudget = standardRuntimeNotice("Use the remaining budget for completion and delivery.", true);
    const nearStop = [system, brief, oversizedPlan, step, supersededBudget,
      ...exchange(failed), ...exchange(denied), ...exchange(largeResult), closeoutBudget];
    const workBudget = new TaskRuntime({ request: runtime.originalRequest, cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 100_000, limits: { tokens: 140_000 } });
    runtimes.push(workBudget);
    await prepareContext({ ...contextOptions, messages: nearStop, activeStep: step, activePlan: oversizedPlan,
      reservedReview: true, remainingBudget: workBudget.remainingRequestTokens(), outputLimit: 32_768, budgetOutputFloor: 4096 });
    assert.deepEqual(nearStop.slice(0, 2), [system, brief]);
    assert.ok(nearStop.includes(step) && !nearStop.includes(oversizedPlan));
    assert.ok(nearStop.includes(closeoutBudget) && !nearStop.includes(supersededBudget));
    const marker = nearStop.find(message => message.content?.startsWith("Budget checkpoint."));
    for (const entry of [failed, denied, largeResult]) assert.match(marker.content, new RegExp(entry.id));
    const bounded = workBudget.request(inputTokenBound({ messages: nearStop, tools }), 32_768);
    assert.ok(bounded.outputTokens >= 4096);
    bounded.settle(0);
  }
  console.log("PASS the tight budget fallback preserves the task, latest evidence and earlier failure and denial references");
  {
    const runtime = new TaskRuntime({ request: "Verify and commit the completed patch.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 20_000, limits: { tokens: 100_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const priorTest = runtime.recordTool("run_command", { command: "npx jest" }, "Test Suites: 4 passed", "completed");
    const priorBuild = runtime.recordTool("run_command", { command: "cd . && npx tsc -p tsconfig.build.json --noEmit --pretty false" },
      "(no output)", "completed");
    runtime.recordTool("run_command", { command: "npm run build" }, "An earlier build passed", "completed");
    runtime.recordTool("run_command", { command: "npm run build" }, "[exit code: 2]", "failed");
    runtime.recordTool("run_command", { command: "npx tsc --noEmit -p ../outside.tsconfig.json" }, "Another project", "completed");
    runtime.recordTool("run_command", { command: "npx jest src/one.test.ts" }, "Focused test passed", "completed");
    runtime.recordTool("run_command", { command: "npx jest | tail -30" }, "Misleading exit code", "completed");
    runtime.request(1, 1).settle(59_000);
    assert.equal(task.workingBudgetNotice(), undefined);
    runtime.request(1, 1).settle(2000);
    assert.match(task.workingBudgetNotice(), /19000 tokens remain for working requests/);
    assert.equal(task.workingBudgetNotice(), undefined);
    runtime.request(1, 1).settle(10_000);
    const closeout = task.workingBudgetNotice();
    assert.match(closeout, /9000 working tokens remain before the independent-review reserve/);
    assert.match(closeout, /commit the tested changes.*finish_standard_task/);
    assert.match(closeout, /Check results apply to the inputs tested at that time/);
    assert.deepEqual(JSON.parse(closeout.split("\n").at(-1)), {
      build_or_typecheck: { command: "npx tsc -p tsconfig.build.json --noEmit --pretty false", evidence_id: priorBuild.id },
      test: { command: "npx jest", evidence_id: priorTest.id },
    });
    assert.equal(task.workingBudgetNotice(), undefined);
    assert.equal(runtime.remainingRequestTokens(true) - runtime.remainingRequestTokens(), 20_000);
  }
  {
    const runtime = new TaskRuntime({ request: "Implement the requested fix, verify the patch, and commit it.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 20_000, limits: { tokens: 100_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const file = path.join(root, "closeout-source.ts");
    const write = (content) => {
      fs.writeFileSync(file, content);
      runtime.recordTool("write_file", { path: file, content }, "Updated the test fixture", "completed");
    };
    const receipt = (command, passed) => runtime.recordTool("run_command", { command }, passed ? "passed" : "[exit code: 1]",
      passed ? "completed" : "failed");
    write("export const value = 1;\n");
    receipt("npm run build", true);
    write("export const value = 2;\n");
    receipt("npm test", true);
    runtime.request(1, 1).settle(40_000);
    assert.match(task.workingBudgetNotice(), /Move from implementation to verification/);
    assert.equal(task.workingBudgetNotice(), undefined);
    runtime.request(1, 1).settle(31_000);
    assert.match(task.workingBudgetNotice(), /Previously successful project-root checks/,
      "a build on a different file version does not establish the check pair");
    receipt("npx jest", false);
    const build = receipt("npm run build", true);
    assert.equal(task.workingBudgetNotice(), undefined, "a newer failing project test blocks the checked handoff");
    const test = receipt("npx jest", true);
    const checked = task.workingBudgetNotice();
    assert.match(checked, /successful checks match the observed versions.*finish_standard_task/);
    assert.deepEqual(JSON.parse(checked.split("\n").at(-1)), {
      test: { command: "npx jest", evidence_id: test.id },
      build_or_typecheck: { command: "npm run build", evidence_id: build.id },
    });
    assert.equal(task.workingBudgetNotice(), undefined, "matching checks issue a single handoff");
    assert.equal(task.state.status, "working");
    assert.equal(task.state.reviewRequests, 0, "readiness does not start or bypass independent verification");
    write("export const value = 3;\n");
    const outcomes = () => JSON.parse(task.workspaceProgressNotice().split("\n").at(-1)).latest_project_commands;
    assert.ok(outcomes().every(entry => entry.changed_or_unobserved.includes(file)));
    receipt("npm test", false);
    const fixedTest = receipt("npm test", true);
    assert.equal(task.workingBudgetNotice(), undefined, "a passing test alone does not refresh the build");
    const rebuilt = receipt("npm run build", true);
    const refreshed = JSON.parse(task.workingBudgetNotice().split("\n").at(-1));
    assert.equal(refreshed.test.evidence_id, fixedTest.id);
    assert.equal(refreshed.build_or_typecheck.evidence_id, rebuilt.id);
    const results = outcomes();
    assert.deepEqual(results.map(entry => entry.evidence_id).sort(), [fixedTest.id, rebuilt.id].sort());
    assert.ok(results.every(entry => entry.status === "completed" && !entry.changed_or_unobserved));
    assert.equal(task.workingBudgetNotice(), undefined);
  }
  {
    const runtime = new TaskRuntime({ request: "Implement, test and commit the project changes.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 20_000, limits: { tokens: 100_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const files = Array.from({ length: 5 }, (_, index) => path.join(root, `early-closeout-${index}.ts`));
    for (const file of files) {
      const content = "export const answer = 42;";
      fs.writeFileSync(file, content);
      runtime.recordTool("write_file", { path: file, content }, "created", "completed");
    }
    const command = "npm run build && npm test -- --runInBand";
    const record = (cmd, extra = {}) => runtime.recordTool("run_command", { command: cmd, ...extra }, "passed", "completed");
    record(command, { background: true });
    record(command, { cwd: "another-project" });
    record(command + " | tail -1");
    record(command + " --testNamePattern one");
    record(command + " && echo done");
    assert.equal(task.workingBudgetNotice(), undefined);
    record(command);
    fs.appendFileSync(files[0], "\n// newer revision");
    assert.equal(task.workingBudgetNotice(), undefined, "the oldest edit still matters after the progress display has rotated");
    record(command);
    runtime.recordTool("run_command", { command }, "[exit code: 1]", "failed");
    assert.equal(task.workingBudgetNotice(), undefined, "a failed chain cannot certify any of its steps");
    const checked = record("cd . && " + command);
    const notice = task.workingBudgetNotice();
    assert.match(notice, /80000 working tokens remain.*finish_standard_task/);
    assert.deepEqual(JSON.parse(notice.split("\n").at(-1)), {
      build_or_typecheck: { command: "npm run build", evidence_id: checked.id },
      test: { command: "npm test -- --runInBand", evidence_id: checked.id },
    });
    assert.equal(task.workingBudgetNotice(), undefined);
    assert.equal(task.state.status, "working");
    assert.equal(task.state.reviewRequests, 0);
    runtime.request(1, 1).settle(61_000);
    assert.match(task.workingBudgetNotice(), /19000 tokens remain for working requests/);
  }
  {
    const runtime = new TaskRuntime({ request: "Verify and commit the completed patch.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 100_000, limits: { tokens: 500_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    task.previousMainPrompt = measureMainPrompt([], 11_000, 4000);
    runtime.request(1, 1).settle(351_000);
    const closeout = standardRuntimeNotice(task.workingBudgetNotice(), true);
    assert.match(closeout.content, /49000 working tokens remain.*at this checkpoint/);
    markPromptDispatched([closeout]);
    runtime.request(1, 1).settle(20_000);
    assert.equal(task.workingBudgetNotice(), undefined);
    task.previousMainPrompt = measureMainPrompt([], 300, 100);
    runtime.request(1, 1).settle(7000);
    const final = task.workingBudgetNotice();
    assert.match(final, /Final working allowance at this checkpoint: 22000 tokens before independent review/);
    assert.match(final, /required delivery action and call finish_standard_task/);
    assert.match(closeout.content, /49000 working tokens remain/, "a fresh notice leaves a dispatched prefix intact");
    assert.equal(task.workingBudgetNotice(), undefined);
    assert.equal(runtime.remainingRequestTokens(true) - runtime.remainingRequestTokens(), 100_000);
  }
  {
    const runtime = new TaskRuntime({ request: "Implement and verify the changes without committing.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 20_000, limits: { tokens: 100_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const step = standardRuntimeNotice("Verify the changed behavior.");
    const record = (command, result = "observed") => runtime.recordTool("run_command", { command }, result, "completed");
    const branch = record("cd . && git status --short && git branch --show-current && git checkout main && " +
      "git checkout -b feature/demo && git branch --show-current && git log --oneline -1",
      "main\nSwitched to a new branch 'feature/demo'\nfeature/demo\nabc123 Initial");
    record("git checkout -b wrong && git add .", "Switched to a new branch 'wrong'");
    record("git status --short && git switch -c missing", "no branch receipt");
    for (let index = 0; index < 6; index++) {
      const file = path.join(root, "handoff-" + index + ".ts");
      fs.writeFileSync(file, "export {}");
      runtime.recordTool("write_file", { path: file, content: "export {}" }, "new source", "completed");
    }
    const built = record("npm run build");
    const suite = record("npm test");
    const progress = JSON.parse(task.workspaceProgressNotice().split("\n").at(-1));
    assert.deepEqual(progress.last_confirmed_branch_creation, { branch: "feature/demo", evidence_id: branch.id });
    assert.deepEqual(progress.earlier_project_write_paths, ["handoff-0.ts", "handoff-1.ts"]);
    assert.equal(progress.recent_completed_writes.length, 4);
    task.executionProgressNotice(step);
    assert.match(task.workingBudgetNotice(), /successful checks match/);
    const inspect = command => { record(command); return task.executionProgressNotice(step); };
    for (const command of ["git diff --stat", "git status --short", "git diff src/a.ts", "git diff && git add a.ts",
      "git diff --stat", "cd . && git diff src/a.ts | head -80", "git diff --cached --name-only"]) {
      assert.equal(inspect(command), undefined, "a mixed command resets the inspection sequence");
    }
    const reminder = inspect("git status --short && git log --oneline -1");
    assert.match(reminder, /Commit only if explicitly requested and still pending/);
    assert.ok(reminder.includes(built.id) && reminder.includes(suite.id));
    assert.equal(task.executionProgressNotice(step), undefined);
    assert.equal(task.state.completionAttempts, 0);
    assert.equal(task.state.reviewRequests, 0);
    assert.equal(task.state.status, "working");
    assert.ok(!runtime.evidence.some(e => /git commit/.test(e.arguments.command)));
    console.log("PASS chained branch creation, complete path inventory and advisory-only checked Git inspections");
  }
  const fullOutput = `first diagnostic\n${"x".repeat(8000)}\nlast diagnostic`;
  const excerpt = commandEvidenceExcerpt(fullOutput, "command-evidence");
  assert.match(excerpt, /^first diagnostic[\s\S]*command-evidence[\s\S]*last diagnostic$/);
  assert.ok(Buffer.byteLength(excerpt) < 1300);
  const omittedCommandRange = /offset=(\d+), length=(\d+)/.exec(excerpt);
  const [, commandOffset, commandLength] = omittedCommandRange.map(Number);
  assert.equal(excerpt.split("\n[Output excerpt.")[0], fullOutput.slice(0, commandOffset));
  assert.equal(excerpt.split("for omitted text.]\n")[1], fullOutput.slice(commandOffset + commandLength));
  assert.equal(commandEvidenceExcerpt("small output", "other"), "small output");
  const failedOutput = `first diagnostic\n${"源💡".repeat(2000)}\nfailed assertion\n[exit code: 1]`;
  const failedExcerpt = commandEvidenceExcerpt(failedOutput, "failed-command", true);
  assert.match(failedExcerpt, /^first diagnostic[\s\S]*failed-command[\s\S]*failed assertion\n\[exit code: 1\]$/);
  assert.ok(Buffer.byteLength(failedExcerpt) < 3300);
  assert.doesNotMatch(failedExcerpt, /\ufffd/);
  const [, failedOffset, failedLength] = /offset=(\d+), length=(\d+)/.exec(failedExcerpt).map(Number);
  assert.equal(failedExcerpt.split("\n[Output excerpt.")[0], failedOutput.slice(0, failedOffset));
  assert.equal(failedExcerpt.split("for omitted text.]\n")[1], failedOutput.slice(failedOffset + failedLength));
  const serialized = "serialized " + fullOutput;
  const serializedExcerpt = commandEvidenceExcerpt(fullOutput, "command-evidence", false, false, serialized);
  assert.match(serializedExcerpt, /offset=0 for omitted text/, "a projected head starts at the beginning of the raw record");
  const rewrittenTail = commandEvidenceExcerpt(fullOutput, "command-evidence", false, false, fullOutput + " serialized");
  assert.match(rewrittenTail, new RegExp(`offset=${commandOffset} for omitted text`), "a literal head can be skipped safely");
  const rewrittenBoth = commandEvidenceExcerpt(fullOutput, "command-evidence", false, false, `prefix ${fullOutput} suffix`);
  assert.match(rewrittenBoth, /offset=0 for omitted text/);
  console.log("PASS Standard context keeps the growing cache prefix below the hard limit, then checkpoints at capacity with the latest fitting boundary");

  const readRuntime = new TaskRuntime({ request: "Inspect and verify the source fixture.", cwd: root });
  runtimes.push(readRuntime);
  const readTask = new StandardTask(readRuntime);
  const readPath = path.join(root, "source.txt");
  const sourceLines = Array.from({ length: 120 }, (_, i) => `row-${i + 1} ${"源".repeat(45)}`);
  fs.writeFileSync(readPath, sourceLines.join("\n"));
  await readRuntime.run(async () => {
    const read = async (start, end, history) => {
      const args = start === undefined ? { path: readPath } : { path: readPath, start_line: start, end_line: end };
      const result = await readRuntime.tool("read_file", args, () => executeTool("read_file", args, root));
      const evidence = readRuntime.evidence.at(-1);
      assert.equal(evidence.result, result);
      const message = readTask.modelToolMessage({ name: evidence.name, result, evidenceId: evidence.id,
        executionStatus: evidence.status }, `read-${readRuntime.evidence.length}`, history);
      return { message, evidence };
    };
    const original = await read(undefined, undefined, []);
    assert.ok(Buffer.byteLength(original.message.content) <= 8192 + 70);
    assert.match(original.message.content, /sha256=[a-f0-9]{64}/);
    assert.match(original.message.content, /sha256=[a-f0-9]{64}; recorded lines 1-120/);
    assert.match(original.message.content, /1: row-1 /);
    assert.match(original.message.content, /Preview omits lines \d+-120.*read_task_evidence/);
    assert.match(original.message.content, /field=result/);
    assert.doesNotMatch(original.message.content, /120: row-120/);
    const readDefinition = getToolDefinitions({ preciseEditing: true }).find(tool => tool.function.name === "read_file");
    assert.deepEqual(readDefinition.function.parameters.properties.match.anyOf.map(option => option.type), ["string", "array"]);
    assert.equal(readDefinition.function.parameters.properties.outline.type, "boolean");
    assert.equal(readDefinition.function.parameters.properties.symbols.maxItems, 8);
    assert.equal(getToolDefinitions().find(tool => tool.function.name === "read_file")
      .function.parameters.properties.symbols, undefined);
    const locate = async args => JSON.parse(await executeTool("read_file", { path: readPath, ...args }, root));
    const firstMatches = await locate({ match: "源", start_line: 90 });
    assert.deepEqual(firstMatches.matches.map(match => match.line), Array.from({ length: 12 }, (_, index) => index + 90));
    assert.equal(firstMatches.next_start_line, 102);
    assert.equal(firstMatches.sha256, original.message.content.match(/sha256=([a-f0-9]{64})/)[1]);
    const lastMatches = await locate({ match: "源", start_line: firstMatches.next_start_line, end_line: 106 });
    assert.deepEqual(lastMatches.matches.map(match => match.line), [102, 103, 104, 105, 106]);
    assert.equal(lastMatches.next_start_line, null);
    assert.deepEqual((await locate({ match: "row-120" })).matches.map(match => match.line), [120]);
    assert.deepEqual((await locate({ match: "ROW-120" })).matches, []);
    assert.match(await executeTool("read_file", { path: readPath, match: "" }, root), /single-line literal/);
    const editPath = path.join(root, "lookup-edit.txt");
    fs.writeFileSync(editPath, "const result = 1;\r\n");
    const lookup = JSON.parse(await executeTool("read_file", { path: editPath, match: "const result = 1;" }, root));
    const editArgs = { path: editPath, expected_sha256: lookup.sha256, old_text: "const result = 1;", new_text: "const result = 2;" };
    assert.equal(JSON.parse(await executeTool("edit_file", editArgs, root)).changed, true);
    assert.equal(fs.readFileSync(editPath, "utf8"), "const result = 2;\r\n");
    assert.match(await executeTool("edit_file", editArgs, root), /File version changed/);

    const outlinePath = path.join(root, "fixture-outline.ts");
    const outlineText = ["export function factory() {", "  function resolve() {", "    return 'fixture value';",
      "  }", "  return resolve;", "}", ""].join("\r\n");
    fs.writeFileSync(outlinePath, outlineText);
    const outlineArgs = { path: outlinePath, outline: true };
    const outlineResult = await readRuntime.tool("read_file", outlineArgs, () => executeTool("read_file", outlineArgs, root));
    const outlineEvidence = readRuntime.evidence.at(-1);
    const outline = JSON.parse(outlineResult);
    assert.deepEqual(outline.symbols, [["factory", 1, 6], ["factory.resolve", 2, 4]]);
    assert.equal(outline.sha256, createHash("sha256").update(outlineText).digest("hex"));
    assert.doesNotMatch(outlineResult, /fixture value/);
    assert.equal(readTask.freshness(outlineEvidence, new Map()).current, false, "a symbol map is not source proof");
    const proposal = { shared_input_paths: [outlinePath] };
    const workspace = JSON.parse(await readTask.controlTool("create_check_workspace", proposal,
      async () => { throw new Error("No command execution expected"); }));
    assert.deepEqual(workspace.shared_input_paths, [fs.realpathSync(outlinePath)]);
    const filtered = JSON.parse(await executeTool("read_file", { ...outlineArgs, match: "resolve" }, root));
    assert.deepEqual(filtered.symbols, [["factory.resolve", 2, 4]]);
    const [, start_line, end_line] = filtered.symbols[0];
    const exactSymbol = await executeTool("read_file", { path: outlinePath, start_line, end_line }, root);
    assert.match(exactSymbol, /2: +function resolve\(\)/);
    assert.match(exactSymbol, /3: +return 'fixture value'/);
    assert.match(await executeTool("read_file", { path: readPath, outline: true }, root), /supports JavaScript and TypeScript/);
    await executeTool("write_file", { path: outlinePath, content: Array.from({ length: 50 }, (_, i) => `function method${i}() {}`).join("\n") }, root);
    const boundedOutline = JSON.parse(await executeTool("read_file", outlineArgs, root));
    assert.equal(boundedOutline.truncated, true);
    assert.equal(boundedOutline.symbols.length, 48);
    assert.deepEqual(JSON.parse(await executeTool("read_file", { ...outlineArgs, start_line: 49, end_line: 50 }, root)).symbols,
      [["method48", 49, 49], ["method49", 50, 50]]);
    const named = (symbols, extra = {}) => executeTool("read_file", { path: outlinePath, symbols, ...extra }, root);
    assert.match(await named(["method49"]), /ranges 50-50 of 50\]\n50: function method49/, "resolve past the outline limit");
    const scopedSource = [
      "class Left {", "  /** Keep 注释 */", "  resolve() {", "    return 'right value';", "  }", "}",
      "class Right {", "  resolve() { return 'different'; }", "}", "function outer() {",
      "  function inside() { return 1; }", "  return inside();", "}", "/** Function docs */",
      "export const answer = () => 42;", "const untouched = 1;", "",
    ].join("\r\n");
    fs.writeFileSync(outlinePath, scopedSource);
    assert.match(await named(["resolve"]), /Ambiguous declaration.*Left\.resolve.*Right\.resolve/);
    assert.match(await named(["Left.resolve", "missing"]), /No declaration/);
    for (const combination of [{ outline: true }, { match: "inside" }, { start_line: 3 }, { full_output: true }, { ranges: [[1, 3]] }]) {
      assert.match(await named(["inside"], combination), /Use symbols on its own/);
    }
    for (const bad of [null, [], [" "], [2], ["x\ny"], ["a".repeat(257)], Array(9).fill("answer")]) {
      assert.match(await named(bad), /symbols needs/);
    }
    const target = { path: outlinePath, symbols: ["inside", "Left.resolve", "answer", "inside"] };
    const selected = await readRuntime.tool("read_file", target, () => executeTool("read_file", target, root));
    const receipt = readRuntime.evidence.at(-1);
    assert.match(selected, /ranges 2-5,11-11,14-15 of 17\]/);
    assert.match(selected, /2:   \/\*\* Keep 注释 \*\//);
    assert.match(selected, /14: \/\*\* Function docs \*\//);
    assert.doesNotMatch(selected, /different|untouched|return inside/);
    const version = createHash("sha256").update(scopedSource).digest("hex");
    assert.ok(selected.includes(version));
    assert.equal(readTask.freshness(receipt, new Map()).current, true);
    assert.match(JSON.parse(readTask.readEvidence({ evidence_id: receipt.id, start_line: 3, end_line: 5 })).content,
      /^3:   resolve\(\)/);
    assert.match(readTask.readEvidence({ evidence_id: receipt.id, start_line: 3, end_line: 11 }), /outside the recorded result/);
    const edited = await executeTool("edit_file", { path: outlinePath, expected_sha256: version,
      old_text: "    return 'right value';", new_text: "    return 'updated';" }, root);
    assert.equal(JSON.parse(edited).changed, true);
    assert.equal(readTask.freshness(receipt, new Map()).current, false);
    assert.match(await named(["Left.resolve"]), /return 'updated'/);
    assert.equal(fs.readFileSync(outlinePath, "utf8"), scopedSource.replace("right value", "updated"));
    const longBody = Array.from({ length: 282 }, (_, i) => "  // line " + i).join("\n");
    fs.writeFileSync(outlinePath, "function large() {\n" + longBody + "\n}\nfunction finalItem() {}\n");
    const firstPart = await named(["large", "finalItem"]);
    assert.match(firstPart, /ranges 1-256 of 286; next_ranges=257-285/);
    const secondPart = await executeTool("read_file", { path: outlinePath, ranges: [[257, 285]] }, root);
    assert.match(secondPart, /285: function finalItem/);
    fs.writeFileSync(outlinePath, "function wide() {\n" + ("  // " + "源".repeat(60) + "\n").repeat(150) + "}");
    const widePage = await named(["wide"]);
    assert.ok(Buffer.byteLength(widePage) <= 16 * 1024);
    assert.match(widePage, /next_ranges=\d+-152/);
    assert.doesNotMatch(widePage, /\ufffd/);
    fs.writeFileSync(outlinePath, "const separator = 'a\u2028b';\nfunction secondLine() {}\n");
    assert.match(await named(["secondLine"]), /ranges 2-2 of 3\]\n2: function secondLine/);
    fs.writeFileSync(outlinePath, "function api(x: string): string;\nfunction api(x: number): number;\nfunction api(x: any) { return x; }\n");
    assert.match(await named(["api"]), /ranges 1-3 of 4\]/);
    console.log("PASS read_file symbols resolves scoped JS/TS declarations, preserves JSDoc, pagination and exact versioned edits");

    let recorded = "";
    let offset = 0;
    do {
      const page = JSON.parse(readTask.readEvidence({ evidence_id: original.evidence.id, offset }));
      recorded += page.content;
      offset = page.next_offset;
    } while (offset !== null);
    assert.equal(JSON.parse(recorded).result, sourceLines.join("\n"), "the full original text remains retrievable");
    const raw = original.evidence.result;
    const middle = JSON.parse(readTask.readEvidence({ evidence_id: original.evidence.id, field: "result", offset: 2000, length: 600 }));
    assert.equal(middle.content, raw.slice(2000, 2600));
    assert.equal(middle.next_offset, 2600);
    const end = JSON.parse(readTask.readEvidence({ evidence_id: original.evidence.id, field: "result", offset: raw.length - 100, length: 600 }));
    assert.equal(end.content, raw.slice(-100));
    assert.equal(end.next_offset, null);
    const originalArgs = JSON.parse(readTask.readEvidence({ evidence_id: original.evidence.id, field: "arguments" }));
    assert.deepEqual(JSON.parse(originalArgs.content), original.evidence.arguments);
    assert.match(readTask.readEvidence({ evidence_id: original.evidence.id, length: 0 }), /invalid evidence length/);

    const evidenceRead = async (args, history = []) => {
      const result = await readRuntime.tool("read_task_evidence", args, () => Promise.resolve(readTask.readEvidence(args)));
      const proof = readRuntime.evidence.at(-1);
      const callId = `evidence-${proof.id}`;
      const message = readTask.modelToolMessage({ name: proof.name, result, evidenceId: proof.id,
        executionStatus: proof.status }, callId, history);
      return { result, message, proof, call: { role: "assistant", tool_calls: [{ id: callId, type: "function",
        function: { name: proof.name, arguments: JSON.stringify(args) } }] } };
    };
    const commandOutput = `head\n${"a".repeat(2500)}\nMIDDLE-DETAIL\n${"b".repeat(2500)}\ntail`;
    const commandRecord = readRuntime.recordTool("run_command", { command: "read the test fixture" }, commandOutput, "completed");
    const commandLines = await evidenceRead({ evidence_id: commandRecord.id, start_line: 3 });
    assert.deepEqual(JSON.parse(commandLines.result), { id: commandRecord.id, field: "result", start_line: 3, end_line: 3,
      offset: commandOutput.indexOf("MIDDLE-DETAIL"), content: "MIDDLE-DETAIL" });
    assert.match(commandLines.message.content, /lines 3-3 offset=\d+\nMIDDLE-DETAIL\n\[Task evidence:/);
    const rangedSource = await read(21, 29, []);
    const sourceLinePage = JSON.parse(readTask.readEvidence({ evidence_id: rangedSource.evidence.id,
      field: "result", start_line: 24, end_line: 25 }));
    assert.equal(sourceLinePage.offset, rangedSource.evidence.result.indexOf("24: row-24 "));
    assert.match(sourceLinePage.content, /^24: row-24 .*\n25: row-25 .*$/);
    assert.equal(sourceLinePage.content, rangedSource.evidence.result.slice(sourceLinePage.offset, sourceLinePage.offset + sourceLinePage.content.length));
    assert.equal(sourceLinePage.source.path, readPath);
    assert.equal(sourceLinePage.source.sha256, rangedSource.evidence.result.match(/sha256=([a-f0-9]{64})/)[1]);
    {
      assert.equal(readDefinition.function.parameters.properties.full_output.type, "boolean");
      const basicRead = getToolDefinitions().find(tool => tool.function.name === "read_file");
      assert.equal(basicRead.function.parameters.properties.full_output, undefined);
      const file = path.join(root, "exact-source.txt");
      const lines = sourceLines.map(line => line + "💡");
      const text = lines.join("\r\n");
      fs.writeFileSync(file, text);
      const request = { path: file, full_output: true, start_line: 4, end_line: 118 };
      const result = await readRuntime.tool("read_file", request, () => executeTool("read_file", request, root));
      const evidence = readRuntime.evidence.at(-1);
      const display = (entry, history = [], count = 1) => readTask.modelToolMessage({ name: entry.name,
        result: entry.result, evidenceId: entry.id, executionStatus: entry.status }, entry.id, history, count);
      const page = display(evidence);
      assert.ok(Buffer.byteLength(result) <= 16 * 1024);
      const [, hash, last, next] = /sha256=([a-f0-9]{64}); lines 4-(\d+) of 120; next_start_line=(\d+); end_line=118\]/.exec(result);
      assert.equal(hash, createHash("sha256").update(text).digest("hex"));
      assert.equal(Number(next), Number(last) + 1);
      assert.ok(page.content.includes(lines.slice(3, Number(last)).join("\n")));
      assert.doesNotMatch(page.content, /Preview omits|\ufffd/);
      const recorded = JSON.parse(readTask.readEvidence({ evidence_id: evidence.id, start_line: Number(last) }));
      assert.equal(recorded.source.sha256, hash);
      assert.equal(result.slice(recorded.offset), `${last}: ${lines[Number(last) - 1]}`);
      const tail = await executeTool("read_file", { ...request, start_line: Number(next) }, root);
      assert.doesNotMatch(tail, /next_start_line/);
      assert.deepEqual([...result.split("\n").slice(1), ...tail.split("\n").slice(1)],
        lines.slice(3, 118).map((line, i) => `${i + 4}: ${line}`));
      const batch = display(evidence, [], 4);
      assert.ok(Buffer.byteLength(batch.content) <= 8 * 1024 + 70);
      const [, batchLast, batchNext] = /lines 4-(\d+) of 120; next_start_line=(\d+); end_line=118\]/.exec(batch.content);
      assert.equal(Number(batchNext), Number(batchLast) + 1);
      assert.ok(Number(batchLast) < Number(last) && batch.content.includes(lines[Number(batchLast) - 1]));
      assert.equal(evidence.result, result, "sharing the batch allowance does not change the ledger");
      markPromptDispatched([page]);
      const call = { role: "assistant", tool_calls: [{ id: evidence.id, type: "function",
        function: { name: "read_file", arguments: JSON.stringify(request) } }] };
      const saved = [{ role: "system", content: "Edit the supplied source" }, { role: "user", content: "Apply the change" }, call, page];
      const size = inputTokenBound({ messages: saved, tools });
      const previousMainPrompt = measureMainPrompt(saved, size, size / 3);
      const work = [...saved, { role: "assistant", content: "working context ".repeat(9000) },
        standardRuntimeNotice("Continue the current edit.")];
      const retained = work.slice();
      const packing = { ...contextOptions, previousMainPrompt, reservedReview: true };
      await prepareContext({ ...packing, messages: retained, remainingBudget: 4_000_000 });
      assert.deepEqual(retained, work, "keep already dispatched source together during a well-funded edit");
      const closing = work.slice();
      await prepareContext({ ...packing, messages: closing, remainingBudget: 500_000 });
      assert.ok(!closing.includes(work.at(-2)), "the extra retention ends when it would crowd out closing work");
      const repeated = readRuntime.recordTool("read_file", request, result, "completed");
      assert.ok(display(repeated, [page]).content.includes(`were shown in task evidence ${evidence.id}`));
      fs.writeFileSync(file, "源".repeat(6000));
      const stale = readRuntime.recordTool("read_file", request, result, "completed");
      assert.ok(display(stale, [page]).content.startsWith(result), "an unconfirmed read cannot borrow earlier evidence");
      assert.match(await executeTool("read_file", { path: file, full_output: true, start_line: 1 }, root), /exceeds the exact read page size/);
      assert.match(await executeTool("read_file", { path: file, full_output: true }, root), /start_line or end_line/);
      assert.match(await executeTool("read_file", { ...request, match: "row" }, root), /no ranges, match/);
    }
    const groupedArgs = { path: readPath, ranges: [[90, 102], [20, 25], [24, 28]] };
    const groupedResult = await readRuntime.tool("read_file", groupedArgs, () => executeTool("read_file", groupedArgs, root));
    const groupedEvidence = readRuntime.evidence.at(-1);
    assert.match(groupedResult, /^\[File .+; sha256=[a-f0-9]{64}; ranges 20-28,90-102 of 120\]/);
    const groupedMessage = readTask.modelToolMessage({ name: groupedEvidence.name, result: groupedResult,
      evidenceId: groupedEvidence.id, executionStatus: groupedEvidence.status }, groupedEvidence.id, []);
    assert.ok(groupedMessage.content.startsWith(groupedResult));
    assert.equal(readTask.freshness(groupedEvidence, new Map()).current, true);
    const laterRange = JSON.parse(readTask.readEvidence({ evidence_id: groupedEvidence.id, field: "result", start_line: 91, end_line: 93 }));
    assert.equal(laterRange.content, sourceLines.slice(90, 93).map((line, index) => `${91 + index}: ${line}`).join("\n"));
    assert.equal(groupedResult.slice(laterRange.offset, laterRange.offset + laterRange.content.length), laterRange.content);
    assert.equal(laterRange.source.path, readPath);
    assert.match(readTask.readEvidence({ evidence_id: groupedEvidence.id, start_line: 27, end_line: 91 }), /outside the recorded result/);
    const repeatGroupedRange = await read(90, 102, [groupedMessage]);
    assert.ok(repeatGroupedRange.message.content.includes(`match task evidence ${groupedEvidence.id}`));
    assert.match(await executeTool("read_file", { ...groupedArgs, start_line: 1 }, root), /Use ranges on its own/);
    assert.match(await executeTool("read_file", { ...groupedArgs, ranges: [[130, 140]] }, root), /beyond the end/);
    const byteBounded = await executeTool("read_file", { ...groupedArgs, ranges: [[1, 120]] }, root);
    assert.ok(Buffer.byteLength(byteBounded) <= 8 * 1024);
    const byteBounds = /ranges 1-(\d+) of 120; next_ranges=(\d+)-120\]/.exec(byteBounded);
    assert.ok(byteBounds);
    assert.equal(Number(byteBounds[2]), Number(byteBounds[1]) + 1, "the next page starts after the final complete line");
    assert.equal(byteBounded.split("\n").length, Number(byteBounds[1]) + 1);

    const widePath = path.join(root, "paged-ranges.txt");
    const wideLines = Array.from({ length: 240 }, (_, index) => `source ${index + 1} 源`);
    fs.writeFileSync(widePath, wideLines.join("\n"));
    const readPaged = async (ranges) => {
      const args = { path: widePath, ranges };
      const result = await readRuntime.tool("read_file", args, () => executeTool("read_file", args, root));
      return { result, evidence: readRuntime.evidence.at(-1) };
    };
    const firstRangesPage = await readPaged([[145, 220], [1, 120]]);
    assert.match(firstRangesPage.result, /ranges 1-120,145-152 of 240; next_ranges=153-220\]/);
    assert.deepEqual(firstRangesPage.result.split("\n").slice(1).map(row => Number(row.split(":", 1)[0])),
      [...Array.from({ length: 120 }, (_, index) => index + 1), ...Array.from({ length: 8 }, (_, index) => index + 145)]);
    const recordedRangePage = readTask.readEvidence({ evidence_id: firstRangesPage.evidence.id, start_line: 150, end_line: 152 });
    assert.equal(JSON.parse(recordedRangePage).content, "150: source 150 源\n151: source 151 源\n152: source 152 源");
    assert.match(readTask.readEvidence({ evidence_id: firstRangesPage.evidence.id, start_line: 153, end_line: 153 }), /outside the recorded result/);
    const nextRangesPage = await readPaged([[153, 220]]);
    assert.match(nextRangesPage.result, /ranges 153-220 of 240\]/);
    assert.equal(nextRangesPage.result.split("\n")[1], "153: source 153 源");
    assert.equal(nextRangesPage.result.split("\n").at(-1), "220: source 220 源");
    assert.equal(firstRangesPage.result.match(/sha256=(\w+)/)[1], nextRangesPage.result.match(/sha256=(\w+)/)[1]);
    const matchedArgs = { path: readPath, match: "row-1", match_context: 1, end_line: 30 };
    const matched = await readRuntime.tool("read_file", matchedArgs, () => executeTool("read_file", matchedArgs, root));
    const matchedEvidence = readRuntime.evidence.at(-1);
    assert.match(matched, /^\[File .+; sha256=[a-f0-9]{64}; ranges 1-2,9-20 of 120\]/);
    assert.equal(readTask.freshness(matchedEvidence, new Map()).current, true);
    const matchPage = JSON.parse(readTask.readEvidence({ evidence_id: matchedEvidence.id, start_line: 9, end_line: 10 }));
    assert.equal(matchPage.content, `9: ${sourceLines[8]}\n10: ${sourceLines[9]}`);
    assert.equal(matchPage.content, matched.slice(matchPage.offset, matchPage.offset + matchPage.content.length));
    assert.match(readTask.readEvidence({ evidence_id: matchedEvidence.id, start_line: 2, end_line: 9 }), /outside the recorded result/);
    const multiple = { path: readPath, match: ["row-4 ", "row-6 ", "row-20 ", "row-4 "] };
    const located = JSON.parse(await executeTool("read_file", multiple, root));
    assert.deepEqual(located.matches.map(({ line }) => line), [4, 6, 20]);
    const exactMatches = { ...multiple, match_context: 1 };
    const multiResult = await readRuntime.tool("read_file", exactMatches, () => executeTool("read_file", exactMatches, root));
    const multiEvidence = readRuntime.evidence.at(-1);
    assert.match(multiResult, /^\[File .+; sha256=[a-f0-9]{64}; ranges 3-7,19-21 of 120\]/);
    assert.equal(readTask.freshness(multiEvidence, new Map()).current, true);
    assert.equal(JSON.parse(readTask.readEvidence({ evidence_id: multiEvidence.id, start_line: 19, end_line: 21 })).content,
      sourceLines.slice(18, 21).map((row, index) => `${19 + index}: ${row}`).join("\n"));
    assert.match(readTask.readEvidence({ evidence_id: multiEvidence.id, start_line: 7, end_line: 19 }), /outside the recorded result/);
    assert.match(await executeTool("read_file", { ...multiple, match: [] }, root), /array of 1-8 single-line literals/);
    assert.match(await executeTool("read_file", { ...multiple, match: ["two\nlines"] }, root), /single-line literals/);
    const dense = { path: readPath, match: "row-", match_context: 0 };
    const denseRows = [];
    for (let first = 1; first <= sourceLines.length;) {
      const page = await executeTool("read_file", { ...dense, start_line: first }, root);
      const [header, ...rows] = page.split("\n");
      const bounds = /ranges (\d+)-(\d+) of 120(?:; next_start_line=(\d+))?\]$/.exec(header);
      assert.ok(bounds && Number(bounds[1]) === first && Number(bounds[2]) >= first);
      assert.ok(Buffer.byteLength(page) <= 8192);
      denseRows.push(...rows);
      first = Number(bounds[2]) + 1;
      assert.equal(bounds[3], first <= sourceLines.length ? String(first) : undefined);
    }
    assert.deepEqual(denseRows, sourceLines.map((line, index) => `${index + 1}: ${line}`));
    const noMatches = await executeTool("read_file", { ...dense, match: "no such source row" }, root);
    assert.deepEqual(JSON.parse(noMatches).matches, []);
    assert.match(await executeTool("read_file", { path: readPath, match_context: 2 }, root), /requires a literal match/);
    assert.match(await executeTool("read_file", { ...matchedArgs, outline: true }, root), /requires a literal match/);
    assert.match(await executeTool("read_file", { ...matchedArgs, match_context: 13 }, root), /integer from 0 to 12/);
    assert.match(readTask.readEvidence({ evidence_id: rangedSource.evidence.id, start_line: 20 }), /outside the recorded result/);
    assert.match(readTask.readEvidence({ evidence_id: rangedSource.evidence.id, start_line: 21, offset: 0 }), /Omit check_id, match, offset and length/);
    assert.match(readTask.readEvidence({ evidence_id: rangedSource.evidence.id, end_line: 25 }), /invalid evidence line range/);
    const oversizedLine = readRuntime.recordTool("run_command", { command: "print fixture" }, `prefix\n${"x".repeat(12_001)}`, "completed");
    assert.match(readTask.readEvidence({ evidence_id: oversizedLine.id, start_line: 2 }), /exceed 12000 characters.*offset=7/);
    const firstPage = await evidenceRead({ evidence_id: commandRecord.id });
    const reRead = await evidenceRead({ evidence_id: commandRecord.id });
    assert.equal(reRead.result, firstPage.result, "implicit lookups keep the raw result in the ledger");
    const preview = page => JSON.parse(page.message.content.split("\n[Task evidence: ")[0]);
    const projection = preview(firstPage);
    assert.deepEqual(preview(reRead), projection);
    assert.equal(projection.id, commandRecord.id);
    assert.equal(projection.result_head, commandOutput.slice(0, 768));
    assert.equal(projection.result_tail, commandOutput.slice(projection.result_tail_offset));
    assert.ok(firstPage.message.content.length < firstPage.result.length / 2);
    const find = JSON.parse(readTask.readEvidence({ evidence_id: commandRecord.id, match: "MIDDLE-DETAIL" }));
    assert.equal(find.field, "result");
    assert.equal(find.matches[0].offset, commandOutput.indexOf("MIDDLE-DETAIL"));
    assert.match(find.matches[0].excerpt, /MIDDLE-DETAIL/);
    assert.equal(find.next_offset, null);
    const matchArgs = { evidence_id: original.evidence.id, match: "row-" };
    const firstMatchPage = JSON.parse(readTask.readEvidence(matchArgs));
    const nextMatchPage = JSON.parse(readTask.readEvidence({ ...matchArgs, offset: firstMatchPage.next_offset }));
    assert.equal(firstMatchPage.matches.length, 6);
    assert.equal(nextMatchPage.matches[0].offset, raw.indexOf("row-7 "));
    assert.match(readTask.readEvidence({ match: "test" }), /evidence match requires an evidence ID/);
    const exactArgs = { evidence_id: commandRecord.id, field: "result", offset: find.matches[0].offset, length: 1200 };
    const exact = await evidenceRead(exactArgs, [firstPage.message, reRead.message]);
    const repeatedExact = await evidenceRead(exactArgs, [exact.message]);
    const history = [{ role: "system", content: "policy" }, { role: "user", content: "Read recorded proof" },
      exact.call, exact.message, repeatedExact.call, repeatedExact.message];
    markPromptDispatched(history.slice(0, -2));
    await prepareContext({ ...contextOptions, messages: history });
    assert.equal(history.at(-1), repeatedExact.message, "deduplication cannot substitute a reference for an explicit page");
    assert.equal(JSON.parse(repeatedExact.result).content, commandOutput.slice(exactArgs.offset, exactArgs.offset + 1200));

    const command = readRuntime.recordTool("run_command", { command: "test fixture" }, failedOutput, "failed");
    const failure = readTask.modelToolMessage({ name: command.name, result: command.result, evidenceId: command.id,
      executionStatus: command.status }, "command-failure", []);
    assert.match(failure.content, /failed assertion\n\[exit code: 1\]\n\[Task evidence:/);
    assert.equal(command.result, failedOutput);
    const failedPage = await evidenceRead({ evidence_id: command.id });
    assert.ok(failedPage.message.content.startsWith(failedPage.result), "failed evidence retains its standard page");
    const failureLines = await evidenceRead({ evidence_id: command.id, start_line: 3, end_line: 9 });
    const failureLinePage = JSON.parse(failureLines.result);
    assert.equal(failureLinePage.field, "result");
    assert.equal(failureLinePage.content, failedOutput.split("\n").slice(2, 9).join("\n"));

    const overlap = await read(31, 75, [original.message]);
    assert.ok(overlap.message.content.includes(`match task evidence ${original.evidence.id}`));
    assert.match(overlap.message.content, /75: row-75/);
    const afterPacking = await read(31, 75, []);
    assert.match(afterPacking.message.content, new RegExp(`Lines 31-\\d+ match task evidence ${original.evidence.id}`),
      "earlier exact authorized reads remain addressable after their context messages are packed");
    assert.doesNotMatch(afterPacking.message.content, /match lines/,
      "archived references always point to a full ledger record rather than another summary");
    const archivedPage = JSON.parse(readTask.readEvidence({ evidence_id: original.evidence.id, field: "result",
      offset: original.evidence.result.indexOf("row-31 "), length: 1200 }));
    assert.match(archivedPage.content, /row-31/);
    assert.match(afterPacking.message.content, new RegExp(`match task evidence ${original.evidence.id}`));
    sourceLines[30] = `changed ${"文".repeat(45)}`;
    fs.writeFileSync(readPath, sourceLines.join("\n"));
    const changed = await read(31, 75, [original.message, overlap.message, afterPacking.message]);
    assert.match(changed.message.content, /31: changed/);
    assert.match(changed.message.content, new RegExp(`Lines 32-\\d+ match task evidence ${original.evidence.id}`),
      "a modified version may reuse only unchanged exact lines with the same text");
    const firstNewLine = /^(\d+): /m.exec(overlap.message.content)?.[1];
    assert.ok(firstNewLine);
    assert.match(changed.message.content, new RegExp(`Lines ${firstNewLine}-75 match task evidence ${overlap.evidence.id}`),
      "the newly read version may reference earlier evidence only for lines with identical text");
    assert.notEqual(changed.evidence.result.match(/sha256=([a-f0-9]{64})/)[1],
      afterPacking.evidence.result.match(/sha256=([a-f0-9]{64})/)[1]);
    const changedAgain = await read(31, 75, [changed.message]);
    assert.match(changedAgain.message.content, /match task evidence/,
      "a compacted exact page can point to retained source evidence after earlier messages disappear");

    sourceLines.unshift("inserted above the previously observed range");
    fs.writeFileSync(readPath, sourceLines.join("\n"));
    const shifted = await read(32, 76, [afterPacking.message]);
    assert.match(shifted.message.content, /Lines 33-\d+ match lines 32-\d+ in task evidence/);
    const shiftedReference = /Lines 33-\d+ match lines 32-\d+ in task evidence ([a-f0-9-]+)/.exec(shifted.message.content);
    const shiftedSource = readRuntime.evidence.find(entry => entry.id === shiftedReference?.[1]);
    assert.ok(shiftedSource);
    const shiftedOffset = shiftedSource.result.indexOf("row-32 ");
    assert.ok(shiftedOffset >= 0);
    const shiftedPage = JSON.parse(readTask.readEvidence({ evidence_id: shiftedSource.id, field: "result",
      offset: shiftedOffset, length: 500 }));
    assert.match(shiftedPage.content, /row-32/);
    const restored = await read(32, 76, [shifted.message]);
    assert.match(restored.message.content, /Lines 33-\d+ match lines 32-\d+ in task evidence/);

    const longLine = `long line ${"源💡".repeat(9000)} end marker`;
    fs.writeFileSync(readPath, longLine);
    const long = await read(1, 1, []);
    assert.ok(Buffer.byteLength(long.message.content) <= 8192 + 70);
    assert.match(long.message.content, /1: long line 源+/);
    assert.doesNotMatch(long.message.content, /\ufffd|end marker/);
    assert.match(long.message.content, /line continues in task evidence/);
    assert.match(long.message.content, /follow next_offset/);
    const longOffset = Number(/offset=(\d+)/.exec(long.message.content)[1]);
    const lineShown = /^1: .*?(?= \[line continues)/m.exec(long.message.content)[0];
    assert.equal(long.evidence.result.slice(long.evidence.result.indexOf("\n") + 1, longOffset), lineShown);
    const longAgain = await read(1, 1, [long.message]);
    assert.match(longAgain.message.content, /1: long line 源+/);
    assert.doesNotMatch(longAgain.message.content, /match task evidence/);
  });
  {
    const runtime = new TaskRuntime({ request: "Inspect and verify the source.", cwd: root,
      executionMode: "standard", budgetScope: "task", reviewReserve: 100_000, limits: { tokens: 2_000_000 } });
    runtimes.push(runtime);
    const task = new StandardTask(runtime);
    const fixturePath = path.join(root, "budget-source.txt");
    const lines = Array.from({ length: 120 }, (_, index) => `line-${index + 1}: ${"unchanged ".repeat(18)}`);
    fs.writeFileSync(fixturePath, lines.join("\n"));
    const read = async (args, history = [], batchSize = 1) => {
      args = { path: fixturePath, ...args };
      const result = await runtime.tool("read_file", args, () => executeTool("read_file", args, root));
      const { name, id, status } = runtime.evidence.at(-1);
      return [result, task.modelToolMessage({ name, result, evidenceId: id, executionStatus: status }, id, history, batchSize)];
    };
    await runtime.run(async () => {
      const smallFile = path.join(root, "small-editor-source.ts");
      for (const newline of ["\n", "\r\n"]) {
        const initial = ["export const value = 1;", "export const stable = true;", ""].join(newline);
        fs.writeFileSync(smallFile, initial);
        const [raw, toolMessage] = await read({ path: smallFile });
        const readId = runtime.evidence.at(-1).id;
        const version = /; sha256=([a-f0-9]{64});/.exec(toolMessage.content)?.[1];
        assert.equal(version, createHash("sha256").update(initial).digest("hex"));
        assert.equal(JSON.parse(task.readEvidence({ evidence_id: readId, field: "result" })).content, raw);
        assert.equal(raw, initial.replaceAll("\r\n", "\n"));
        const editArgs = { path: smallFile, expected_sha256: version, old_text: "value = 1", new_text: "value = 2" };
        const edit = await runtime.tool("edit_file", editArgs, () => executeTool("edit_file", editArgs, root));
        assert.equal(JSON.parse(edit).changed, true);
        assert.equal(fs.readFileSync(smallFile, "utf8"), initial.replace("value = 1", "value = 2"));
      }
      const writeArgs = { path: smallFile, content: "export const written = 3;\n" };
      const written = await runtime.tool("write_file", writeArgs, () => executeTool("write_file", writeArgs, root));
      const writeEvidence = runtime.evidence.at(-1);
      const writeMessage = task.modelToolMessage({ name: "write_file", result: written,
        evidenceId: writeEvidence.id, executionStatus: writeEvidence.status }, writeEvidence.id, []);
      assert.ok(writeMessage.content.includes(`expected_sha256=${createHash("sha256").update(writeArgs.content).digest("hex")}`));
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: writeEvidence.id, field: "result" })).content, written);

      const shortSource = path.join(root, "moderate-source.txt");
      const content = Array.from({ length: 70 }, (_, index) => "const statement" + index + " = " + index + ";").join("\n");
      fs.writeFileSync(shortSource, content);
      const [, crowdedPreview] = await read({ path: shortSource, start_line: 1, end_line: 70 }, [], 10);
      assert.match(crowdedPreview.content, /Preview omits lines/);
      assert.match(crowdedPreview.content, /^1: const statement0 = 0;/m);
      const updatedSource = content.replaceAll("statement", "different");
      fs.writeFileSync(shortSource, updatedSource);
      const [moderate, moderatePage] = await read({ path: shortSource, start_line: 1, end_line: 70 });
      assert.ok(Buffer.byteLength(moderate) > 1536 && Buffer.byteLength(moderate) < 3072);
      assert.equal(moderatePage.content.split("\n")[0], moderate.split("\n")[0]);
      assert.equal(moderatePage.content.split("\n").slice(2, -1).join("\n"), updatedSource,
        "a complete range retains every source line and the original range bounds");
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: runtime.evidence.at(-1).id, field: "result" })).content, moderate,
        "offset reads still address the original numbered evidence");
      const [wide, preview] = await read({ start_line: 1, end_line: 100 });
      assert.ok(Buffer.byteLength(preview.content) <= 1536 + 70);
      assert.match(preview.content, /Preview omits lines \d+-100/);
      assert.match(wide, /^100: line-100:/m);
      const omittedLine = /Preview omits lines (\d+)-100/.exec(preview.content)[1];
      const fileOffset = Number(/offset=(\d+)/.exec(preview.content)[1]);
      assert.ok(wide.slice(fileOffset).startsWith(`${omittedLine}: line-${omittedLine}:`));
      const crlf = lines.join("\r\n");
      const crlfPath = path.join(root, "crlf-source.txt");
      fs.writeFileSync(crlfPath, crlf);
      const [wholeRecord, wholePreview] = await read({ path: crlfPath });
      assert.equal(wholeRecord, crlf.replaceAll("\r\n", "\n"));
      const firstOmitted = Number(/Preview omits lines (\d+)-120/.exec(wholePreview.content)[1]);
      const wholeOffset = Number(/offset=(\d+)/.exec(wholePreview.content)[1]);
      const wholeEvidence = runtime.evidence.at(-1).id;
      const wholePage = task.readEvidence({ evidence_id: wholeEvidence, field: "result", offset: wholeOffset });
      assert.ok(JSON.parse(wholePage).content.startsWith(lines[firstOmitted - 1] + "\n"));
      const [repeat, repeatedPreview] = await read({ start_line: 1, end_line: 100 }, [preview]);
      assert.equal(repeat, wide);
      assert.ok(Buffer.byteLength(repeatedPreview.content) <= 1024 + 70);
      const [exact, full] = await read({ start_line: 65, end_line: 95 });
      const exactEvidence = runtime.evidence.at(-1);
      assert.ok(Buffer.byteLength(exact) > 3 * 1024);
      assert.ok(full.content.startsWith(exact));
      assert.match(full.content, /^95: line-95:/m);
      const [, reread] = await read({ start_line: 65, end_line: 95 }, [full]);
      assert.match(reread.content, /Lines 65-95 match task evidence [a-f0-9-]+/,
        "a repeated narrow read references lines already delivered in full");
      assert.ok(Buffer.byteLength(reread.content) < Buffer.byteLength(exact) / 2);
      assert.ok(full.content.startsWith(exact), "the first narrow read still delivers exact source");
      const [exactAgain, exactAfterPacking] = await read({ start_line: 65, end_line: 95 });
      assert.equal(exactAgain, exact);
      assert.ok(exactAfterPacking.content.startsWith(exact), "a narrow read after compaction restores exact editable text in one call");
      const [broadRange] = await read({ start_line: 60, end_line: 100 });
      const [, afterPacking] = await read({ start_line: 60, end_line: 100 });
      assert.ok(Buffer.byteLength(afterPacking.content) < Buffer.byteLength(broadRange) / 2,
        "an observed exact range can be referenced after its tool exchange leaves the current context");
      const exactReference = /Lines 65-95 match task evidence ([a-f0-9-]+)/.exec(afterPacking.content);
      const exactSource = runtime.evidence.find(entry => entry.id === exactReference?.[1]);
      assert.ok(exactSource);
      assert.match(JSON.parse(task.readEvidence({ evidence_id: exactSource.id, field: "result",
        offset: exactSource.result.indexOf("65: line-65:"), length: 1200 })).content, /65: line-65:/);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: exactEvidence.id, field: "result" })).content, exact);

      const readbackPath = path.join(root, "range-readback.txt");
      const readbackLines = Array.from({ length: 100 }, (_, index) => `source-${index + 1} ${"detail ".repeat(6)}`);
      fs.writeFileSync(readbackPath, readbackLines.join("\n"));
      for (const [start_line, end_line] of [[1, 64], [21, 84]]) {
        const [record] = await read({ path: readbackPath, start_line, end_line });
        const args = { evidence_id: runtime.evidence.at(-1).id, field: "result" };
        const result = await runtime.tool("read_task_evidence", args, async () => task.readEvidence(args));
        assert.equal(JSON.parse(result).content, record);
      }
      const nextRange = { path: readbackPath, start_line: 36, end_line: 99 };
      const [, batched] = await read(nextRange, [], 6);
      assert.match(batched.content, /Preview omits lines/, "the policy respects the aggregate read limit for crowded batches");
      const [rawRange, directRange] = await read(nextRange);
      const directEvidence = runtime.evidence.at(-1);
      assert.equal(directRange.content.split("\n").slice(2, -1).join("\n"), readbackLines.slice(35, 99).join("\n"),
        "a file with recent exact readbacks returns its requested source lines without another trip to the ledger");
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: directEvidence.id, field: "result" })).content, rawRange);

      const fileExchange = (name, response) => [{ role: "assistant", tool_calls: [{
        id: response.tool_call_id, type: "function", function: { name, arguments: "{}" },
      }] }, response];
      const shiftedRange = { ...nextRange, start_line: 40, end_line: 100 };
      const shiftedText = readbackLines.slice(39).join("\n");
      const [, beforeRangeDispatch] = await read(shiftedRange, [directRange]);
      assert.ok(beforeRangeDispatch.content.includes(shiftedText));
      markPromptDispatched([directRange]);
      const [rawShiftedRange, reusedRange] = await read(shiftedRange, [directRange]);
      const shiftedEvidence = runtime.evidence.at(-1);
      assert.ok(reusedRange.content.includes(`Source lines 40-99 were shown in task evidence ${directEvidence.id}.`));
      assert.ok(reusedRange.content.includes(`100: ${readbackLines.at(-1)}`));
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: shiftedEvidence.id, field: "result" })).content, rawShiftedRange);
      const exactRangeCheckpoint = [{ role: "system", content: "Preserve observed source." }, requestAnchor,
        ...fileExchange("read_file", directRange), { role: "assistant", content: "Earlier diagnostics. ".repeat(4000) },
        ...fileExchange("read_file", reusedRange)];
      await prepareContext({ ...contextOptions, messages: exactRangeCheckpoint, reservedReview: true,
        outputLimit: 32_768, remainingBudget: 45_000 });
      assert.ok(!exactRangeCheckpoint.includes(directRange));
      assert.equal(exactRangeCheckpoint.at(-1), reusedRange);
      assert.ok(reusedRange.content.includes(shiftedText), "a range restores every requested line if packing removes its donor");
      markPromptDispatched(exactRangeCheckpoint);
      const [, rangeAfterRestoredDispatch] = await read(shiftedRange, exactRangeCheckpoint);
      assert.ok(rangeAfterRestoredDispatch.content.includes(
        `[Source lines 40-100 were shown in task evidence ${shiftedEvidence.id}.]`),
        "a restored contiguous range remains available for later source reuse");

      const pageOutput = Array.from({ length: 500 }, (_, i) => `check ${i}: "detail" at logs\\result\n`).join("");
      const pageSource = runtime.recordTool("run_command", { command: "evidence page fixture" }, pageOutput, "completed");
      const pageArgs = { evidence_id: pageSource.id, field: "result", offset: 0, length: 6000, reason: "Inspect the recorded check output" };
      const pageResult = task.readEvidence(pageArgs);
      const firstPageEvidence = runtime.recordTool("read_task_evidence", pageArgs, pageResult, "completed");
      const firstPage = task.modelToolMessage({ name: "read_task_evidence", result: pageResult,
        evidenceId: firstPageEvidence.id, executionStatus: "completed" }, firstPageEvidence.id, [], 1);
      const firstPageData = JSON.parse(pageResult);
      assert.equal(firstPageData.content, pageOutput.slice(0, 6000));
      assert.equal(firstPage.content, `Evidence ${pageSource.id} field=result offset=0/${pageOutput.length} next=6000\n` +
        `${pageOutput.slice(0, 6000)}\n[Task evidence: ${firstPageEvidence.id}; status=completed]`);
      assert.ok(Buffer.byteLength(firstPage.content) < Buffer.byteLength(pageResult), "the model-facing page omits JSON escaping overhead");
      const nextPageArgs = { ...pageArgs, offset: 6000 };
      const nextPageResult = task.readEvidence(nextPageArgs);
      const nextPageEvidence = runtime.recordTool("read_task_evidence", nextPageArgs, nextPageResult, "completed");
      const nextPage = task.modelToolMessage({ name: "read_task_evidence", result: nextPageResult,
        evidenceId: nextPageEvidence.id, executionStatus: "completed" }, nextPageEvidence.id, [firstPage], 1);
      const nextPageData = JSON.parse(nextPageResult);
      assert.equal(nextPageData.content, pageOutput.slice(6000, 12000));
      assert.equal(nextPage.content, `Evidence ${pageSource.id} field=result offset=6000/${pageOutput.length} next=12000\n` +
        `${pageOutput.slice(6000, 12000)}\n[Task evidence: ${nextPageEvidence.id}; status=completed]`);
      const undispatchedDuplicateEvidence = runtime.recordTool("read_task_evidence", pageArgs, pageResult, "completed");
      const undispatchedDuplicate = task.modelToolMessage({ name: "read_task_evidence", result: pageResult,
        evidenceId: undispatchedDuplicateEvidence.id, executionStatus: "completed" }, undispatchedDuplicateEvidence.id, [firstPage], 1);
      assert.ok(undispatchedDuplicate.content.includes(pageOutput.slice(0, 6000)),
        "a page cannot be referenced before its original text was dispatched to the model");
      assert.doesNotMatch(undispatchedDuplicate.content, /Identical evidence page recorded as/);
      markPromptDispatched([firstPage]);
      const repeatedPageEvidence = runtime.recordTool("read_task_evidence", pageArgs, pageResult, "completed");
      const repeatedPage = task.modelToolMessage({ name: "read_task_evidence", result: pageResult,
        evidenceId: repeatedPageEvidence.id, executionStatus: "completed" }, repeatedPageEvidence.id, [firstPage], 1);
      assert.match(repeatedPage.content, new RegExp(firstPageEvidence.id));
      assert.ok(Buffer.byteLength(repeatedPage.content) < Buffer.byteLength(firstPage.content) / 2,
        "identical evidence pages use a ledger reference in the model context");
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: repeatedPageEvidence.id, field: "result" })).content, pageResult,
        "the complete duplicate read remains available in the durable evidence ledger");
      const projectEvidenceRead = (args, history) => {
        const result = task.readEvidence(args);
        const proof = runtime.recordTool("read_task_evidence", args, result, "completed");
        return [proof, task.modelToolMessage({ name: proof.name, result, evidenceId: proof.id,
          executionStatus: proof.status }, proof.id, history)];
      };
      const ordinaryPath = path.join(root, "preview-from-ledger.txt");
      fs.writeFileSync(ordinaryPath, lines.join("\n"));
      await read({ path: ordinaryPath, start_line: 40, end_line: 110 });
      const wideSource = runtime.evidence.at(-1);
      const [ledgerPage, dispatchedPage] = projectEvidenceRead({ evidence_id: wideSource.id, start_line: 65, end_line: 95 }, []);
      markPromptDispatched([dispatchedPage]);
      const ordinaryRange = { path: ordinaryPath, start_line: 65, end_line: 95 };
      const [rawOrdinary, projectedOrdinary] = await read(ordinaryRange, [dispatchedPage]);
      assert.ok(projectedOrdinary.content.includes(`[Lines 65-95 match task evidence ${ledgerPage.id}.]`));
      assert.ok(Buffer.byteLength(projectedOrdinary.content) < Buffer.byteLength(rawOrdinary));
      const ordinaryCheckpoint = [{ role: "system", content: "Preserve observed source." }, requestAnchor,
        ...fileExchange("read_task_evidence", dispatchedPage), { role: "assistant", content: "Earlier diagnostics. ".repeat(4000) },
        ...fileExchange("read_file", projectedOrdinary)];
      await prepareContext({ ...contextOptions, messages: ordinaryCheckpoint, reservedReview: true,
        outputLimit: 32_768, remainingBudget: 45_000 });
      assert.ok(!ordinaryCheckpoint.includes(dispatchedPage));
      assert.equal(ordinaryCheckpoint.at(-1), projectedOrdinary);
      assert.ok(projectedOrdinary.content.startsWith(rawOrdinary), "packing restores the exact range if its evidence page is gone");

      const groupedPath = path.join(root, "budget-grouped-source.txt");
      fs.writeFileSync(groupedPath, lines.join("\n"));
      const [originalGrouped, groupedMessage] = await read({ path: groupedPath, ranges: [[10, 28], [60, 78]] });
      assert.ok(groupedMessage.content.startsWith(originalGrouped.split("\n")[0]));
      assert.ok(groupedMessage.content.includes(`Source lines 10-28 (exact text):\n${lines.slice(9, 28).join("\n")}`));
      assert.ok(groupedMessage.content.includes(`Source lines 60-78 (exact text):\n${lines.slice(59, 78).join("\n")}`));
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: groupedMessage.tool_call_id, field: "result" })).content, originalGrouped);

      const repeatRanges = { path: groupedPath, ranges: [[8, 28], [90, 96]] };
      const [, undispatchedGrouped] = await read(repeatRanges, [groupedMessage]);
      assert.match(undispatchedGrouped.content, /line-10:/, "a grouped read cannot cite a page that has not been dispatched");
      markPromptDispatched([groupedMessage]);
      const [repeatedGrouped, projectedGrouped] = await read(repeatRanges, [groupedMessage]);
      const groupedReference = `[Source lines 10-28 were shown in task evidence ${groupedMessage.tool_call_id}.]`;
      assert.ok(projectedGrouped.content.includes(groupedReference));
      assert.ok(projectedGrouped.content.includes(lines.slice(7, 9).join("\n")), "new lines in an overlapping range stay exact");
      assert.ok(projectedGrouped.content.includes(lines.slice(89, 96).join("\n")), "new source stays exact");
      assert.ok(Buffer.byteLength(projectedGrouped.content) < Buffer.byteLength(repeatedGrouped) / 2);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: projectedGrouped.tool_call_id, field: "result" })).content, repeatedGrouped);
      markPromptDispatched([projectedGrouped]);
      const [, withoutOriginal] = await read(repeatRanges, [projectedGrouped]);
      assert.match(withoutOriginal.content, /line-10:/, "a reference never becomes a donor for the source text");
      const [, pendingGrouped] = await read(repeatRanges, [groupedMessage]);
      assert.ok(pendingGrouped.content.includes(groupedReference));
      const groupedCheckpoint = [{ role: "system", content: "Preserve observed source." }, requestAnchor,
        ...fileExchange("read_file", groupedMessage), { role: "assistant", content: "Earlier diagnostics. ".repeat(4000) },
        ...fileExchange("read_file", pendingGrouped)];
      await prepareContext({ ...contextOptions, messages: groupedCheckpoint, reservedReview: true,
        outputLimit: 32_768, remainingBudget: 45_000 });
      assert.ok(!groupedCheckpoint.includes(groupedMessage));
      assert.equal(groupedCheckpoint.at(-1), pendingGrouped);
      assert.equal(pendingGrouped.content.split("\n[Task evidence:")[0], undispatchedGrouped.content.split("\n[Task evidence:")[0],
        "packing restores the full result display if the donor leaves");
      assert.ok(!pendingGrouped.content.includes(groupedReference));
      const [, beforeRestoredDispatch] = await read(repeatRanges, [pendingGrouped]);
      assert.match(beforeRestoredDispatch.content, /line-10:/);
      const [, contiguousBeforeDispatch] = await read({ path: groupedPath, start_line: 10, end_line: 28 }, [pendingGrouped]);
      assert.match(contiguousBeforeDispatch.content, /line-10:/);
      assert.ok(!contiguousBeforeDispatch.content.includes(`match task evidence ${pendingGrouped.tool_call_id}`));
      markPromptDispatched(groupedCheckpoint);
      const [, afterRestoredDispatch] = await read(repeatRanges, groupedCheckpoint);
      assert.ok(afterRestoredDispatch.content.includes(
        `[Source lines 8-28 were shown in task evidence ${pendingGrouped.tool_call_id}.]`),
        "restored source becomes reusable after its exact text is dispatched");
      assert.ok(!afterRestoredDispatch.content.includes(groupedReference));

      fs.writeFileSync(groupedPath, [...lines, "new file revision outside the selected ranges"].join("\n"));
      const [, changedGrouped] = await read(repeatRanges, [pendingGrouped]);
      assert.match(changedGrouped.content, /line-10:/, "a previous SHA cannot satisfy a new file revision");
      assert.ok(!changedGrouped.content.includes(`shown in task evidence ${pendingGrouped.tool_call_id}`));

      const [numbered] = await read({ start_line: 11, end_line: 55 });
      const numberedEvidence = runtime.evidence.at(-1);
      const numberedArgs = { evidence_id: numberedEvidence.id, field: "result" };
      const [archivedNumbered, compactRange] = projectEvidenceRead(numberedArgs, []);
      const displayNote = "[Exact source text for the range above follows without the display line numbers. The numbered result remains in task evidence.]\n";
      assert.ok(compactRange.content.includes(numbered.split("\n")[0]), "the display retains the path, hash and exact range bounds");
      assert.ok(compactRange.content.includes(displayNote));
      assert.equal(compactRange.content.split(displayNote)[1].split("\n[Task evidence:")[0], lines.slice(10, 55).join("\n"));
      assert.equal(JSON.parse(archivedNumbered.result).content, numbered);
      markPromptDispatched([compactRange]);
      const numberedOffset = numbered.indexOf("11: line-11:");
      const [, numberedSlice] = projectEvidenceRead({ ...numberedArgs, offset: numberedOffset, length: 60 }, [compactRange]);
      assert.ok(numberedSlice.content.includes(numbered.slice(numberedOffset, numberedOffset + 60)),
        "offset lookups return the actual numbered record even after the compact display");

      const edited = lines.map((line, index) => index === 79 ? `${line} changed this revision` : line);
      fs.writeFileSync(fixturePath, edited.join("\n"));
      const [editedRecord] = await read({ start_line: 60, end_line: 100 });
      const editedEvidence = runtime.evidence.at(-1);
      const filePageOffset = editedRecord.indexOf("65: line-65:") + 6;
      const filePageEnd = editedRecord.indexOf("95: line-95:") + 12;
      const filePageArgs = { evidence_id: editedEvidence.id, field: "result", offset: filePageOffset,
        length: filePageEnd - filePageOffset, reason: "Inspect the edited file from task history" };
      const expectedFileText = editedRecord.slice(filePageOffset, filePageEnd);
      const [, undispatchedFilePage] = projectEvidenceRead(filePageArgs, [full]);
      assert.ok(undispatchedFilePage.content.includes(expectedFileText));
      markPromptDispatched([full]);
      const mediumOffset = editedRecord.indexOf("66: line-66:");
      const mediumEnd = editedRecord.indexOf("75: line-75:");
      const mediumArgs = { ...filePageArgs, offset: mediumOffset, length: mediumEnd - mediumOffset };
      const mediumText = editedRecord.slice(mediumOffset, mediumEnd);
      const [mediumEvidence, mediumPage] = projectEvidenceRead(mediumArgs, [full]);
      assert.ok(Buffer.byteLength(mediumText) > 1024 && Buffer.byteLength(mediumText) < 2048);
      assert.match(mediumPage.content, /Source lines 66-74 were shown/);
      assert.equal(JSON.parse(mediumEvidence.result).content, mediumText);
      const [, mediumWithoutDonor] = projectEvidenceRead(mediumArgs, []);
      assert.ok(mediumWithoutDonor.content.includes(mediumText), "a missing donor restores the exact requested page");
      const [filePageEvidence, cachedFilePage] = projectEvidenceRead(filePageArgs, [full]);
      assert.ok(cachedFilePage.content.includes(`offset=${filePageOffset}/${editedRecord.length} next=${filePageEnd}`));
      assert.ok(cachedFilePage.content.includes(`Source lines 66-79 were shown in task evidence ${exactEvidence.id}.`));
      assert.ok(cachedFilePage.content.includes(edited[79]), "a changed line stays in the projected page");
      assert.ok(cachedFilePage.content.includes(expectedFileText.split("\n")[0]));
      assert.ok(cachedFilePage.content.includes(expectedFileText.split("\n").at(-1)));
      assert.equal(JSON.parse(filePageEvidence.result).content, expectedFileText);
      const [, filePageBeforeCheckpoint] = projectEvidenceRead(filePageArgs, [full]);
      const fileCheckpoint = [{ role: "system", content: "Preserve observed source." }, requestAnchor,
        ...fileExchange("read_file", full), { role: "assistant", content: "Earlier diagnostics. ".repeat(4000) },
        ...fileExchange("read_task_evidence", filePageBeforeCheckpoint)];
      await prepareContext({ ...contextOptions, messages: fileCheckpoint, reservedReview: true,
        outputLimit: 32_768, remainingBudget: 45_000 });
      assert.ok(!fileCheckpoint.includes(full), "packing discards the donor read");
      assert.equal(fileCheckpoint.at(-1), filePageBeforeCheckpoint);
      assert.ok(filePageBeforeCheckpoint.content.includes(expectedFileText),
        "packing restores an undispatched projection before discarding its donor");
      const [, retainedFilePage] = projectEvidenceRead(filePageArgs, [full]);
      const cachedRead = [{ role: "system", content: "Preserve observed source." }, requestAnchor,
        ...fileExchange("read_file", full)];
      const retainedCheckpoint = [...cachedRead, { role: "assistant", content: "Earlier diagnostics. ".repeat(4000) },
        ...fileExchange("read_task_evidence", retainedFilePage)];
      const exactBeforePacking = retainedFilePage.content;
      markPromptDispatched(cachedRead);
      await prepareContext({ ...contextOptions, messages: retainedCheckpoint, reservedReview: true,
        previousMainPrompt: measureMainPrompt(cachedRead, inputTokenBound({ messages: cachedRead, tools }), 3000),
        outputLimit: 32_768, budgetOutputFloor: 4096, remainingBudget: 75_000 });
      assert.ok(!retainedCheckpoint.some(row => row.content?.startsWith("Earlier diagnostics.")));
      assert.ok(retainedCheckpoint.includes(full) && retainedCheckpoint.includes(retainedFilePage));
      assert.equal(retainedFilePage.content, exactBeforePacking, "a page stays compact with its cached source still present");
      assert.match(retainedFilePage.content, /Source lines 66-79 were shown/);
      markPromptDispatched([cachedFilePage]);
      const [, exactFilePage] = projectEvidenceRead(filePageArgs, [cachedFilePage]);
      assert.ok(exactFilePage.content.includes(expectedFileText), "the complete file page returns after the original read leaves context");

      const [sourcePageEvidence, sourcePage] = projectEvidenceRead({ evidence_id: exactEvidence.id,
        start_line: 65, end_line: 95 }, []);
      fs.writeFileSync(fixturePath, ["inserted line", ...edited].join("\n"));
      const [movedRecord] = await read({});
      const movedEvidence = runtime.evidence.at(-1);
      const movedOffset = movedRecord.indexOf(lines[64]);
      const movedEnd = movedRecord.indexOf(lines[95]) + 18;
      const movedArgs = { evidence_id: movedEvidence.id, field: "result", offset: movedOffset,
        length: movedEnd - movedOffset };
      const movedText = movedRecord.slice(movedOffset, movedEnd);
      const [, beforeSourceDispatch] = projectEvidenceRead(movedArgs, [sourcePage]);
      assert.ok(beforeSourceDispatch.content.includes(movedText));
      markPromptDispatched([sourcePage]);
      const [movedPageEvidence, movedPage] = projectEvidenceRead(movedArgs, [sourcePage]);
      assert.ok(movedPage.content.includes(`Source lines 66-80 match lines 65-79 shown in task evidence ${sourcePageEvidence.id}.`));
      assert.ok(movedPage.content.includes(edited[79]), "the edited line is still visible after a shift");
      assert.ok(movedPage.content.includes(movedText.split("\n").at(-1)), "the trailing partial line stays literal");
      assert.ok(movedPage.content.includes(`offset=${movedOffset}/${movedRecord.length} next=${movedEnd}`));
      assert.equal(JSON.parse(movedPageEvidence.result).content, movedText);
      markPromptDispatched([movedPage]);
      const [, afterSourceEviction] = projectEvidenceRead(movedArgs, [movedPage]);
      assert.ok(afterSourceEviction.content.includes(movedText), "a reference cannot serve as the original page");

      const archiveFile = path.join(root, "complete-recorded-source.txt");
      fs.writeFileSync(archiveFile, lines.join("\n"));
      const [archiveText] = await read({ path: archiveFile });
      const archiveId = runtime.evidence.at(-1).id;
      const firstArchiveArgs = { evidence_id: archiveId, field: "result", offset: 0, length: 5000 };
      const [, firstArchivePage] = projectEvidenceRead(firstArchiveArgs, []);
      const [, duplicateArchivePage] = projectEvidenceRead(firstArchiveArgs, [firstArchivePage]);
      assert.doesNotMatch(duplicateArchivePage.content, /Complete recorded file/);
      markPromptDispatched([firstArchivePage]);
      const secondArchiveArgs = { ...firstArchiveArgs, offset: 5000 };
      const [secondArchive, completeArchive] = projectEvidenceRead(secondArchiveArgs, [firstArchivePage]);
      assert.match(completeArchive.content, /offset=5000\/\d+ next=10000\n\[Complete recorded file/);
      assert.ok(completeArchive.content.includes(archiveText));
      assert.equal(JSON.parse(secondArchive.result).content, archiveText.slice(5000, 10_000));
      const thirdArchiveArgs = { ...firstArchiveArgs, offset: 10_000 };
      const [, beforeCompleteArchiveDispatch] = projectEvidenceRead(thirdArchiveArgs, [completeArchive]);
      assert.ok(beforeCompleteArchiveDispatch.content.includes(archiveText.slice(10_000, 15_000)));
      markPromptDispatched([completeArchive]);
      const [, referencedArchivePage] = projectEvidenceRead(thirdArchiveArgs, [completeArchive]);
      assert.ok(referencedArchivePage.content.includes(`was shown in task evidence page ${secondArchive.id}`));
      const [, releasedArchivePage] = projectEvidenceRead(thirdArchiveArgs, []);
      assert.ok(releasedArchivePage.content.includes(archiveText.slice(10_000, 15_000)));
      assert.doesNotMatch(releasedArchivePage.content, /Complete recorded file/);

      const overlapArgs = { ...pageArgs, offset: 4500 };
      const [overlapEvidence, overlapPage] = projectEvidenceRead(overlapArgs, [firstPage]);
      const pageHeader = `Evidence ${pageSource.id} field=result offset=4500/${pageOutput.length} next=10500\n`;
      assert.ok(overlapPage.content.startsWith(pageHeader));
      assert.ok(overlapPage.content.includes(`offset=4500, length=1500 was shown in task evidence page ${firstPageEvidence.id}.`));
      assert.ok(overlapPage.content.includes(pageOutput.slice(6000, 10_500)));
      assert.equal(JSON.parse(overlapEvidence.result).content, pageOutput.slice(4500, 10_500));
      markPromptDispatched([overlapPage]);
      const [, exactOverlap] = projectEvidenceRead(overlapArgs, [overlapPage]);
      assert.ok(exactOverlap.content.startsWith(pageHeader + pageOutput.slice(4500, 10_500)),
        "a projected page does not stand in for the exact source after it leaves context");

      const pageHead = [{ role: "system", content: "Keep the task constraints." }, { role: "user", content: "Inspect the recorded result." }];
      const pageCall = id => ({ role: "assistant", content: "", tool_calls: [{
        id, type: "function", function: { name: "read_task_evidence", arguments: JSON.stringify(pageArgs) },
      }] });
      const firstExchange = [pageCall(firstPage.tool_call_id), firstPage];
      const repeatCall = pageCall(repeatedPage.tool_call_id);
      const pageCheckpointOptions = { ...contextOptions, reservedReview: true, outputLimit: 32_768, remainingBudget: 45_000 };
      const earlierWork = { role: "assistant", content: "Earlier work. ".repeat(4000) };
      const compactedPages = [...pageHead, ...firstExchange, earlierWork, repeatCall, repeatedPage];
      await prepareContext({ ...pageCheckpointOptions, messages: compactedPages });
      assert.ok(!compactedPages.includes(firstPage), "the original page does not fit the checkpoint");
      assert.equal(compactedPages.at(-2), repeatCall, "the page response keeps its tool call");
      const deliveredPage = compactedPages.at(-1);
      assert.equal(deliveredPage, repeatedPage, "the compact evidence reference survives without expanding the page");
      assert.match(deliveredPage.content, new RegExp(firstPageEvidence.id));
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: firstPageEvidence.id, field: "result" })).content, pageResult,
        "the exact page remains retrievable after its conversation message leaves the checkpoint");
      assert.ok(inputTokenBound({ messages: compactedPages, tools }) + 32_768 + 1024 <= pageCheckpointOptions.remainingBudget);
      markPromptDispatched([deliveredPage]);
      const latestEvidence = runtime.recordTool("run_command", { command: "later checkpoint fixture" },
        "Later bounded verification completed.", "completed");
      const latestCall = { role: "assistant", content: "", tool_calls: [{ id: latestEvidence.id, type: "function",
        function: { name: latestEvidence.name, arguments: JSON.stringify(latestEvidence.arguments) } }] };
      const latestTool = task.modelToolMessage({ name: latestEvidence.name, result: latestEvidence.result,
        evidenceId: latestEvidence.id, executionStatus: latestEvidence.status }, latestEvidence.id, compactedPages);
      const olderReferencePages = [...pageHead, ...firstExchange, repeatCall, repeatedPage, earlierWork, latestCall, latestTool];
      await prepareContext({ ...pageCheckpointOptions, messages: olderReferencePages });
      assert.ok(!olderReferencePages.includes(firstPage));
      assert.deepEqual(olderReferencePages.slice(-4), [repeatCall, repeatedPage, latestCall, latestTool],
        "the checkpoint carries the dispatched reference forward with its tool call and the latest result");
      const recoveredPageEvidence = runtime.recordTool("read_task_evidence", pageArgs, pageResult, "completed");
      const recoveredPage = task.modelToolMessage({ name: recoveredPageEvidence.name, result: pageResult,
        evidenceId: recoveredPageEvidence.id, executionStatus: "completed" }, recoveredPageEvidence.id, olderReferencePages, 1);
      assert.ok(recoveredPage.content.includes(pageOutput.slice(0, 6000)),
        "a precise repeat delivers raw text when the dispatched page is no longer visible");
      const archivedArgs = { evidence_id: firstPageEvidence.id, field: "result", reason: "Retrieve the recorded page" };
      const archivedResult = task.readEvidence(archivedArgs);
      const restoredPageEvidence = runtime.recordTool("read_task_evidence", archivedArgs, archivedResult, "completed");
      const restoredPage = task.modelToolMessage({ name: restoredPageEvidence.name, result: restoredPageEvidence.result,
        evidenceId: restoredPageEvidence.id, executionStatus: restoredPageEvidence.status }, restoredPageEvidence.id,
        [nextPage, repeatedPage], 1);
      assert.equal(JSON.parse(archivedResult).content, pageResult);
      assert.ok(restoredPage.content.includes(pageResult),
        "the reference's evidence ID returns the full page even after the earlier text leaves the context");
      const rereadArchive = runtime.recordTool("read_task_evidence", archivedArgs, archivedResult, "completed");
      const rereadPage = task.modelToolMessage({ name: rereadArchive.name, result: rereadArchive.result,
        evidenceId: rereadArchive.id, executionStatus: rereadArchive.status }, rereadArchive.id, [restoredPage], 1);
      assert.ok(rereadPage.content.includes(pageResult), "an archived page read does not produce another reference");

      const command = (result, status, history = []) => {
        const { name, id } = runtime.recordTool("run_command", { command: "local fixture" }, result, status);
        return task.modelToolMessage({ name, result, evidenceId: id, executionStatus: status }, id, history);
      };
      const failedSource = runtime.recordTool("run_command", { command: "failed check fixture" },
        "assertion failed\n[exit code: 1]", "failed");
      const resultArgs = { evidence_id: failedSource.id, field: "result" };
      const failedPage = await runtime.tool("read_task_evidence", resultArgs, async () => task.readEvidence(resultArgs));
      assert.equal(JSON.parse(failedPage).content, failedSource.result);
      assert.equal(runtime.evidence.at(-1).status, "completed", "reading a failed result is a successful observation");
      const missingArgs = { evidence_id: "missing evidence" };
      await runtime.tool("read_task_evidence", missingArgs, async () => task.readEvidence(missingArgs));
      assert.equal(runtime.evidence.at(-1).status, "failed", "a failed lookup is still visible");
      const output = Array.from({ length: 12 }, (_, i) => `assertion ${i} passed with matching fixture metadata`).join("\n");
      const initial = command(output, "completed");
      markPromptDispatched([initial]);
      const initialEvidence = runtime.evidence.at(-1);
      assert.ok(initial.content.startsWith(output));
      const commandPageArgs = { evidence_id: initialEvidence.id, field: "result", length: output.length, reason: "Inspect the recorded command" };
      const [commandPageEvidence, visibleCommandPage] = projectEvidenceRead(commandPageArgs, [initial]);
      assert.ok(visibleCommandPage.content.includes(`Output lines 1-12 match lines 1-12 of task evidence ${initialEvidence.id}.`));
      assert.equal(JSON.parse(commandPageEvidence.result).content, output);
      const oversizedCommandCall = { role: "assistant", content: "prior analysis ".repeat(4500), tool_calls: [{
        id: initial.tool_call_id, type: "function", function: { name: "run_command", arguments: JSON.stringify(initialEvidence.arguments) },
      }] };
      const commandCheckpoint = [...pageHead, oversizedCommandCall, initial,
        pageCall(visibleCommandPage.tool_call_id), visibleCommandPage];
      await prepareContext({ ...pageCheckpointOptions, messages: commandCheckpoint });
      assert.ok(!commandCheckpoint.includes(initial));
      assert.ok(commandCheckpoint.at(-1).content.includes(output), "packing restores the requested text if the source command leaves the prompt");
      markPromptDispatched([visibleCommandPage]);
      const [, exactCommandPage] = projectEvidenceRead(commandPageArgs, [visibleCommandPage]);
      assert.ok(exactCommandPage.content.includes(output), "reopening a command page without the original output restores its exact text");
      const changed = `new run\n${output}\nadditional assertion passed`;
      const reference = command(changed, "completed", [initial]);
      assert.match(reference.content, /Output lines 2-13 match lines 1-12/);
      assert.match(reference.content, /new run[\s\S]*additional assertion passed/);
      assert.equal(runtime.evidence.at(-1).result, changed);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: runtime.evidence.at(-1).id, field: "result" })).content, changed);
      const repeatedReference = command(changed, "completed", [reference]);
      assert.ok(repeatedReference.content.includes(`Output lines 2-13 match lines 1-12 of task evidence ${initialEvidence.id}.`),
        "a repeated reference points directly to the original complete evidence record");
      const failed = `${output}\nlast assertion failed\n[exit code: 1]`;
      assert.ok(command(failed, "failed", [initial]).content.startsWith(failed));
      const [, failedCommandPage] = projectEvidenceRead({ ...commandPageArgs, length: failed.length,
        evidence_id: runtime.evidence.at(-1).id }, [initial]);
      assert.ok(failedCommandPage.content.includes(failed), "failed results retain all requested diagnostics");

      const rows = label => Array.from({ length: 4 }, (_, index) =>
        `${label} assertion ${index} details: ${"fixture and value ".repeat(3)}`).join("\n");
      const visible = rows("visible");
      const omitted = rows("omitted");
      const clipped = command(`${"early diagnostics\n".repeat(40)}${omitted}\n${"late diagnostics\n".repeat(40)}${visible}`, "completed");
      markPromptDispatched([clipped]);
      const clippedEvidence = runtime.evidence.at(-1);
      assert.ok(clipped.content.includes(visible));
      assert.doesNotMatch(clipped.content, /omitted assertion/);
      const repeatVisible = command(`new run summary\n${visible}`, "completed", [clipped]);
      assert.match(repeatVisible.content, /Output lines 2-5 match lines 85-88/);
      assert.match(repeatVisible.content, /new run summary/);
      const firstSeen = command(`new run summary\n${omitted}`, "completed", [clipped]);
      assert.ok(firstSeen.content.includes(omitted));
      assert.doesNotMatch(firstSeen.content, /match lines/);
      const failureText = `${visible}\n[exit code: 2]`;
      assert.ok(command(failureText, "failed", [clipped]).content.startsWith(failureText));

      const commandParameters = options => getToolDefinitions(options).find(tool => tool.function.name === "run_command").function.parameters;
      assert.equal(commandParameters({ preciseEditing: true }).properties.full_output.type, "boolean");
      assert.equal(commandParameters({}).properties.full_output, undefined);
      const sourceRows = Array.from({ length: 50 }, (_, index) => `source row ${index} ${"detail ".repeat(12)}`).join("\n");
      const sourceCommand = (command, result = sourceRows, args = {}) => {
        const proof = runtime.recordTool("run_command", { command, cwd: root, ...args }, result, "completed");
        const message = task.modelToolMessage({ name: proof.name, result, evidenceId: proof.id,
          executionStatus: proof.status }, proof.id, []);
        return { proof, message };
      };
      const firstPrint = sourceCommand("sed -n '1,50p' source.ts");
      assert.match(firstPrint.message.content, /Output excerpt/);
      const exactRequest = sourceCommand("sed -n '1,50p' source.ts", sourceRows, { full_output: true });
      assert.equal(exactRequest.message.content, `${sourceRows}\n[Task evidence: ${exactRequest.proof.id}; status=completed]`);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: exactRequest.proof.id, field: "result" })).content, sourceRows);
      const repeatedExactRequest = sourceCommand("sed -n '1,50p' source.ts", sourceRows, { full_output: true });
      const exactCommands = [...pageHead, ...fileExchange("run_command", exactRequest.message),
        ...fileExchange("run_command", repeatedExactRequest.message)];
      await prepareContext({ ...contextOptions, messages: exactCommands });
      assert.ok(exactCommands.at(-1).content.startsWith(sourceRows));
      const tooLarge = sourceCommand("sed -n '1,50p' source.ts", "源".repeat(3000), { full_output: true });
      assert.match(tooLarge.message.content, /Output excerpt.*offset=/);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: tooLarge.proof.id, field: "result" })).content, tooLarge.proof.result);
      projectEvidenceRead({ evidence_id: firstPrint.proof.id, field: "result" }, []);
      const secondPrint = sourceCommand("sed -n '2,51p' source.ts");
      assert.match(secondPrint.message.content, /Output excerpt/);
      projectEvidenceRead({ evidence_id: secondPrint.proof.id, field: "result", length: 20 }, []);
      assert.match(sourceCommand("sed -n '3,52p' source.ts").message.content, /Output excerpt/,
        "a short partial lookup does not switch a file to full output");
      projectEvidenceRead({ evidence_id: secondPrint.proof.id, field: "result" }, []);
      assert.ok(sourceCommand("sed -n '4,53p' source.ts").message.content.startsWith(sourceRows),
        "a short source listing after two full readbacks reaches the executor in one tool result");
      assert.match(sourceCommand("sed -n '1,50p' another.ts").message.content, /Output excerpt/);
      assert.match(sourceCommand("sed -n '4,53p' source.ts", sourceRows.repeat(3)).message.content, /Output excerpt/);

      for (const file of ["decl.ts", "config.ts", "provider.ts"]) {
        const listing = sourceCommand(`sed -n '1,50p' ${file}`);
        projectEvidenceRead({ evidence_id: listing.proof.id, field: "result" }, []);
      }
      const newSource = sourceCommand("sed -n '1,50p' dispatch.ts");
      assert.ok(newSource.message.content.startsWith(sourceRows),
        "three recent full readbacks also deliver exact source for a different file");
      markPromptDispatched([newSource.message]);
      const [, reusedSource] = projectEvidenceRead({ evidence_id: newSource.proof.id, field: "result" }, [newSource.message]);
      assert.match(reusedSource.content, new RegExp(`match lines 1-50 of task evidence ${newSource.proof.id}`));
      assert.match(sourceCommand("git status && sed -n '1,50p' app.ts", sourceRows.replaceAll("source row", "app row")).message.content,
        /Output excerpt/, "mixed commands do not qualify for the exact-listing shortcut");

      const check = JSON.stringify({ check_id: "fixture-check", passed: true, inputs_stable: true,
        declared_dependencies: { "source.ts": "a".repeat(64), "checker.ts": "b".repeat(64) }, result: visible });
      const { name, id, status } = runtime.recordTool("run_task_check", { workspace_id: "fixture" }, check, "completed");
      const projectedCheck = task.modelToolMessage({ name, result: check, evidenceId: id, executionStatus: status }, id, [clipped]);
      const checkBody = JSON.parse(projectedCheck.content.split("\n[Task evidence: ")[0]);
      assert.equal(checkBody.passed, true);
      assert.deepEqual(checkBody.declared_input_paths, ["source.ts", "checker.ts"]);
      assert.match(checkBody.result, /Output lines 1-4 match lines/);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: id, field: "result" })).content, check);
      const boundCheck = runtime.recordTool("run_task_check", { workspace_id: "fixture", input_paths: ["source.ts", "checker.ts"] },
        check, "completed");
      const compactCheck = task.modelToolMessage({ name, result: check, evidenceId: boundCheck.id, executionStatus: status },
        boundCheck.id, [clipped]);
      const compactBody = JSON.parse(compactCheck.content.split("\n[Task evidence: ")[0]);
      assert.equal(compactBody.declared_inputs_from_arguments, true);
      assert.equal(compactBody.declared_input_paths, undefined);
      assert.equal(JSON.parse(task.readEvidence({ evidence_id: boundCheck.id, field: "result" })).content, check);
      const fullCheck = task.modelToolMessage({ name, result: check, evidenceId: id, executionStatus: status }, id, []);
      const afterCheck = command(`new run summary\n${visible}`, "completed", [fullCheck]);
      assert.ok(afterCheck.content.includes(`Output lines 2-5 match lines 85-88 of task evidence ${clippedEvidence.id}.`),
        "check summaries and later commands reuse the directly visible original output");

      task.executionProgressNotice();
      const printedSource = runtime.recordTool("run_command", { command: "sed -n '1,80p' fixture.ts" }, pageOutput, "completed");
      const sourceMessage = task.modelToolMessage({ name: printedSource.name, result: printedSource.result,
        evidenceId: printedSource.id, executionStatus: printedSource.status }, printedSource.id, []);
      assert.match(sourceMessage.content, /Output excerpt/);
      markPromptDispatched([sourceMessage]);
      const sourceArgs = { evidence_id: printedSource.id, field: "result", reason: "Inspect the recorded source" };
      projectEvidenceRead({ ...sourceArgs, offset: 512, length: 200 }, [sourceMessage]);
      assert.equal(task.executionProgressNotice(), undefined, "a targeted evidence read needs no source lookup hint");
      projectEvidenceRead(sourceArgs, [sourceMessage]);
      assert.match(task.executionProgressNotice(), /use read_file with a path and match or an exact line range/);
      projectEvidenceRead(sourceArgs, [sourceMessage]);
      assert.equal(task.executionProgressNotice(), undefined, "the source lookup hint is shown once per task");

      const inlineProbe = (status = "completed") => runtime.recordTool("run_command",
        { command: "bun -e 'console.log(1)'" }, "Fixture result", status);
      inlineProbe();
      assert.equal(task.executionProgressNotice(), undefined, "an isolated inline diagnostic needs no checker hint");
      for (let round = 0; round < 8; round++) {
        runtime.recordTool("run_command", { command: "git status --short" }, "Fixture status", "completed");
        assert.equal(task.executionProgressNotice(), undefined);
      }
      inlineProbe();
      assert.equal(task.executionProgressNotice(), undefined, "distant diagnostics do not form a repeated pattern");
      inlineProbe("denied");
      assert.equal(task.executionProgressNotice(), undefined, "the checker hint does not react to denied commands");
      inlineProbe("failed");
      assert.match(task.executionProgressNotice(), /write one checker with write_file/);

      for (let probe = 0; probe < 3; probe++) inlineProbe();
      assert.equal(task.executionProgressNotice(), undefined);
      runtime.recordTool("run_task_check", {}, "Fixture check passed", "completed");
      assert.equal(task.executionProgressNotice(), undefined);
      for (let probe = 0; probe < 3; probe++) inlineProbe();
      assert.equal(task.executionProgressNotice(), undefined, "a scoped check resets the follow-up threshold");
      inlineProbe();
      assert.match(task.executionProgressNotice(), /declaring the checker, fixtures and relevant source/);
      for (let probe = 0; probe < 4; probe++) inlineProbe();
      assert.equal(task.executionProgressNotice(), undefined, "the task receives at most two shared checker hints");
    });
  }
  console.log("PASS Standard literal lookup, exact ranges, evidence pagination, version freshness and live visibility");

  const file = path.join(root, "trace.jsonl"), recorder = new DiagnosticRecorder(file);
  const diagnostic = new DiagnosticRequest(recorder, {});
  diagnostic.dispatch(JSON.stringify(a.body));
  diagnostic.usageUpdate(usage);
  diagnostic.usageUpdate({ input_tokens: 15, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 8 });
  diagnostic.end("completed"); await recorder.close();
  const events = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  const reported = events.find(event => event.event === "provider_attempt_end").data;
  assert.equal(reported.input_tokens, 1515, "partial SSE usage updates preserve cached counters");
  assert.equal(reported.cached_input_tokens, 1200); assert.equal(reported.cache_creation_input_tokens, 300);
  assert.equal(reported.output_tokens, 8);

  const chatTrace = path.join(root, "chat-cache.jsonl");
  const chatRecorder = new DiagnosticRecorder(chatTrace);
  const chatDiagnostic = new DiagnosticRequest(chatRecorder, {});
  for (const counters of [
    { prompt_cache_miss_tokens: 3 },
    {},
    { prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 3 },
    { prompt_cache_hit_tokens: 0 },
    { prompt_cache_hit_tokens: 11 },
    { prompt_tokens_details: { cached_tokens: 6 } },
    { prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
    { prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 3, prompt_tokens_details: { cached_tokens: 7 } },
  ]) {
    chatDiagnostic.dispatch('{}');
    chatDiagnostic.usageUpdate(counters);
    chatDiagnostic.usageUpdate({ prompt_tokens: 10, prompt_cache_hit_tokens: null, completion_tokens: 2 });
    chatDiagnostic.end("completed");
  }
  await chatRecorder.close();
  const chatAttempts = fs.readFileSync(chatTrace, "utf8").trim().split("\n").map(JSON.parse)
    .filter(event => event.event === "provider_attempt_end").map(event => event.data);
  assert.deepEqual(chatAttempts.map(attempt => attempt.cached_input_tokens), [7, null, null, 0, null, 6, null, 7],
    "phase diagnostics match gateway accounting for partial, missing, conflicting and zero cache counters");

  const streamEvents = [
    { type: "message_start", message: { usage: { ...usage, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  globalThis.fetch = async (_url, init) => {
    captured.push({ body: JSON.parse(init.body) });
    return new Response(streamEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const streamed = await request(messages, { model: { ...model, supports_streaming: true } });
  assert.deepEqual(streamed.client.usage, a.client.usage);
  streamEvents[3].usage.input_tokens = 15;
  const revised = await request(messages, { model: { ...model, supports_streaming: true } });
  assert.deepEqual(revised.client.usage, { prompt: 1515, completion: 7, total: 1522 });
  streamEvents[3].usage = { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 7 };
  await runtime.run(async () => {
    const before = runtime.tokensUsed;
    const nullable = await request(messages, { model: { ...model, supports_streaming: true } });
    assert.deepEqual(nullable.client.usage, a.client.usage, "null counters preserve the earlier usage");
    assert.equal(runtime.tokensUsed - before, a.client.usage.total, "the task budget includes cached tokens with a nullable usage delta");
  });
  streamEvents[3].usage.cache_read_input_tokens = 0;
  const zero = await request(messages, { model: { ...model, supports_streaming: true } });
  assert.deepEqual(zero.client.usage, { prompt: 313, completion: 7, total: 320 }, "zero is an explicit cumulative count");
  console.log("PASS streaming/non-streaming cached input accounting and partial diagnostic updates");

  const budget = new TaskRuntime({ request: "Explain the color sample.", cwd: root, goalTokenBudget: 10_000 });
  runtimes.push(budget);
  const budgetMessages = [{ role: "user", content: "Explain the color sample." }];
  const maxOutputTokens = 1024;
  const reservation = inputTokenBound({ messages: budgetMessages, tools: undefined }) + maxOutputTokens;
  const unfinished = streamEvents.slice(0, 3);
  const respond = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
  for (const [events, status] of [
    [unfinished, "failed"],
    [[...unfinished, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }], "completed"],
    [[...unfinished, { type: "message_delta", usage: { output_tokens: 3 } },
      unfinished[2], { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }], "completed"],
  ]) {
    globalThis.fetch = async (_url, init) => {
      captured.push({ body: JSON.parse(init.body) });
      return respond(events);
    };
    const client = new LLMClient({ ...model, supports_streaming: true }, "Anthropic", "High");
    const before = budget.tokensUsed;
    await budget.run(async () => {
      for await (const _chunk of client.streamTurn(budgetMessages, undefined, { maxOutputTokens, retry: { attempts: 1 } })) {}
    });
    assert.equal(client.outcome.status, status);
    assert.equal(budget.tokensUsed - before, reservation, "starting usage cannot settle a stream without final counts");
  }
  assert.equal(budget.remainingRequestTokens(), 10_000 - 3 * reservation);

  let refusalRequests = 0;
  globalThis.fetch = async (_url, init) => {
    refusalRequests++;
    captured.push({ body: JSON.parse(init.body) });
    return respond([
      ...unfinished.slice(0, 2),
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The first color is" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    ]);
  };
  const session = new WebSession({ id: "anthropic-refusal", agent_mode: "ptc", cwd: root, title: "Refusal fixture",
    messages: [], provider: "Anthropic", model: model.name, intensity: "High" }, { ...model, supports_streaming: true });
  try {
    session.liveSend("List the three colors.");
    const deadline = Date.now() + 5000;
    while (session.liveMeta().busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const snapshot = session.liveSnapshot("refusal-fixture");
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.task.state, "failed");
    assert.match(snapshot.messages.at(-1).content, /declined this request/);
    assert.ok(snapshot.messages.every(message => !message.content?.includes("The first color is")));
    assert.equal(refusalRequests, 1);
  } finally { session.dispose(); }
  console.log("PASS incomplete usage retains its budget reservation and Web PTC records refusal as a failed turn");
  console.log(`PROMPT CACHE REGRESSION PASSED; mocked requests=${captured.length}; external provider requests=0; live hit-rate change not measured`);
} finally {
  globalThis.fetch = oldFetch;
  for (const runtime of runtimes) { runtime.finish("partial"); await runtime.drain(); }
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(root, { recursive: true, force: true });
}
