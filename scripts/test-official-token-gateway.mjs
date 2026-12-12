import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTokenGateway, officialStreamOptions } from "./benchmark-token-gateway.mjs";
import { LLMClient } from "../dist/llm/client.js";
import { standardPlanningOptions } from "../dist/llm/plan.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "official-token-gateway-"));
const auth = { authorization: "Bearer local-mock-key", "content-type": "application/json" };
const chat = { model: "deepseek-flash", messages: [{ role: "user", content: "test" }],
  reasoning_effort: "max", thinking: { type: "enabled" }, max_tokens: 16 };
const messages = { ...chat, reasoning_effort: undefined, output_config: { effort: "max" } };
const fakeChat = () => new Response(JSON.stringify({ model: "deepseek-flash", choices: [{ finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_cache_hit_tokens: 5 } }),
  { headers: { "content-type": "application/json" } });
const common = { upstream: "https://mock.invalid/v1", apiKey: "upstream-mock", clientKey: "local-mock-key", maxOutputTokens: 16 };
const send = (gateway, body, route = "/v1/chat/completions", signal) => fetch(gateway.url + route,
  { method: "POST", headers: auth, body: JSON.stringify(body), signal });
try {
  let calls = [];
  const gateway = await createTokenGateway({ ...common, tokenCap: 100000, ledgerFile: path.join(root, "both.json"),
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), body: JSON.parse(options.body) });
      if (!String(url).includes("messages")) return fakeChat();
      const frames = [{ type: "message_start", message: { model: "deepseek-flash", usage: { input_tokens: 7, cache_read_input_tokens: 30, output_tokens: 0 } } },
        { type: "message_delta", usage: { output_tokens: 5 } }, { type: "message_stop" }];
      const wire = frames.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join("");
      // Every byte separately exercises SSE boundaries, including split CRLF.
      return new Response(new ReadableStream({ start(controller) {
        for (const byte of Buffer.from(wire)) controller.enqueue(Uint8Array.of(byte)); controller.close();
      } }), { headers: { "content-type": "text/event-stream" } });
    } });
  await (await send(gateway, chat)).text();
  await (await send(gateway, messages, "/v1/messages")).text();
  assert.equal((await send(gateway, { ...chat, reasoning_effort: "high" })).status, 400);
  assert.equal((await send(gateway, { ...chat, model: "different" })).status, 400);
  await gateway.close();
  assert.equal(calls.length, 2, "Wrong model/effort are refused before provider dispatch");
  assert.equal(calls[1].url, "https://mock.invalid/anthropic/v1/messages");
  assert(calls.every(call => call.body.top_p === 1 && call.body.temperature === 1));
  assert.equal(gateway.state.spent_protected, 54, "Messages cache tokens must be included once");
  assert.equal(gateway.state.input_tokens, 47); assert.equal(gateway.state.output_tokens, 7);
  assert.equal(gateway.state.cached_input_tokens, 35); assert.equal(gateway.state.unknown_requests, 0);
  assert.ok(gateway.state.attempts.every(attempt => attempt.cache_usage_complete));

  const prefixFile = path.join(root, "prefix.json");
  const prefixGateway = await createTokenGateway({ ...common, tokenCap: 100_000, ledgerFile: prefixFile,
    fetchImpl: async url => String(url).includes("messages")
      ? new Response(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 } }))
      : fakeChat() });
  try {
    const base = { ...chat, tools: [{ type: "function", function: { name: "inspectA" } }], messages: [
      { role: "system", content: "Stable instructions" }, { role: "user", content: "fixture prompt A" },
    ] };
    const changed = { ...base, messages: [base.messages[0], { role: "user", content: "fixture prompt B" }] };
    const appended = { ...base, max_tokens: 12, messages: [...base.messages, { role: "assistant", content: "answer" }] };
    const changedTools = { ...appended, tools: [{ type: "function", function: { name: "inspectB" } }] };
    for (const body of [base, changed, appended, changedTools]) await (await send(prefixGateway, body)).text();
    const { reasoning_effort, ...otherProtocol } = appended;
    await (await send(prefixGateway, { ...otherProtocol, output_config: { effort: reasoning_effort }, system: "Messages system" }, "/v1/messages")).text();
    const layouts = prefixGateway.state.attempts.map(attempt => attempt.prompt_prefix);
    assert.deepEqual(layouts.map(row => [row.prior_attempt_id, row.shared_messages, row.prior_is_full_prefix]),
      [[null, 0, false], [1, 1, false], [1, 2, true], [null, 0, false], [null, 0, false]]);
    const bodyBytes = messages => messages.reduce((sum, message) => sum + Buffer.byteLength(JSON.stringify(message)), 0);
    assert.equal(layouts[2].shared_message_bytes, bodyBytes(base.messages));
    assert.equal(layouts[2].message_bytes, bodyBytes(appended.messages));
    const wire = fs.readFileSync(prefixFile, "utf8");
    assert.doesNotMatch(wire, /fixture prompt|Stable instructions|inspectA|upstream-mock/);
    assert.deepEqual(JSON.parse(wire).attempts.map(attempt => attempt.prompt_prefix), layouts);
  } finally { await prefixGateway.close(); }

  const strictCalls = [];
  const strict = await createTokenGateway({ ...common, tokenCap: 1_000_000, maxOutputTokens: 32_768,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      strictCalls.push(body);
      const truncated = body.max_tokens === 8192;
      const completion = truncated ? 8192 : 2;
      return new Response(JSON.stringify({ model: "deepseek-flash",
        choices: [{ finish_reason: truncated ? "length" : "stop", message: { content: truncated ? "" : "Fixture response" } }],
        usage: { prompt_tokens: 10, completion_tokens: completion, total_tokens: 10 + completion, prompt_cache_hit_tokens: 5 } }),
        { headers: { "content-type": "application/json" } });
    } });
  try {
    const model = { name: "deepseek-flash", url: strict.url + "/v1", api_key: common.clientKey, supports_streaming: false, supports_json_output: true };
    const client = new LLMClient(model, "DeepSeek", "Max");
    const planning = { ...standardPlanningOptions(model, "DeepSeek", { budgetOutputFloor: 4096, outputLimit: 32_768 }),
      diagnostic: { role: "planning" } };
    assert.equal(planning.minimizeReasoning, true);
    assert.equal(planning.maxOutputTokens, 8192);
    assert.match(await client.complete("Return a JSON plan.", "Make a plan", planning), /enabled Max effort/);
    assert.equal(strictCalls.length, 0, "the unadapted planner fails before a provider dispatch");
    await client.complete("Return a JSON plan.", "Use the equal-effort gate", officialStreamOptions("standard", 32_768, planning));
    assert.equal(client.outcome?.error?.code, "output_limit", "the capped planner must use the normal execution fallback");
    for (const options of [{ minimizeReasoning: true, maxOutputTokens: 1024, final: true, diagnostic: { role: "reporting" } },
      { maxOutputTokens: 32_768, diagnostic: { role: "main" } }, { maxOutputTokens: 16_384, diagnostic: { role: "verification" } }]) {
      assert.equal(await client.complete("Fixture policy", "Use the equal-effort gate", officialStreamOptions("standard", 32_768, options)),
        "Fixture response");
    }
    assert.deepEqual(strictCalls.map(call => call.max_tokens), [8192, 1024, 32_768, 16_384]);
    assert.deepEqual(strictCalls[0].response_format, { type: "json_object" });
    assert.ok(strictCalls.slice(1).every(call => call.response_format === undefined));
    assert.equal(strict.state.attempts[0].output_bound, 8192);
    assert.ok(strictCalls.every(call => call.reasoning_effort === "max" && call.thinking.type === "enabled"));
    assert.equal(strict.state.rejected_before_dispatch, 1);
    assert.equal(strict.state.spent_protected, 8238);
    assert.ok(strict.state.attempts.every(attempt => attempt.usage_complete && attempt.cache_usage_complete));
  } finally { await strict.close(); }

  for (const intensity of ["Max", "High"]) {
    const expectedEffort = intensity.toLowerCase();
    const productionCalls = [];
    const ledgerFile = path.join(root, `production-${expectedEffort}.json`);
    const production = await createTokenGateway({ ...common, tokenCap: 1_000_000, maxOutputTokens: 32_768,
      ledgerFile, productionPlanner: true, modelEffort: expectedEffort, fetchImpl: async (_url, options) => {
        productionCalls.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ model: "deepseek-flash",
          choices: [{ finish_reason: "stop", message: { content: '{"steps":[]}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_cache_hit_tokens: 5 } }),
          { headers: { "content-type": "application/json" } });
      } });
    try {
      const model = { name: "deepseek-flash", url: production.url + "/v1", api_key: common.clientKey,
        supports_json_output: true, supports_streaming: false };
      const client = new LLMClient(model, "DeepSeek", intensity);
      const plannerPolicy = "You are Neutrino's planning agent. Return a JSON plan.";
      const options = { ...standardPlanningOptions(model, "DeepSeek", { budgetOutputFloor: 4096, outputLimit: 32_768 }),
        diagnostic: { role: "planning" } };
      const productionOptions = officialStreamOptions("standard", 32_768, options, true);
      assert.match(await client.complete("Return JSON for a worker.", "Not a planner", productionOptions), /capped JSON planner/);
      assert.match(await client.complete("Use the selected effort.", "Not a planner", { ...options, minimizeReasoning: false }), /capped JSON planner/);
      assert.equal(productionCalls.length, 0);
      assert.equal(await client.complete(plannerPolicy, "Make a plan", productionOptions), '{"steps":[]}');
      const effortError = new RegExp(`enabled ${intensity} effort`);
      assert.match(await client.complete(plannerPolicy, "No second disabled request", productionOptions), effortError);
      const other = new LLMClient(model, "DeepSeek", intensity === "Max" ? "High" : "Max");
      assert.match(await other.complete("Use a different effort.", "Work"), effortError);
      for (const role of ["main", "approval", "verification"]) {
        assert.equal(await client.complete("Use the selected effort.", "Work", officialStreamOptions("standard", 32_768,
          { ...options, diagnostic: { role } }, true)), '{"steps":[]}');
      }
      assert.deepEqual(productionCalls.map(body => [body.thinking.type, body.reasoning_effort]),
        [["disabled", undefined], ...Array.from({ length: 3 }, () => ["enabled", expectedEffort])]);
      assert.deepEqual(production.state.attempts.map(attempt => Boolean(attempt.production_planner)), [true, false, false, false]);
      assert.equal(production.state.effort, expectedEffort);
      assert.equal(production.state.spent_protected, 48);
    } finally { await production.close(); }
    await assert.rejects(createTokenGateway({ ...common, tokenCap: 1_000_000, maxOutputTokens: 32_768,
      ledgerFile, productionPlanner: true, modelEffort: expectedEffort === "max" ? "high" : "max" }),
    /Refusing a different campaign's ledger/);
  }

  const cacheUsage = await createTokenGateway({ ...common, tokenCap: 100000, fetchImpl: async (_url, options) => {
    const label = JSON.parse(options.body).messages[0].content;
    const counts = { zero: { prompt_cache_hit_tokens: 0 }, missing: {},
      misses: { prompt_cache_miss_tokens: 3 }, conflict: { prompt_cache_hit_tokens: 5, prompt_cache_miss_tokens: 3 },
      aliasesConflict: { prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
      aliasesMatch: { prompt_cache_hit_tokens: 7, prompt_cache_miss_tokens: 3, prompt_tokens_details: { cached_tokens: 7 } },
    }[label];
    const frames = [{ usage: { prompt_tokens: 10, ...counts } },
      { usage: { completion_tokens: 2, prompt_tokens: null, prompt_cache_hit_tokens: null } }];
    const wire = frames.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(wire, { headers: { "content-type": "text/event-stream" } });
  } });
  for (const content of ["zero", "missing", "misses", "conflict", "aliasesConflict", "aliasesMatch"]) {
    await (await send(cacheUsage, { ...chat, messages: [{ role: "user", content }] })).text();
  }
  await cacheUsage.close();
  assert.equal(cacheUsage.state.unknown_requests, 0, "billing usage can be complete without cache usage");
  assert.deepEqual(cacheUsage.state.attempts.map(attempt => attempt.cached_input_tokens), [0, null, 7, null, null, 7]);
  assert.deepEqual(cacheUsage.state.attempts.map(attempt => attempt.cache_usage_complete), [true, false, true, false, false, true]);

  let preflightDispatches = 0;
  const preflightOptions = { ...common, tokenCap: 6_000_000, requestCap: 0,
    ledgerFile: path.join(root, "preflight.json"),
    fetchImpl: async () => { preflightDispatches++; return fakeChat(); } };
  const preflight = await createTokenGateway(preflightOptions);
  try {
    for (const [route, body] of [["/v1/chat/completions", chat], ["/v1/messages", messages]]) {
      const rejected = await send(preflight, body, route);
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).error.code, "diagnostic_campaign_cap");
    }
    assert.equal(preflightDispatches, 0);
    assert.equal(preflight.state.cap, 6_000_000);
    assert.equal(preflight.state.spent_protected, 0);
    assert.equal(preflight.state.held_tokens, 0);
    assert.equal(preflight.state.rejected_before_dispatch, 2);
  } finally { await preflight.close(); }
  await assert.rejects(createTokenGateway({ ...preflightOptions, requestCap: 500 }), /different campaign/);

  let balanceDispatches = 0;
  const unfunded = await createTokenGateway({ ...common, tokenCap: 100_000, requestCap: 1,
    fetchImpl: async () => { balanceDispatches++; return new Response("{}", { status: 402 }); } });
  try {
    const denied = await send(unfunded, chat);
    assert.equal(denied.status, 402);
    await denied.text();
    const retry = await send(unfunded, chat);
    assert.equal(retry.status, 400);
    await retry.text();
    assert.equal(balanceDispatches, 1);
    assert.equal(unfunded.state.held_tokens, 0);
    assert.equal(unfunded.state.unknown_requests, 1);
    assert.equal(unfunded.state.stop_reason, "provider_balance");
  } finally { await unfunded.close(); }

  let release, dispatched = 0;
  const concurrent = await createTokenGateway({ ...common, tokenCap: 1000, fetchImpl: async () => {
    dispatched++; await new Promise(resolve => { release = resolve; }); return fakeChat();
  } });
  const first = send(concurrent, chat);
  while (!release) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal((await send(concurrent, chat)).status, 400, "Held reservation blocks a concurrent over-budget attempt");
  release(); await (await first).text(); await concurrent.close();
  assert.equal(dispatched, 1); assert.equal(concurrent.state.spent_protected, 12); assert.equal(concurrent.state.held_tokens, 0);

  const missing = await createTokenGateway({ ...common, tokenCap: 100000,
    fetchImpl: async () => new Response("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n", { headers: { "content-type": "text/event-stream" } }) });
  for (let i = 0; i < 2; i++) await (await send(missing, chat)).text();
  await missing.close();
  assert.equal(missing.state.unknown_requests, 2);
  assert.equal(missing.state.spent_protected, 2 * missing.state.attempts[0].reserved);
  assert.equal(missing.state.attempts[1].prompt_prefix.prior_attempt_id, null, "Incomplete attempts never supply a prior prefix");

  const abort = new AbortController();
  const draining = await createTokenGateway({ ...common, tokenCap: 100000, fetchImpl: async () =>
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"start"}}]}\n\n'));
      setTimeout(() => { controller.enqueue(Buffer.from('data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n')); controller.close(); }, 20);
    } }), { headers: { "content-type": "text/event-stream" } }) });
  const interrupted = await send(draining, chat, "/v1/chat/completions", abort.signal);
  await interrupted.body.getReader().read(); abort.abort(); await draining.close();
  assert.equal(draining.state.spent_protected, 12); assert.equal(draining.state.unknown_requests, 0, "Disconnected agents still drain final usage");

  const orphanFile = path.join(root, "orphan.json");
  fs.writeFileSync(orphanFile, JSON.stringify({ ...gateway.state, cap: 1000, spent_protected: 0, held_tokens: 500,
    unknown_requests: 0, attempts: [{ reserved: 500, protected_tokens: null }] }));
  const restarted = await createTokenGateway({ ...common, tokenCap: 1000, ledgerFile: orphanFile, fetchImpl: async () => { throw new Error("Must not dispatch"); } });
  assert.equal(restarted.state.spent_protected, 500); assert.equal(restarted.state.held_tokens, 0);
  assert.equal((await send(restarted, chat)).status, 400); await restarted.close();
  console.log("PASS common provider metering, message-prefix diagnostics, zero-dispatch preflight, explicit Max, concurrent caps, missing usage, aborted-client drain and restart reservations");
} finally { fs.rmSync(root, { recursive: true, force: true }); }
