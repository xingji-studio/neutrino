// Actual local implementations/checkers with scripted reviewer responses. No external provider.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { standardReviewPayload } from './standard-fixture.mjs';

const root = fs.mkdtempSync(path.join(process.cwd(), 'tmp-standard-review-errors-'));
process.env.NEUTRINO_HOME = path.join(root, 'home');
process.env.NEUTRINO_PLUGIN_HOME = path.join(root, 'plugins');
const oldFetch = globalThis.fetch;
let network = 0;
globalThis.fetch = async () => { network++; throw new Error('External access is disabled'); };
const { TaskRuntime } = await import('../dist/llm/runtime.js');
const { StandardTask } = await import('../dist/llm/standard.js');
const { executeTool } = await import('../dist/llm/tools.js');
const { assessToolCall } = await import('../dist/llm/risk.js');
const { parseReviewVerdict } = await import('../dist/llm/standard-verdict.js');
const { reviewCheckPayload, standardReviewGroups } = await import('../dist/llm/standard-review.js');
const accept = { accepted: true, unresolved: [], reason: 'The actual local oracle and captured inputs cover the request.' };
const run = (r, name, args) => r.tool(name, args, () => executeTool(name, args, r.cwd));
const options = fn => ({ capacity: 1_000_000, createClient: () => ({ outcome: { status: 'completed' },
  usage: { prompt: 10, completion: 10, total: 20 }, async complete(system, body, settings) {
    assert.equal(settings.maxOutputTokens, 16384); assert.equal(settings.jsonOutput, true);
    assert.match(system, /FULL ORIGINAL REQUEST/);
    const value = await fn(standardReviewPayload(body), this, system, body);
    return typeof value === 'string' ? value : JSON.stringify(value);
  } }) });
const argsFor = (t, ids, artifacts = ['value.json']) => ({ status: 'completed', report: '已交付并执行本地检查，等待独立验收。',
  unresolved: [], artifact_paths: artifacts, checks: t.state.requirements.map(r => ({ requirement_id: r.id,
    detail: 'The actual checker asserts answer === 42.', evidence_ids: ids })) });
const runtimes = [];
async function fixture(label, callback, request = 'Verify the delivered numeric answer.', runtimeOptions = {}) {
  const dir = path.join(root, label); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'value.json'), '{"answer":42}');
  fs.writeFileSync(path.join(dir, 'verify.cjs'), "const assert=require('node:assert/strict'),fs=require('node:fs');assert.equal(JSON.parse(fs.readFileSync('value.json','utf8')).answer,42);console.log('ACTUAL ORACLE PASSED');");
  const r = new TaskRuntime({ cwd: dir, request, limits: { tokens: 4_000_000, modelRequests: 100, toolCalls: 100 }, ...runtimeOptions });
  runtimes.push(r); const t = new StandardTask(r);
  await r.run(async () => {
    await run(r, 'read_file', { path: 'value.json' });
    await run(r, 'run_command', { command: 'node verify.cjs' });
    assert.equal(r.evidence.at(-1).status, 'completed');
    await callback({ r, t, dir, id: r.evidence.at(-1).id });
  });
  r.finish(t.state.status === 'completed' ? 'completed' : 'partial');
  return { r, t };
}
try {
  for (const text of ['', '{"accepted":true', '[]', '{"accepted":"true","unresolved":[],"reason":"x"}',
    '{"accepted":true,"unresolved":["still missing"],"reason":"x"}',
    '{"read_requests":[{"evidence_id":"e","offset":-1}],"reason":"x"}',
    '{"read_requests":[{"evidence_id":"e","field":"missing"}],"reason":"x"}',
    '{"read_requests":[{"evidence_id":"e","field":"result","length":12001}],"reason":"x"}']) {
    assert.throws(() => parseReviewVerdict(text), error => error.code === 'invalid_assessment');
  }
  assert.equal(parseReviewVerdict('```json\n' + JSON.stringify(accept) + '\n```').accepted, true);

  await fixture('recover-internally', async ({ r, t, id }) => {
    let requests = 0, usage = 0;
    let initialBody, retriedBody;
    const before = r.evidence.length, original = r.originalRequest;
    const review = options((data, client, _system, body) => {
      requests++; assert.equal(data.original_request, original);
      assert.deepEqual(data.checks[0].evidence_ids, [id]);
      if (requests > 1) assert.match(data.review_recovery, /review execution error, not an implementation defect/);
      if (requests === 1) {
        initialBody = body;
        client.outcome = { status: 'failed', error: { code: 'output_limit' } };
        client.finishReason = 'length';
        return '{"accepted":true';
      }
      if (requests === 2) {
        retriedBody = body;
        assert.deepEqual(body[0], { role: 'user', content: initialBody });
        assert.equal(body[1].content, 'The assessment did not finish within the output limit.');
        return 'not-json';
      }
      assert.deepEqual(body.slice(0, retriedBody.length), retriedBody);
      return accept;
    }); review.onUsage = value => { usage += value.total; };
    const result = await t.finish(argsFor(t, [id]), review);
    assert.equal(result.completed, true); assert.equal(result.outcome, 'accepted');
    assert.equal(requests, 3); assert.equal(usage, 60); assert.equal(r.evidence.length, before);
    assert.equal(t.state.completionAttempts, 1); assert.equal(t.state.reviewErrors, 2); assert.equal(t.state.reviewRecoveries, 2);
  });
  console.log('PASS output-limit and malformed-JSON keep the review prefix and recover with unchanged proof and exact usage');

  await fixture('review-context-overflow', async ({ t, id }) => {
    let firstBody;
    const result = await t.finish(argsFor(t, [id]), options((data, client, _system, body) => {
      if (!firstBody) {
        firstBody = body;
        client.outcome = { status: 'failed', error: { code: 'output_limit' } };
        client.finishReason = 'model_context_window_exceeded';
        return '';
      }
      assert.equal(typeof body, 'string', 'context overflow falls back to a cumulative review');
      assert.match(data.review_recovery, /output_limit/);
      assert.deepEqual(data.checks, JSON.parse(firstBody).checks);
      return accept;
    }));
    assert.equal(result.completed, true);
    assert.equal(t.state.reviewRequests, 2);
  });
  console.log('PASS reviewer context overflow retains evidence bindings in a cumulative request');

  await fixture('review-evidence-fields', async ({ r, t, id }) => {
    const evidence = r.evidence.at(-1);
    const requests = [
      { evidence_id: id, field: 'result', offset: 0, length: 6 },
      { evidence_id: id, field: 'result', offset: 0, length: 20 },
      { evidence_id: id, field: 'arguments', offset: 0, length: 25 },
    ];
    let firstBody, inspectedBody, correctedBody;
    const result = await t.finish(argsFor(t, [id]), options((data, _client, _system, body) => {
      if (!firstBody) {
        firstBody = body;
        return { read_requests: [...requests, { ...requests[0] }], reason: 'Inspect specific output and command arguments.' };
      }
      assert.deepEqual(body[0], { role: 'user', content: firstBody });
      assert.deepEqual(data.inspections.map(item => item.request), requests);
      assert.deepEqual(data.inspections.map(item => JSON.parse(item.content).content), [
        evidence.result.slice(0, 6), evidence.result.slice(0, 20), JSON.stringify(evidence.arguments).slice(0, 25),
      ]);
      if (!inspectedBody) {
        inspectedBody = body;
        return '{"accepted":true}';
      }
      assert.deepEqual(body.slice(0, inspectedBody.length), inspectedBody);
      assert.match(JSON.parse(body.at(-1).content).review_recovery, /invalid_assessment/);
    if (!correctedBody) {
      correctedBody = body;
      return '';
    }
    assert.deepEqual(body.slice(0, correctedBody.length), correctedBody);
    assert.equal(body.at(-2).content, 'No assessment was returned.');
      return accept;
    }));
    assert.equal(result.completed, true, result.feedback);
    assert.equal(t.state.reviewRequests, 4);
  });
  console.log('PASS independent review keeps prior evidence and the wire prefix after malformed and empty verdicts');

  for (const roomForShortReply of [true, false]) {
    await fixture('review-continuation-budget-' + roomForShortReply, async ({ r, t, id }) => {
      let requests = 0, initialBody;
      const read = { evidence_id: id, field: 'result', length: 8 };
      const review = options((data, _client, system, body) => {
        if (++requests === 1) {
          initialBody = body;
          const baseBytes = Buffer.byteLength(JSON.stringify({ messages: [
            { role: 'system', content: system }, { role: 'user', content: body },
          ] })) + 512;
          const remaining = r.remainingRequestTokens(true);
          r.request(1, 1).settle(remaining - baseBytes - 16_384 - (roomForShortReply ? 3000 : 1024));
          return { read_requests: [read], reason: 'Inspect the exact recorded output. '.repeat(1500) };
        }
        if (roomForShortReply) {
          assert.deepEqual(body[0], { role: 'user', content: initialBody });
          const reply = JSON.parse(body[1].content);
          assert.deepEqual(reply.read_requests, [read]);
          assert.ok(reply.reason.length < 500);
        } else {
          assert.equal(typeof body, 'string');
        }
        assert.deepEqual(data.inspections.map(item => item.request), [read]);
        assert.equal(JSON.parse(data.inspections[0].content).content, r.evidence.at(-1).result.slice(0, 8));
        return accept;
      });
      assert.equal((await t.finish(argsFor(t, [id]), review)).completed, true);
      assert.equal(requests, 2);
    });
  }
  console.log('PASS a long reviewer reply can be shortened while preserving the dispatched prefix, with a cumulative fallback');

  for (const mode of ['output_limit', 'invalid_json', 'network']) {
    const { r, t } = await fixture('pending-' + mode, async ({ r, t, id }) => {
      let requests = 0;
      const result = await t.finish(argsFor(t, [id]), options((_data, client, _system, body) => {
        requests++;
        if (mode === 'network') throw new Error('Synthetic reviewer connection failure');
        if (mode === 'output_limit') {
          if (requests > 1) assert.equal(typeof body, requests === 2 ? 'object' : 'string',
            'the first truncation keeps the prefix and a repeated truncation uses compact input');
          client.outcome = { status: 'failed', error: { code: 'output_limit' } };
          client.finishReason = 'length';
        }
        return '{"accepted":true';
      }));
      assert.equal(requests, 3); assert.equal(result.settled, true); assert.equal(result.completed, false);
      assert.equal(result.outcome, 'verification_pending'); assert.equal(t.state.status, 'verification_pending');
      assert.match(result.report, /独立审查暂未完成/); assert.ok(t.state.requirements.every(q => !q.verified));
      assert.equal(r.evidence.filter(e => e.name === 'run_command').length, 1);
    });
    assert.equal(r.snapshot().standard.status, 'verification_pending'); assert.equal(r.snapshot().state, 'partial');
    assert.equal(t.state.reviewRecoveries, 2);
  }
  console.log('PASS persistent reviewer truncation, invalid JSON and connection errors stop as verification_pending after three requests');

  await fixture('review-refusal', async ({ t, id }) => {
    let requests = 0;
    const result = await t.finish(argsFor(t, [id]), options((_data, client) => {
      requests++;
      client.outcome = { status: 'failed', error: { code: 'model_refusal' } };
      return accept;
    }));
    assert.equal(requests, 1);
    assert.equal(result.outcome, 'verification_pending');
    assert.equal(result.completed, false);
  });

  await fixture('provider-balance', async ({ t, id }) => {
    let requests = 0;
    const result = await t.finish(argsFor(t, [id]), options((_data, client) => {
      requests++;
      client.outcome = { status: 'failed', error: { code: 'provider_balance' } };
      return '';
    }));
    assert.equal(requests, 1);
    assert.equal(result.outcome, 'verification_pending');
    assert.equal(result.completed, false);
    assert.equal(t.state.reviewRecoveries, 0);
    assert.equal(t.state.reviewError.code, 'provider_balance');
    assert.match(result.report, /恢复可用余额/);
  });

  await fixture('real-defect', async ({ t, id }) => {
    let requests = 0;
    const result = await t.finish(argsFor(t, [id]), options(() => { requests++; return {
      accepted: false, unresolved: ['Missing required alternate-input behavior.'], reason: 'The checker covers only one input.' };
    }));
    assert.equal(result.outcome, 'rejected'); assert.equal(result.settled, false); assert.equal(requests, 1);
    assert.equal(t.state.reviewErrors, 0);
  });
  await fixture('concurrent-change', async ({ t, id, dir }) => {
    const result = await t.finish(argsFor(t, [id]), options(() => {
      fs.writeFileSync(path.join(dir, 'value.json'), '{"answer":43}'); return accept;
    }));
    assert.equal(result.completed, false); assert.match(result.feedback, /changed during review/);
  });
  await fixture('missing-read', async ({ r, t, id }) => {
    let requests = 0, reads = 0;
    const review = options(() => ++requests === 1 ? { read_requests: [{ path: 'value.json', start_line: 1, end_line: 1 }], reason: 'Inspect current bytes.' } : accept);
    review.inspect = async args => { reads++; const result = '[Not executed: independent read approval denied]'; r.recordTool('read_file', args, result, 'denied'); return result; };
    const result = await t.finish(argsFor(t, [id]), review);
    assert.equal(result.outcome, 'needs_evidence'); assert.equal(result.settled, false);
    assert.equal(result.evidence_requests[0].path, 'value.json'); assert.equal(reads, 1); assert.equal(requests, 2);
    assert.equal(t.state.reviewRecoveries, 0);
  });
  console.log('PASS substantive defects, concurrent changes and denied reads retain rejection/evidence outcomes without approval bypass');

  await fixture('exact-file-review-display', async ({ r, t, dir }) => {
    const lines = Array.from({ length: 120 }, (_, index) => `row ${index + 1}: {"value":42,"example":"a\\b"}`);
    fs.writeFileSync(path.join(dir, 'review.txt'), lines.join('\n'));
    const original = await run(r, 'read_file', { path: 'review.txt', start_line: 1, end_line: 100 });
    const originalId = r.evidence.at(-1).id;
    fs.appendFileSync(path.join(dir, 'verify.cjs'), "\nassert.match(fs.readFileSync('review.txt','utf8'),/^row 1: /);");
    await run(r, 'run_command', { command: 'node verify.cjs' });
    const id = r.evidence.at(-1).id;
    const needed = { path: 'review.txt', start_line: 21, end_line: 120 };
    let before, rawFollowup;
    const exact = (shown, raw, source) => {
      const [header, note, ...displayed] = shown.split('\n');
      assert.equal(header, raw.split('\n')[0]);
      assert.match(note, /numbered result remains in task evidence/i);
      assert.deepEqual(displayed, source);
      assert.ok(Buffer.byteLength(shown) + 64 < Buffer.byteLength(raw));
    };
    const review = options((data, _client, _system, body) => {
      if (!before) {
        before = body;
        const evidence = data.evidence.find(item => item.id === originalId);
        exact(evidence.result, original, lines.slice(0, 100));
        assert.equal(evidence.full_record_tool, 'read_task_evidence');
        return { read_requests: [needed], reason: 'Inspect the later lines in the actual artifact.' };
      }
      assert.deepEqual(body[0], { role: 'user', content: before });
      assert.deepEqual(data.inspections.map(item => item.request), [needed]);
      exact(data.inspections[0].content, rawFollowup, lines.slice(20));
      return accept;
    });
    review.inspect = async args => (rawFollowup = await run(r, 'read_file', args));
    const result = await t.finish(argsFor(t, [id, originalId], ['value.json', 'review.txt']), review);
    assert.equal(result.completed, true, result.feedback);
    const followupId = r.evidence.at(-1).id;
    assert.equal(JSON.parse(t.readEvidence({ evidence_id: originalId, field: 'result' })).content, original);
    assert.equal(JSON.parse(t.readEvidence({ evidence_id: followupId, field: 'result' })).content, rawFollowup);
  }, 'Verify the delivered numeric answer and its accompanying report.',
  { executionMode: 'standard', budgetScope: 'task', reviewReserve: 500_000 });
  console.log('PASS budgeted review keeps exact source text and version bindings with an unchanged review prefix and lossless ledger');

  await fixture('shared-review-citations', async ({ r, t, id, dir }) => {
    fs.appendFileSync(path.join(dir, 'value.json'), '\n');
    await run(r, 'run_command', { command: 'node verify.cjs' });
    const current = r.evidence.at(-1).id;
    const args = argsFor(t, [id, current]);
    for (const check of args.checks) check.detail = 'Actual numeric assertion for ' + check.requirement_id;
    args.checks[6].evidence_ids = [current, id];
    args.checks[7].evidence_ids = [];
    const original = structuredClone(args);
    const denied = r.recordTool('run_command', { command: 'node unavailable.cjs' }, 'Denied check', 'denied');
    const invalid = structuredClone(args);
    invalid.checks[3].evidence_ids = [id, current, denied.id];
    const blocked = await t.finish(invalid, options(() => { throw new Error('Denied proof must block dispatch'); }));
    assert.equal(blocked.outcome, 'metadata_error');
    assert.equal(t.state.reviewRequests, 0);

    let requests = 0;
    const review = options(data => {
      requests++;
      assert.match(data.check_reference_rule, /same_evidence_as.*current_evidence_ids.*historical_evidence_ids/);
      assert.equal(data.checks.length, args.checks.length);
      assert.ok(data.failed_or_denied_history.some(item => item.id === denied.id && item.status === 'denied'));
      const rows = data.checks.map(({ same_evidence_as, ...row }, index) => {
        const expected = args.checks[index];
        assert.equal(row.id, expected.requirement_id);
        assert.equal(row.detail, expected.detail);
        assert.equal(row.constraint_audit, index === 7);
        const source = same_evidence_as ? data.checks.find(item => item.id === same_evidence_as) : row;
        assert.equal(same_evidence_as, index > 0 && index < 6 ? 'r1' : undefined);
        assert.deepEqual(source.evidence_ids, expected.evidence_ids);
        assert.deepEqual(source.current_evidence_ids, index === 7 ? [] : [current]);
        assert.deepEqual(source.historical_evidence_ids, index === 7 ? [] : [id]);
        return { ...row, evidence_ids: source.evidence_ids, current_evidence_ids: source.current_evidence_ids,
          historical_evidence_ids: source.historical_evidence_ids };
      });
      assert.deepEqual(reviewCheckPayload(rows.slice(0, 2)), { checks: rows.slice(0, 2) });
      assert.deepEqual(reviewCheckPayload(rows.slice(0, 4)), { checks: rows.slice(0, 4) }, 'small net savings retain full rows');
      const mixed = [...rows, { ...rows[0], id: 'r9', current_evidence_ids: [id], historical_evidence_ids: [current] }];
      assert.deepEqual(reviewCheckPayload(mixed).checks.at(-1), mixed.at(-1), 'freshness is part of the key');
      return requests === 1 ? { accepted: false, unresolved: ['Review r3 independently.'], reason: 'r3 still needs review.' } : accept;
    });
    const rejected = await t.finish(args, review);
    assert.equal(rejected.outcome, 'rejected', rejected.feedback);
    assert.equal((await t.finish(args, review)).completed, true);
    assert.equal(requests, 2);
    assert.deepEqual(args, original);
    assert.ok(t.state.requirements.slice(0, 7).every(item => item.evidence_ids.length === 1 && item.evidence_ids[0] === current));
  }, [...Array.from({ length: 7 }, (_, i) => 'Verify the numeric answer for case ' + (i + 1) + '.'),
    'Do not use online solutions.'].join('\n\n'), { executionMode: 'standard', budgetScope: 'task', reviewReserve: 500_000 });
  console.log('PASS repeated citations retain per-requirement details, exact order, freshness, denials and independent verdicts');

  await fixture('review-project-script-evidence', async ({ r, t, dir }) => {
    const filename = path.join(dir, 'package.json');
    const source = '{\n  "scripts": {\n    "test": "node verify.cjs"\n  }\n}\n';
    fs.writeFileSync(filename, source);
    const excerpt = await run(r, 'read_file', { path: 'package.json', ranges: [[2, 4]] });
    const manifestId = r.evidence.at(-1).id;
    await run(r, 'run_command', { command: 'npm test' });
    const command = r.evidence.at(-1);
    assert.equal(command.status, 'completed', command.result);
    const expected = { evidence_id: manifestId, sha256: createHash('sha256').update(source).digest('hex'),
      cited_command_evidence_ids: [command.id], result: excerpt };
    const reject = { accepted: false, unresolved: ['The fixture cannot establish all requested outcomes.'], reason: 'Inspect the supplied evidence.' };
    let compared = 0;
    const args = argsFor(t, [command.id]);
    await t.finish(args, options(data => { compared++; assert.deepEqual(data.project_script_evidence, expected); return reject; }));
    fs.appendFileSync(filename, ' ');
    await t.finish(args, options(data => { compared++; assert.equal(data.project_script_evidence, undefined); return reject; }));
    assert.equal(compared, 2);
  }, 'Verify the delivered answer with the project checks.',
  { executionMode: 'standard', budgetScope: 'task', reviewReserve: 500_000 });
  console.log('PASS observed manifest excerpts attach only to cited checks that captured their exact version');

  await fixture('snapshot-read-range', async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const workspace = JSON.parse(await control('create_check_workspace', {}));
    const checker = fs.readFileSync(path.join(dir, 'verify.cjs'), 'utf8')
      .replace("'value.json'", JSON.stringify(path.join(dir, 'value.json')));
    const source = checker + '\n// ' + 'x'.repeat(49_100);
    fs.writeFileSync(path.join(workspace.path, 'verify.cjs'), source);
    fs.writeFileSync(path.join(workspace.path, 'notes.txt'), 'Fixture notes.');
    await control('run_task_check', { workspace_id: workspace.workspace_id, command: 'node verify.cjs', input_paths: ['value.json'] });
    const evidence = r.evidence.at(-1);
    assert.equal(evidence.status, 'completed');
    const description = t.checks.describe(evidence.id);
    assert.equal(description.checker_source, null, 'the reviewer needs snapshot pages for this checker');
    assert.deepEqual(description.checker_file, { path: 'verify.cjs', sha256: createHash('sha256').update(source).digest('hex'), total_characters: source.length });
    const checkId = description.check_id;
    const read = (offset, path = 'verify.cjs') => ({ check_id: checkId, path, offset });
    for (const [readBatches, expected] of [
      [[[read(source.length + 1)]], false],
      [[[read(0, 'notes.txt')]], false],
      [[[read(0)]], false],
      [[[read(12_000), read(0), read(36_000), read(24_000)], [read(48_000)]], true],
    ]) {
      let turn = 0;
      const result = await t.finish(argsFor(t, [evidence.id]), options(data => {
        assert.equal(data.checker_snapshots, undefined);
        if (turn < readBatches.length) return { read_requests: readBatches[turn++], reason: 'Inspect the checker source.' };
        assert.deepEqual(data.inspections.map(item => JSON.parse(item.content).content), readBatches.flat().map(request =>
          request.path === 'notes.txt' ? 'Fixture notes.' : source.slice(request.offset, request.offset + 12_000)));
        return { ...accept, scope_assessments: [{ check_id: checkId, dependencies_complete: true, reason: 'The oracle uses only the declared input.' }] };
      }));
      assert.equal(result.completed, expected);
      if (!expected) assert.match(result.feedback, /test-code coverage/);
    }
  });
  console.log('PASS scope review requires complete snapshot pages from the actual checker source');

  await fixture('snapshot-prefill', async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const workspace = JSON.parse(await control('create_check_workspace', {}));
    const checker = path.join(workspace.path, 'verify.cjs');
    const source = `const fs=require('node:fs'),assert=require('node:assert/strict');\n` +
      `const input=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'value.json'))},'utf8'));\n` +
      `assert.equal(input.answer,42);\n// ${'recorded fixture '.repeat(1600)}\n`;
    fs.writeFileSync(checker, source);
    await control('run_task_check', { workspace_id: workspace.workspace_id, command: 'node verify.cjs', input_paths: ['value.json'] });
    const evidence = r.evidence.at(-1);
    const binding = t.checks.describe(evidence.id);
    assert.equal(evidence.status, 'completed');
    assert.equal(binding.checker_source, null);
    // Mutate the live copy to show that the reviewer receives the captured executed version.
    fs.writeFileSync(checker, 'throw new Error("different revision");\n');
    let requests = 0;
    const result = await t.finish(argsFor(t, [evidence.id]), options((data, _client, system) => {
      requests++;
      assert.equal(data.inspections.length, 0);
      assert.deepEqual(data.scope_assessments_required, [binding.check_id]);
      assert.equal(data.checker_snapshots.length, 1);
      const [snapshot] = data.checker_snapshots;
      assert.equal(snapshot.sha256, binding.checker_file.sha256);
      assert.equal(snapshot.path, 'verify.cjs');
      assert.equal(snapshot.text, source);
      assert.equal(snapshot.complete, true);
      assert.match(system, /exercise the affected runtime path/i);
      return { ...accept, scope_assessments: [{ check_id: binding.check_id, dependencies_complete: true,
        reason: 'The captured checker reads only the bound numeric input.' }] };
    }));
    assert.equal(result.completed, true, result.feedback);
    assert.equal(requests, 1);
  });
  console.log('PASS the first review receives the complete immutable checker when it fits');

  await fixture('generated-output-snapshot', async ({ r, t }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const workspace = JSON.parse(await control('create_check_workspace', { case_names: ['clean', 'changed', 'removed'] }));
    const checker = path.join(workspace.path, 'verify.cjs');
    await run(r, 'write_file', { path: checker, content: `
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.equal(fs.readFileSync('fixture.txt', 'utf8'), 'original');
fs.writeFileSync('artifact.bin', Buffer.alloc(4_000_001));
if (process.argv[2] === 'changed') fs.writeFileSync('fixture.txt', 'modified');
if (process.argv[2] === 'removed') fs.unlinkSync('fixture.txt');
console.log('ACTUAL BUILD PASSED');
` });
    for (const item of workspace.cases) {
      await run(r, 'write_file', { path: path.join(item.path, 'fixture.txt'), content: 'original' });
      const result = await control('run_task_check', { workspace_id: item.workspace_id,
        command: `node ../verify.cjs ${item.name}`, input_paths: ['value.json', checker], independent: true });
      const entry = r.evidence.at(-1);
      const check = JSON.parse(result.slice(result.indexOf('{')));
      assert.equal(fs.statSync(path.join(item.path, 'artifact.bin')).size, 4_000_001);
      if (item.name === 'clean') {
        assert.equal(entry.status, 'completed', result);
        assert.equal(check.inputs_stable, true);
        assert.equal(t.checks.proof(entry.id).current, true);
        const snapshot = JSON.parse(t.readEvidence({ check_id: check.check_id }));
        assert.ok(snapshot.files.some(file => file.path === 'fixture.txt'));
        assert.ok(snapshot.files.every(file => file.path !== 'artifact.bin'));
      } else {
        assert.equal(entry.status, 'failed', result);
        assert.equal(check.inputs_stable, false);
        assert.match(check.input_issues.join(' '), /Workspace inputs changed:.*fixture\.txt/);
        assert.equal(t.checks.proof(entry.id).current, false);
      }
    }
  });
  console.log('PASS generated outputs can exceed the snapshot limit while changed or removed original inputs invalidate proof');

  await fixture('shared-inline-checker', async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const files = ['value.json', 'alternate.json', 'other.json'];
    const workspace = JSON.parse(await control('create_check_workspace', { case_names: ['main', 'alternate', 'other', 'bad'] }));
    for (const file of [...files.slice(1), 'bad.json']) {
      fs.writeFileSync(path.join(dir, file), JSON.stringify({ answer: file === 'bad.json' ? 43 : 42 }));
      await run(r, 'read_file', { path: file });
    }
    const script = `const assert = require('node:assert/strict');\nassert.equal(require('../' + process.argv[2]).answer, 42);\n` +
      `// ${'shared source fixture '.repeat(280)}\n`;
    const checker = path.join(workspace.path, 'verify.cjs');
    await run(r, 'write_file', { path: checker, content: script });
    const checks = [];
    for (const [index, file] of [...files, 'bad.json'].entries()) {
      const args = { workspace_id: workspace.cases[index].workspace_id, command: `node ../verify.cjs ${file}`,
        input_paths: [index === 1 ? file : path.join(dir, file), checker], independent: true };
      await control('run_task_check', args);
      const entry = r.evidence.at(-1);
      assert.equal(entry.status, file === 'bad.json' ? 'failed' : 'completed');
      checks.push({ entry, binding: t.checks.describe(entry.id) });
    }
    const failed = checks.pop().entry;
    const denied = r.recordTool('run_task_check', checks[0].entry.arguments, '[Not executed: approval denied]', 'denied');
    const ids = checks.map(({ entry }) => entry.id);
    const deniedOperation = r.evidence.indexOf(denied) + 1;
    assert.equal(new Set(checks.map(({ binding }) => binding.check_id)).size, files.length);
    for (const entry of [...checks.map(({ entry }) => entry), failed, denied]) {
      const record = JSON.parse(t.readEvidence({ evidence_id: entry.id })).content;
      assert.deepEqual(JSON.parse(record), entry);
    }
    let requests = 0;
    const result = await t.finish(argsFor(t, ids), options((data, _client, _system, body) => {
      requests++;
      assert.equal(data.review_phase, 'complete', 'repeated source alone must not create focused reviews');
      assert.equal(data.operation_audit, undefined);
      assert.deepEqual(data.operation_index[deniedOperation - 1], ['run_task_check', 'denied']);
      assert.equal(data.cited_operation_arguments, undefined);
      assert.deepEqual(data.scope_assessments_required, checks.map(({ binding }) => binding.check_id));
      const [snapshot] = data.checker_snapshots;
      assert.equal(data.checker_snapshots.length, 1);
      assert.deepEqual(snapshot, checks[0].binding.checker_source);
      assert.deepEqual(data.shared_check_inputs, [[checker, checks[0].binding.inputs[checker]]]);
      if (requests === 1) {
        assert.equal(body.split('node:assert/strict').length, 2, 'the full checker appears once in the request');
      }
      for (const [index, { entry, binding }] of checks.entries()) {
        const sent = data.evidence.find(evidence => evidence.id === entry.id);
        const { inputs, shared_input_refs: refs, ...sentBinding } = sent.freshness.binding;
        assert.deepEqual(refs, [1]);
        assert.deepEqual({ ...sentBinding, inputs: { ...inputs, ...Object.fromEntries(refs.map(id => data.shared_check_inputs[id - 1])) } },
          { ...binding, checker_source: null });
        assert.equal(sent.freshness.binding.independent_execution_requested, true);
        assert.deepEqual(JSON.parse(sent.arguments), index === 1 ? { input_paths: [files[1], checker] } : {});
        const { check_id, snapshot_id, declared_dependencies, ...remainingResult } = JSON.parse(entry.result);
        assert.deepEqual(JSON.parse(sent.result), remainingResult);
        assert.equal(sent.full_record_tool, 'read_task_evidence');
      }
      assert.ok(data.failed_or_denied_history.some(e => e.id === failed.id && e.status === 'failed' && e.result.startsWith('[Error: Check failed')));
      assert.ok(data.failed_or_denied_history.some(e => e.id === denied.id && e.status === 'denied' && e.result === denied.result));
      if (requests === 1) {
        return { read_requests: [{ operation: deniedOperation, field: 'arguments' }], reason: 'Inspect the exact denied check.' };
      }
      const inspection = JSON.parse(data.inspections[0].content);
      assert.equal(inspection.id, denied.id);
      assert.deepEqual(JSON.parse(inspection.content), denied.arguments);
      return { ...accept, scope_assessments: checks.map(({ binding }) => ({ check_id: binding.check_id,
        dependencies_complete: true, reason: 'The captured command selects its own bound input.' })) };
    }));
    assert.equal(result.completed, true, result.feedback);
    assert.equal(requests, 2);
  }, undefined, { executionMode: 'standard', reviewReserve: 500_000 });
  console.log('PASS one shared checker copy covers distinct independent executions with exact ledger records and unsuccessful history');

  await fixture('paired-inputs', async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const files = ['value.json', 'b.json', 'c.json', 'd.json', 'e.json', 'f.json'].map(file => path.join(dir, file));
    for (const file of files) await run(r, 'write_file', { path: file, content: '{"answer":42}' });
    const workspace = JSON.parse(await control('create_check_workspace', { case_names: ['one', 'two'] }));
    const checker = path.join(workspace.path, 'verify.cjs');
    await run(r, 'write_file', { path: checker, content:
      "const assert=require('node:assert/strict');for(const file of " + JSON.stringify(files) +
      ") assert.equal(require(file).answer,42); console.log('paired pass');" });
    // Project script receipts are fixture data. Each scoped checker runs for real.
    for (const command of ['npm run build', 'npm test']) r.recordTool('run_command', { command }, 'passed', 'completed');
    t.workspaceProgressNotice();
    assert.match(t.workingBudgetNotice(), /successful checks match/);
    const ids = [];
    for (const item of workspace.cases) {
      await control('run_task_check', { workspace_id: item.workspace_id, command: 'node ../verify.cjs',
        requirement_ids: ['r1'], input_paths: [...files, checker], independent: true });
      const entry = r.evidence.at(-1);
      assert.equal(entry.status, 'completed', entry.result);
      ids.push(entry.id);
      const progress = JSON.parse(t.workspaceProgressNotice().split('\n').at(-1));
      assert.deepEqual(progress.scoped_check, { evidence_id: entry.id, requirement_ids: ['r1'] });
      assert.equal(t.workspaceProgressNotice(), undefined);
    }
    const result = await t.finish(argsFor(t, ids), options(data => {
      assert.equal(data.shared_check_inputs.length, files.length + 1);
      const checks = ids.map(id => {
        const bound = t.checks.describe(id);
        const { inputs, shared_input_refs: refs, ...wire } = data.evidence.find(e => e.id === id).freshness.binding;
        assert.deepEqual({ ...wire, inputs: { ...inputs, ...Object.fromEntries(refs.map(i => data.shared_check_inputs[i - 1])) } },
          { ...bound, checker_source: null });
        return bound.check_id;
      });
      assert.equal(new Set(checks).size, 2);
      assert.deepEqual(data.scope_assessments_required, checks);
      return { ...accept, scope_assessments: checks.map(check_id => ({ check_id, dependencies_complete: true,
        reason: 'The real checker reads every listed JSON file and verifies its value.' })) };
    }));
    assert.equal(result.completed, true, result.feedback);
  }, undefined, { executionMode: 'standard', reviewReserve: 500_000, budgetScope: 'task' });
  console.log('PASS two independent scoped checks retain distinct proofs with one copy of their shared dependency versions');

  for (const paged of [false, true]) await fixture('shared-checker-snapshot-' + paged, async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args,
      () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const workspace = JSON.parse(await control('create_check_workspace', {}));
    const checker = path.join(workspace.path, 'verify.cjs');
    fs.writeFileSync(path.join(dir, 'alternate.json'), '{"answer":42}');
    await run(r, 'read_file', { path: 'alternate.json' });
    const source = `const fs=require('node:fs'),assert=require('node:assert/strict'),path=require('node:path');\n` +
      `const input=path.join(${JSON.stringify(dir)},process.argv[2]);\n` +
      `assert.equal(JSON.parse(fs.readFileSync(input,'utf8')).answer,42);\n// ${'recorded fixture '.repeat(paged ? 2600 : 1600)}\n`;
    const runCheck = async (file) => {
      await control('run_task_check', { workspace_id: workspace.workspace_id, command: `node verify.cjs ${file}`, input_paths: [file] });
      const evidence = r.evidence.at(-1);
      assert.equal(evidence.status, 'completed');
      const binding = t.checks.describe(evidence.id);
      assert.equal(binding.checker_source, null);
      return { evidenceId: evidence.id, binding };
    };
    fs.writeFileSync(checker, source);
    const first = await runCheck('value.json');
    const second = await runCheck('alternate.json');
    const ids = [first.binding.check_id, second.binding.check_id];
    const args = argsFor(t, [first.evidenceId, second.evidenceId]);
    const assessments = ids.map(check_id => ({ check_id, dependencies_complete: true, reason: 'The command selects its own bound input.' }));
    const page = (check_id, offset) => ({ check_id, path: 'verify.cjs', offset });
    const offsets = [0, 12_000, 24_000, 36_000];

    for (const omitSecond of [true, false]) {
      let turn = 0;
      const result = await t.finish(args, options(data => {
        assert.deepEqual(data.scope_assessments_required, ids);
        for (const { evidenceId, binding } of [first, second]) {
          const { command, inputs, checker_file } = data.evidence.find(e => e.id === evidenceId).freshness.binding;
          assert.equal(command, binding.command);
          assert.deepEqual(inputs, binding.inputs);
          assert.equal(checker_file.sha256, first.binding.checker_file.sha256);
        }
        if (paged) {
          assert.equal(data.checker_snapshots, undefined);
          if (turn++ === 0) return { read_requests: [page(ids[0], 0), page(ids[1], 0), page(ids[0], 12_000)], reason: 'Read exact source pages.' };
          if (turn === 2) return { read_requests: offsets.slice(2).map(offset => page(ids[1], offset)), reason: 'Read the remaining shared source.' };
          const inspected = data.inspections.map(item => JSON.parse(item.content));
          assert.equal(inspected[1].same_source_as_check_id, ids[0]);
          assert.equal(inspected[1].content, undefined);
          assert.equal(inspected.filter(p => p.content !== undefined).map(p => p.content).join(''), source);
        } else {
          assert.equal(data.checker_snapshots.length, 1);
          const [snapshot] = data.checker_snapshots;
          assert.equal(snapshot.sha256, first.binding.checker_file.sha256);
          assert.ok(ids.every(id => !JSON.stringify(snapshot).includes(id)));
          assert.equal(snapshot.text, source);
        }
        return { ...accept, scope_assessments: omitSecond ? assessments.slice(0, 1) : assessments };
      }));
      assert.equal(result.outcome, omitSecond ? 'verification_pending' : 'accepted', result.feedback);
      assert.equal(result.completed, !omitSecond);
    }

    const changedSource = source.replace('answer,42', 'answer,41 + 1');
    fs.writeFileSync(checker, changedSource);
    const changed = await runCheck('alternate.json');
    assert.notEqual(first.binding.checker_file.sha256, changed.binding.checker_file.sha256);
    const differentVersions = await t.finish(argsFor(t, [first.evidenceId, changed.evidenceId]), options(data => {
      assert.deepEqual(data.scope_assessments_required, [ids[0], changed.binding.check_id]);
      if (paged) {
        assert.equal(data.checker_snapshots, undefined);
        if (!data.inspections.length) return { read_requests: offsets.map(offset => page(ids[0], offset)), reason: 'Read the original source.' };
        assert.equal(data.inspections.map(item => JSON.parse(item.content).content).join(''), source);
      } else {
        const [snapshot] = data.checker_snapshots;
        assert.equal(data.checker_snapshots.length, 1);
        assert.ok([source, changedSource].includes(snapshot.text));
        assert.equal(snapshot.sha256, createHash('sha256').update(snapshot.text).digest('hex'));
      }
      return { ...accept, scope_assessments: [assessments[0], { ...assessments[1], check_id: changed.binding.check_id }] };
    }));
    assert.equal(differentVersions.completed, false);
    assert.match(differentVersions.feedback, /test-code coverage/);

    if (!paged) {
      const repeat = await runCheck('alternate.json');
      assert.equal(repeat.binding.checker_file.sha256, changed.binding.checker_file.sha256);
      const candidatePrefix = async (check, report) => {
        let prefix;
        const candidate = { ...argsFor(t, [check.evidenceId]), report };
        const result = await t.finish(candidate, options((data, _client, _system, body) => {
          prefix = body.slice(0, body.indexOf(',"operation_audit":'));
          assert.match(prefix, /checker_snapshots/);
          assert.deepEqual(data.scope_assessments_required, [check.binding.check_id]);
          return { ...accept, scope_assessments: [{ ...assessments[1], check_id: check.binding.check_id }] };
        }));
        assert.equal(result.completed, true, result.feedback);
        return prefix;
      };
      assert.notEqual(repeat.binding.check_id, changed.binding.check_id);
      assert.equal(await candidatePrefix(changed, 'First candidate report.'), await candidatePrefix(repeat, 'Revised report.'),
        'a revised candidate can reuse the full checker even when the check ID and audit change');
    }
  });
  console.log('PASS whole and paged checker snapshots share identical source while each check requires its own scope and source version');

  await fixture('metadata', async ({ r, t, id }) => {
    const setup = r.recordTool('create_check_workspace', {}, '[Error: EPERM: setup only]', 'failed');
    const lookup = r.recordTool('read_task_evidence', { evidence_id: id, offset: 0 }, '{}', 'completed');
    const args = argsFor(t, [id, id, setup.id, lookup.id]);
    args.checks.push({ ...args.checks[0], detail: 'Additional result for the same original requirement.', evidence_ids: [id] });
    const result = await t.finish(args, options(data => {
      assert.equal(data.checks.length, 1); assert.deepEqual(data.checks[0].evidence_ids, [id]);
      assert.ok(data.failed_or_denied_history.some(e => e.id === setup.id));
      assert.deepEqual(data.excluded_positive_evidence.map(e => e.evidence_id), [setup.id, lookup.id]);
      return accept;
    }));
    assert.equal(result.completed, true); assert.ok(t.state.metadataNormalizations >= 3);
    assert.ok(r.evidence.some(e => e.id === setup.id && e.status === 'failed'));
    assert.ok(r.evidence.some(e => e.id === lookup.id && e.status === 'completed'));
    const lookupOnly = await t.finish(argsFor(t, [lookup.id]), options(() => {
      throw new Error('A retrieval without actual proof must fail before review');
    }));
    assert.equal(lookupOnly.outcome, 'metadata_error');
  });
  for (const mode of ['unknown', 'denied', 'unresolved-test']) {
    await fixture('invalid-proof-' + mode, async ({ r, t, id }) => {
      const invalid = mode === 'unknown' ? 'unknown-evidence' : r.recordTool('run_command', { command: 'node failing-check.cjs' },
        '[Error: unresolved regression]', mode === 'denied' ? 'denied' : 'failed').id;
      const result = await t.finish(argsFor(t, [id, invalid]), options(() => { throw new Error('Invalid proof must fail before model dispatch'); }));
      assert.equal(result.completed, false); assert.equal(result.outcome, 'metadata_error'); assert.equal(t.state.reviewRequests, 0);
    });
  }
  await fixture('superseded-test', async ({ r, t, dir }) => {
    fs.writeFileSync(path.join(dir, 'value.json'), '{"answer":43}');
    await run(r, 'run_command', { command: 'node verify.cjs' }); const failed = r.evidence.at(-1).id;
    assert.equal(r.evidence.at(-1).status, 'failed');
    fs.writeFileSync(path.join(dir, 'value.json'), '{"answer":42}');
    await run(r, 'read_file', { path: 'value.json' });
    await run(r, 'run_command', { command: 'node verify.cjs' }); const passed = r.evidence.at(-1).id;
    const result = await t.finish(argsFor(t, [failed, passed]), options(data => {
      assert.deepEqual(data.checks[0].evidence_ids, [passed]);
      assert.equal(data.excluded_positive_evidence[0].superseded_by, passed); return accept;
    })); assert.equal(result.completed, true);
  });
  console.log('PASS duplicate requirement/ID normalization and resolved setup/test history preserve the full ledger; unknown, denied and unresolved failures still block');

  const session = path.join(root, 'wrong-session-root'), project = path.join(root, 'actual-project');
  fs.mkdirSync(session); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'package.json'), '{"name":"local-fixture"}');
  const wr = new TaskRuntime({ cwd: session, request: 'Verify the actual project.' }); runtimes.push(wr); const wt = new StandardTask(wr);
  await wr.run(async () => {
    await run(wr, 'read_file', { path: path.join(project, 'package.json') });
    const args = { label: 'actual-project' }, preview = wt.approvalArguments('create_check_workspace', args);
    assert.equal(path.dirname(preview.path), fs.realpathSync(project));
    assert.equal(assessToolCall('create_check_workspace', preview, session).level, 'high');
    const created = JSON.parse(await wt.controlTool('create_check_workspace', args, async () => { throw new Error('No command should run'); }));
    assert.equal(created.path, preview.path); assert.equal(created.project_root, fs.realpathSync(project));
    assert.ok(!fs.readdirSync(session).some(p => p.startsWith('.neutrino-check-')));
    const checker = path.join(created.path, 'verify.js');
    await run(wr, 'write_file', { path: checker, content: 'console.log("actual project");' });
    const check = { workspace_id: created.workspace_id, command: 'node verify.js', input_paths: ['verify.js'] };
    const wrappedCheck = wt.approvalArguments('run_task_check', check);
    assert.match(wrappedCheck.command, /^cd '.+' && node verify\.js$/);
    wt.validateApproval('run_task_check', wrappedCheck);
    assert.equal(wt.checks.validateCheck(wrappedCheck).resolvedInputs.get('verify.js'), checker);
    const originalMkdir = fs.mkdirSync;
    try {
      fs.mkdirSync = (directory, ...rest) => {
        if (path.dirname(String(directory)) === session && path.basename(String(directory)).startsWith('.neutrino-check-')) {
          const error = new Error('synthetic permission failure'); error.code = 'EPERM'; throw error;
        }
        return originalMkdir(directory, ...rest);
      };
      await assert.rejects(() => wt.controlTool('create_check_workspace', { project_root: session }, async () => ''), /not writable.*project_root/);
    } finally { fs.mkdirSync = originalMkdir; }
  }); wr.finish('partial');
  const confined = new TaskRuntime({ cwd: session, request: 'Work only inside the current workspace.' }); runtimes.push(confined);
  const confinedTask = new StandardTask(confined);
  await confined.run(async () => {
    await assert.rejects(() => confinedTask.controlTool('create_check_workspace', { project_root: project }, async () => ''), /outside the explicitly confined workspace/);
  }); confined.finish('partial');
  console.log('PASS actual project root is visible to approval and used exactly; EPERM is actionable and confinement still prevents external writes');

  for (const permanent of [false, true]) {
    await fixture('omitted-scope-' + permanent, async ({ r, t, dir }) => {
      const control = (name, args) => r.tool(name, args, () => t.controlTool(name, args,
        (command, cwd) => executeTool('run_command', { command }, cwd)));
      const workspace = JSON.parse(await control('create_check_workspace', {}));
      const script = `const fs=require('node:fs'),assert=require('node:assert/strict');assert.equal(JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'value.json'))},'utf8')).answer,42);console.log('SCOPE ORACLE PASSED');`;
      await run(r, 'write_file', { path: path.join(workspace.path, 'verify.cjs'), content: script });
      await control('run_task_check', { workspace_id: workspace.workspace_id, command: 'node verify.cjs', input_paths: ['value.json'] });
      const id = r.evidence.at(-1).id, before = r.evidence.length;
      let requests = 0, initialSystem, initialBody;
      const result = await t.finish(argsFor(t, [id]), options((data, _client, system, body) => {
        requests++;
        const binding = data.evidence.find(e => e.id === id).freshness.binding;
        if (requests === 1) {
          initialSystem = system;
          initialBody = body;
        } else {
          assert.equal(system, initialSystem);
          assert.deepEqual(body[0], { role: 'user', content: initialBody }, 'protocol correction reuses the full candidate and audit prefix');
          assert.match(data.review_recovery, /omitted the required dependency scope assessment/);
        }
        return permanent || requests === 1 ? accept : { ...accept, scope_assessments: [{ check_id: binding.check_id,
          dependencies_complete: true, reason: 'The checker reads only its captured script and bound JSON file.' }] };
      }));
      assert.equal(requests, permanent ? 3 : 2); assert.equal(result.completed, !permanent);
      assert.equal(result.outcome, permanent ? 'verification_pending' : 'accepted');
      assert.equal(r.evidence.length, before); assert.equal(t.state.completionAttempts, 1);
    });
  }
  await fixture('omitted-coverage', async ({ r, t, dir, id }) => {
    fs.writeFileSync(path.join(dir, 'output.json'), '{"status":"current"}');
    await run(r, 'read_file', { path: 'output.json' });
    fs.writeFileSync(path.join(dir, 'final-check.cjs'), "const assert=require('node:assert/strict');assert.equal(require('./value.json').answer,42);assert.equal(require('./output.json').status,'current');console.log('FINAL ORACLE PASSED');");
    await run(r, 'run_command', { command: 'node final-check.cjs' });
    const args = argsFor(t, [r.evidence.at(-1).id], ['value.json', 'output.json']);
    args.checks[0].evidence_ids = [id];
    let requests = 0;
    const result = await t.finish(args, options(data => {
      requests++; assert.deepEqual(data.coverage_gaps_requiring_independent_assessment, ['r1']);
      if (requests === 1) return accept;
      assert.match(data.review_recovery, /omitted the required coverage assessment for r1/);
      return { ...accept, coverage_assessments: [{ requirement_id: 'r1', coverage_complete: true, evidence_ids: [id],
        dependencies_complete: true, input_paths: ['value.json'], reason: 'The captured checker depends only on the unchanged numeric answer.' }] };
    }));
    assert.equal(requests, 2); assert.equal(result.completed, true); assert.equal(t.state.completionAttempts, 1);
  }, 'Verify the delivered numeric answer.\n\nVerify the current output.');
  console.log('PASS omitted dependency/coverage assessments recover inside review; persistently incomplete verdicts cannot accept or trigger actor repairs');

  const one = [{ id: 'r1', text: 'Verify the complete compound requirement and every dependency.' }];
  const partitions = standardReviewGroups(one, [{ id: 'r1', evidence_ids: ['a', 'b', 'c', 'd'] }],
    ['a', 'b', 'c', 'd'].map(id => ({ id, arguments: '{}', result: 'x'.repeat(7000) })));
  assert.equal(partitions.length, 2); assert.ok(partitions.every(g => g.evidence_partition && g.requirement_ids[0] === 'r1'));
  assert.deepEqual(new Set(partitions.flatMap(g => g.evidence_ids)), new Set(['a', 'b', 'c', 'd']));

  await fixture('focused-cache', async ({ r, t, dir }) => {
    const control = (name, args) => r.tool(name, args, () => t.controlTool(name, args, (command, cwd) => executeTool('run_command', { command }, cwd)));
    const w = JSON.parse(await control('create_check_workspace', {}));
    const script = `const fs=require('node:fs'),assert=require('node:assert/strict');assert.equal(JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'value.json'))},'utf8')).answer,42);console.log('SCOPED ORACLE PASSED '+ 'actual assertion '.repeat(350));`;
    await run(r, 'write_file', { path: path.join(w.path, 'verify.cjs'), content: script });
    const ids = [];
    for (let i = 0; i < 4; i++) {
      await control('run_task_check', { workspace_id: w.workspace_id, command: 'node verify.cjs ' + i, input_paths: ['value.json'], independent: true });
      assert.equal(r.evidence.at(-1).status, 'completed'); ids.push(r.evidence.at(-1).id);
    }
    let globalPass = false, globals = 0, focused = 0;
    const review = options(data => {
      if (data.review_phase === 'global') {
        globals++; assert.equal(data.original_request, r.originalRequest);
        assert.equal(data.independent_group_results.length, 2);
        return globalPass ? accept : { accepted: false, unresolved: ['Global coverage still needs assessment.'], reason: 'Positive partial evidence alone does not finish the task.' };
      }
      focused++; assert.equal(data.review_phase, 'focused'); assert.equal(data.checks[0].coverage_scope, 'partial_evidence_only');
      assert.deepEqual(new Set(data.checks[0].evidence_ids), new Set(data.evidence.map(e => e.id)));
      return { ...accept, scope_assessments: data.evidence.map(e => ({ check_id: e.freshness.binding.check_id,
        dependencies_complete: true, reason: 'The checker reads only its bound JSON input and captured script.' })) };
    });
    const args = argsFor(t, ids);
    assert.equal((await t.finish(args, review)).completed, false); assert.equal(focused, 2); assert.equal(globals, 1);
    globalPass = true;
    assert.equal((await t.finish(args, review)).completed, true); assert.equal(focused, 2); assert.equal(globals, 2);
    assert.equal(t.state.reviewCacheHits, 2); assert.equal(r.evidence.filter(e => e.name === 'run_task_check').length, 4);
    fs.writeFileSync(path.join(dir, 'value.json'), '{"answer":43}');
    const stale = await t.finish(args, review); assert.equal(stale.completed, false); assert.match(stale.feedback, /predates/);
  });
  console.log('PASS one large requirement partitions by evidence; unchanged scoped assessments reuse safely, global review stays fresh and changed inputs fail closed');

  // Exercise the persisted objective supplied by the task controller, including a restart.
  const journal = path.join(root, 'continuation-journal');
  const first = new TaskRuntime({ cwd: root, request: 'Implement the original feature.\n\nKeep all private data out of the artifacts.', journalDir: journal }); runtimes.push(first);
  new StandardTask(first); first.finish('partial'); const previous = first.snapshot();
  const next = new TaskRuntime({ cwd: root, request: '继续', previousTask: previous, journalDir: journal }); runtimes.push(next);
  const continued = new StandardTask(next);
  assert.equal(next.originalRequest, previous.spec.objective); assert.equal(continued.state.requirements.length, 2);
  assert.ok(continued.state.requirements.every(q => q.text !== '继续')); next.finish('partial');
  assert.equal(network, 0);
  console.log('PASS continued/restarted review retains the persisted full objective and constraints');
  console.log('STANDARD REVIEW ERROR REGRESSION PASSED; external requests=0');
} finally {
  for (const runtime of runtimes) { try { runtime.finish('partial'); } catch {} }
  globalThis.fetch = oldFetch;
  const relative = path.relative(process.cwd(), root);
  assert.ok(relative.startsWith('tmp-standard-review-errors-') && !relative.includes(path.sep));
  fs.rmSync(root, { recursive: true, force: true });
}
