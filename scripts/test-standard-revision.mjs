// P0-P4 regression: actual files/commands and independent local oracles; no live provider.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { standardReviewPayload } from "./standard-fixture.mjs";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "neutrino-standard-revision-"));
process.env.NEUTRINO_HOME = path.join(root, "home");
process.env.NEUTRINO_PLUGIN_HOME = path.join(root, "plugins");
process.env.NEUTRINO_PLAN = "off";
const oldHome = os.homedir, oldFetch = globalThis.fetch;
os.homedir = () => root;
globalThis.fetch = async () => { throw new Error("No external provider is authorized for local regressions"); };
const { TaskRuntime } = await import("../dist/llm/runtime.js");
const { StandardTask, requirementInventory } = await import("../dist/llm/standard.js");
const { executeTool, getToolDefinitions } = await import("../dist/llm/tools.js");
const { assessToolCall } = await import("../dist/llm/risk.js");
const { prepareContext, inputTokenBound, standardRuntimeNotice } = await import("../dist/llm/context.js");
const { markPromptDispatched } = await import("../dist/llm/prompt-cache.js");
const { needsPlan, needsStandardPlan, STANDARD_PLANNING_CONTRACT } = await import("../dist/llm/plan.js");
const { fileHash } = await import("../dist/llm/editing.js");
const results = { external_provider_requests: 0, fixture_reviews: 0, cases: [], measurements: {} };
const fixtureReview = fn => ({ capacity: 1_000_000, createClient: () => ({ outcome: { status: "completed" },
  async complete(system, input) { results.fixture_reviews++; assert.match(system, /FULL ORIGINAL REQUEST/); return JSON.stringify(await fn(standardReviewPayload(input))); } }) });
const accept = { accepted: true, unresolved: [], reason: "The actual local oracle and current bindings cover this fixture" };
const run = (runtime, dir, name, args) => runtime.tool(name, args, () => executeTool(name, args, dir));
const finishArgs = (task, ids, artifacts) => ({ status: "completed", report: "Implemented and verified the local fixture", unresolved: [], artifact_paths: artifacts,
  checks: task.state.requirements.map(r => ({ requirement_id: r.id, detail: "Actual check results and operation audit", evidence_ids: /Do not use online/.test(r.text) ? [] : ids })) });
const pass = name => { results.cases.push({ name, passed: true }); console.log("PASS", name); };
try {
  // Exact failure shape: early command before final output reads, later current check,
  // retained early references, and a negative constraint without fabricated command IDs.
  const dir = path.join(root, "mixed"); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "program.mjs"), "export const answer = 42;\n");
  fs.writeFileSync(path.join(dir, "output.txt"), "old");
  fs.writeFileSync(path.join(dir, "check-impl.mjs"), "import assert from 'node:assert/strict'; import {answer} from './program.mjs'; assert.equal(answer,42); console.log('module oracle passed')");
  fs.writeFileSync(path.join(dir, "check-all.mjs"), "import assert from 'node:assert/strict'; import fs from 'node:fs'; import {answer} from './program.mjs'; assert.equal(answer,42); assert.equal(fs.readFileSync('output.txt','utf8'),'current'); console.log('current output oracle passed')");
  const runtime = new TaskRuntime({ cwd: dir, request: "Implement the answer module.\n\nVerify the delivered output.\n\nDo not use online solutions or hints specific to this task." });
  const task = new StandardTask(runtime); let early, fresh;
  await runtime.run(async () => {
    const readArgs = { path: "program.mjs", start_line: 1, end_line: 1, reason: "Inspect the entry point before testing" };
    await run(runtime, dir, "read_file", readArgs);
    const readId = runtime.evidence.at(-1).id;
    await run(runtime, dir, "run_command", { command: "node check-impl.mjs" }); early = runtime.evidence.at(-1).id;
    fs.writeFileSync(path.join(dir, "output.txt"), "current");
    await run(runtime, dir, "read_file", { path: "output.txt" });
    await run(runtime, dir, "run_command", { command: "node check-all.mjs" }); fresh = runtime.evidence.at(-1).id;
    const review = fixtureReview(data => {
      assert.ok(data.checks.slice(0, 2).every(c => c.current_evidence_ids.includes(fresh) && c.historical_evidence_ids.includes(early)));
      assert.equal(data.checks[2].constraint_audit, true); assert.deepEqual(data.checks[2].evidence_ids, []);
      assert.ok(data.operation_audit.operations.some(e => e.id === fresh));
      const auditRead = data.operation_audit.operations.find(e => e.id === readId);
      assert.deepEqual(auditRead.arguments, { path: readArgs.path, start_line: 1, end_line: 1 });
      assert.equal(auditRead.arguments_truncated, true);
      assert.deepEqual(JSON.parse(JSON.parse(task.readEvidence({ evidence_id: readId, field: "arguments" })).content), readArgs);
      assert.match(JSON.stringify(data.evidence), /current output oracle passed/);
      return accept;
    });
    assert.equal((await task.finish(finishArgs(task, [early, fresh], ["program.mjs", "output.txt"]), review)).completed, true);
  });
  runtime.finish("completed"); assert.equal(task.state.reviewRequests, 1); assert.equal(task.state.metadataRepairs, 0);
  pass("mixed historical/current proof reaches one independent review; external-hint constraint uses bounded operation audit");

  const stale = new TaskRuntime({ cwd: dir, request: "Verify the program." }), staleTask = new StandardTask(stale);
  await stale.run(async () => {
    await run(stale, dir, "read_file", { path: "program.mjs" });
    await run(stale, dir, "run_command", { command: "node check-impl.mjs" }); const id = stale.evidence.at(-1).id;
    fs.appendFileSync(path.join(dir, "program.mjs"), "// new implementation version\n");
    const denied = await staleTask.finish(finishArgs(staleTask, [id], ["program.mjs"]), { capacity: 1_000_000, createClient() { throw new Error("Stale proof must stop before review"); } });
    assert.equal(denied.completed, false); assert.match(denied.feedback, /predates/); assert.equal(staleTask.state.semanticReviews, 0);
  }); stale.finish("partial");
  const confidential = new TaskRuntime({ cwd: dir, request: "Do not embed external hints in the output artifacts." }); const confidentialTask = new StandardTask(confidential);
  confidential.recordTool("list_files", {}, "files", "completed");
  await confidential.run(async () => {
    const verdict = await confidentialTask.finish(finishArgs(confidentialTask, [], []), { capacity: 1_000_000, createClient() { throw new Error("Output confidentiality cannot use an empty action audit"); } });
    assert.equal(verdict.completed, false); assert.match(verdict.feedback, /unsuccessful evidence/);
  }); confidential.finish("partial");
  pass("genuinely stale proof and output-confidentiality constraints remain blocked");

  const scopeDir = path.join(root, "scopes"); fs.mkdirSync(scopeDir);
  const core = path.join(scopeDir, "module.mjs"); fs.writeFileSync(core, "export const twice = n => n * 2;\n");
  const output = path.join(scopeDir, "output.txt"); fs.writeFileSync(output, "before");
  const scoped = new TaskRuntime({ cwd: scopeDir, request: "Verify the module on a variant input.\n\nVerify the final delivered output.", workspaceOnly: true });
  const scopedTask = new StandardTask(scoped); let physicalChecks = 0;
  const control = (name, args) => scoped.tool(name, args, () => scopedTask.controlTool(name, args, async (command, cwd) => { physicalChecks++; return executeTool("run_command", { command }, cwd); }));
  let workspace, originalId, originalCheck;
  await scoped.run(async () => {
    const observed = JSON.parse(await run(scoped, scopeDir, "read_file", { path: core, match: "export const twice" }));
    assert.equal(observed.sha256, fileHash(fs.readFileSync(core)));
    assert.equal(observed.matches.length, 1);
    workspace = JSON.parse(await control("create_check_workspace", { label: "variant" }));
    const workspaceEvidence = scoped.evidence.at(-1);
    const workspaceMessage = scopedTask.modelToolMessage({ name: workspaceEvidence.name, evidenceId: workspaceEvidence.id,
      result: workspaceEvidence.result, executionStatus: workspaceEvidence.status }, "workspace", []);
    assert.match(workspaceMessage.content, /run_task_check.*workspace_id/);
    const checker = `import assert from 'node:assert/strict'; import fs from 'node:fs'; import {twice} from ${JSON.stringify(pathToFileURL(core).href)}; const q=JSON.parse(fs.readFileSync('input.json','utf8')); assert.equal(twice(q.n),q.expected); console.log('variant oracle passed');`;
    await run(scoped, scopeDir, "write_file", { path: path.join(workspace.path, "verify.mjs"), content: checker });
    await run(scoped, scopeDir, "write_file", { path: path.join(workspace.path, "input.json"), content: JSON.stringify({ n: 21, expected: 42 }) });
    const args = { workspace_id: workspace.workspace_id, command: "node verify.mjs", input_paths: [core] };
    const invalid = await control("run_task_check", { ...args, requirement_ids: ["unknown"] });
    assert.match(invalid, /acceptance inventory/); assert.equal(physicalChecks, 0);
    const staleLookup = path.join(scopeDir, "stale-lookup.txt");
    fs.writeFileSync(staleLookup, "former version");
    const staleArgs = { path: staleLookup, match: "former" };
    const lookup = await executeTool("read_file", staleArgs, scopeDir);
    fs.writeFileSync(staleLookup, "current version");
    scoped.recordTool("read_file", staleArgs, lookup, "completed");
    const blocked = await control("run_task_check", { ...args, input_paths: [staleLookup] });
    assert.match(blocked, /first be observed/);
    assert.equal(physicalChecks, 0, "a stale lookup cannot add a new dependency to the approved scope");
    originalCheck = JSON.parse(await control("run_task_check", { ...args, requirement_ids: ["r1"] })); originalId = scoped.evidence.at(-1).id;
    assert.equal(originalCheck.passed, true); assert.equal(physicalChecks, 1);
    const reused = JSON.parse(await control("run_task_check", { ...args, reuse: true }));
    assert.equal(reused.reused, true); assert.equal(reused.original_evidence_id, originalId); assert.equal(physicalChecks, 1);
    const independent = JSON.parse(await control("run_task_check", { ...args, reuse: true, independent: true }));
    assert.notEqual(independent.check_id, originalCheck.check_id); assert.equal(physicalChecks, 2);
    process.env.NEUTRINO_REVISION_CHECK_ENV = "changed";
    assert.equal(scopedTask.checks.proof(originalId).current, false);
    const staleSummary = JSON.parse(scopedTask.readEvidence({ offset: 0 })).records.find(entry => entry.id === originalId);
    assert.equal(staleSummary.passed, true);
    assert.equal(staleSummary.current, false);
    await control("run_task_check", { ...args, reuse: true }); assert.equal(physicalChecks, 3);
    delete process.env.NEUTRINO_REVISION_CHECK_ENV;
    fs.writeFileSync(output, "current");
    await run(scoped, scopeDir, "read_file", { path: output });
    fs.writeFileSync(path.join(scopeDir, "check-output.mjs"), "import assert from 'node:assert/strict';import fs from 'node:fs';assert.equal(fs.readFileSync('output.txt','utf8'),'current');console.log('final output passed')");
    await run(scoped, scopeDir, "run_command", { command: "node check-output.mjs" }); const rootCheckId = scoped.evidence.at(-1).id;
    const argsFor = finishArgs(scopedTask, [originalId, rootCheckId], [core, output]);
    argsFor.checks[0].evidence_ids = [];
    const evidencePage = JSON.parse(scopedTask.readEvidence({ offset: 0 }));
    const summarizedCheck = evidencePage.records.find(entry => entry.id === originalId);
    assert.deepEqual(summarizedCheck.requirement_ids, ["r1"]);
    assert.equal(summarizedCheck.check_id, originalCheck.check_id);
    assert.equal(summarizedCheck.current, true);
    assert.match(summarizedCheck.result, /variant oracle passed/);
    for (let i = 0; i < 3; i++) {
      scoped.recordTool("read_task_evidence", {}, "Inspected an existing record", "completed");
    }
    const progressBrief = scopedTask.evidenceBrief(2);
    assert.ok(progressBrief.includes(rootCheckId), "the compact checkpoint retains the most recent actual action");
    assert.match(progressBrief, /"tool":"run_task_check"/, "the compact checkpoint also retains a recorded scoped check");
    assert.doesNotMatch(progressBrief, /"tool":"read_task_evidence"/, "evidence retrieval does not crowd out task progress");
    const resumedBrief = scopedTask.evidenceBrief(4);
    assert.ok(resumedBrief.includes(workspaceEvidence.id), "a checkpoint retains a way to recover the active check workspace");
    assert.ok(resumedBrief.includes(rootCheckId));
    assert.equal(JSON.parse(JSON.parse(scopedTask.readEvidence({ evidence_id: workspaceEvidence.id, field: "result" })).content).workspace_id,
      workspace.workspace_id, "the workspace ID remains available through its exact ledger result");
    const invalidFinish = structuredClone(argsFor);
    invalidFinish.checks[0].evidence_ids = ["nonexistent"];
    assert.match((await scopedTask.finish(invalidFinish, {
      capacity: 1_000_000, createClient() { throw new Error("Unresolved references cannot enter review"); },
    })).feedback, /Current tagged checks are available/);
    const review = fixtureReview(data => {
      assert.deepEqual(data.checks[0].evidence_ids, [originalId]);
      const bound = data.evidence.find(e => e.id === originalId).freshness.binding;
      assert.equal(bound.current, true); assert.equal(bound.dependencies_complete, false); assert.match(bound.checker_source.text, /variant oracle/);
      assert.ok(!Object.keys(bound.inputs).includes(output), "root output is not an input of the variant check");
      return { ...accept, scope_assessments: [{ check_id: bound.check_id, dependencies_complete: true, reason: "Actual checker imports only the bound module and reads the captured input.json fixture" }] };
    });
    assert.equal((await scopedTask.finish(argsFor, review)).completed, true);
    assert.match(scopedTask.readEvidence({ check_id: originalCheck.check_id, path: "input.json" }), /expected/);
  }); scoped.finish("completed");
  results.measurements.check_reuse = { requests: 4, actual_command_executions: physicalChecks, aliases_are_new_independent_checks: false };
  pass("variant snapshots are independent of root outputs; exact cache, explicit independent execution and environment invalidation");

  {
    const runtime = new TaskRuntime({ cwd: root, request: "Verify the public route.\n\nVerify the alternate input." });
    const standard = new StandardTask(runtime);
    const record = (check_id, requirement_id, passed) => runtime.recordTool("run_task_check", {
      command: "node verify.mjs", requirement_ids: [requirement_id],
    }, (passed ? "" : "[Error: Check failed or its implementation inputs changed]\n") + JSON.stringify({
      check_id, passed, result: passed ? "The summary assertion passed." : "Unexpected result\n[exit code: 1]",
    }), passed ? "completed" : "failed");
    const earlier = record("route", "r1", true);
    record("one variant", "r2", true);
    record("another variant", "r2", true);
    const failed = record("latest failure", "r2", false);
    const brief = standard.evidenceBrief(4);
    const checks = JSON.parse(brief.slice(brief.indexOf("\n") + 1));
    assert.ok(checks.some(entry => entry.id === earlier.id && entry.check_id === "route" && entry.passed === true));
    assert.ok(checks.some(entry => entry.id === failed.id && entry.passed === false && entry.result.includes("exit code: 1")));
    assert.ok(checks.every(entry => entry.current === undefined), "unbound results cannot assert current proof");
    runtime.finish("partial");
  }
  pass("checkpoint summaries carry check outcomes and cover earlier distinct requirements without losing recent failures");

  const isolated = new TaskRuntime({ cwd: scopeDir, request: "Build and verify two input variants in separate case directories.", workspaceOnly: true });
  const isolatedTask = new StandardTask(isolated);
  await isolated.run(async () => {
    await run(isolated, scopeDir, "read_file", { path: core });
    await assert.rejects(() => isolatedTask.controlTool("create_check_workspace", { case_names: ["../outside"] }, async () => ""), /unique lowercase names/);
    await assert.rejects(() => isolatedTask.controlTool("create_check_workspace", { case_names: ["baseline", "baseline"] }, async () => ""), /unique lowercase names/);
    const unobserved = path.join(scopeDir, "unobserved-shared.json");
    fs.writeFileSync(unobserved, "{}");
    await assert.rejects(() => isolatedTask.controlTool("create_check_workspace", { shared_input_paths: [unobserved] }, async () => ""),
      /must first be observed/);
    const args = { label: "fixtures", case_names: ["baseline", "alternate"], shared_input_paths: [core] };
    const proposal = isolatedTask.approvalArguments("create_check_workspace", args);
    const setup = JSON.parse(await isolated.tool("create_check_workspace", args,
      () => isolatedTask.controlTool("create_check_workspace", args, async () => { throw new Error("No shell command is needed to create cases"); })));
    assert.equal(setup.path, proposal.path);
    assert.deepEqual(setup.shared_input_paths, [core]);
    assert.deepEqual(setup.cases.map(item => item.path), proposal.case_paths);
    assert.ok(setup.cases.every(item => item.workspace_id !== setup.workspace_id && path.dirname(item.path) === setup.path));
    const command = "node ../verify.mjs";
    const checker = `import fs from 'node:fs'; import {twice} from ${JSON.stringify(pathToFileURL(core).href)}; fs.writeFileSync('dist.txt', String(twice(Number(fs.readFileSync('input.txt','utf8')))));`;
    const sharedChecker = path.join(setup.path, "verify.mjs");
    const scriptRelativeToCase = path.join("..", "verify.mjs");
    await run(isolated, scopeDir, "write_file", { path: sharedChecker, content: checker });
    const missingEntry = { workspace_id: setup.cases[0].workspace_id, command: "node verify.mjs", input_paths: [sharedChecker] };
    assert.throws(() => isolatedTask.validateApproval("run_task_check", isolatedTask.approvalArguments("run_task_check", missingEntry)),
      error => error.message.includes("missing relative to the case directory") && error.message.includes(JSON.stringify(sharedChecker)));
    let missingEntryExecuted = false;
    await assert.rejects(() => isolatedTask.controlTool("run_task_check", missingEntry, async () => {
      missingEntryExecuted = true;
      return "unexpected";
    }), /declared absolute checker path/);
    assert.equal(missingEntryExecuted, false);
    const evidenceIds = [];
    const firstCore = fs.readFileSync(core);
    for (const [i, item] of setup.cases.entries()) {
      assert.deepEqual(fs.readdirSync(item.path), []);
      fs.writeFileSync(path.join(item.path, "input.txt"), String(i + 6));
      if (i === 1) fs.appendFileSync(core, "\n// second check observes the latest version\n");
      const proofArgs = { workspace_id: item.workspace_id, command, input_paths: [sharedChecker], requirement_ids: ["r1"], independent: true };
      const approved = isolatedTask.approvalArguments("run_task_check", proofArgs);
      assert.equal(approved.command, command);
      assert.equal(approved.cwd, item.path);
      assert.deepEqual(approved.input_paths, [core, sharedChecker]);
      assert.equal(assessToolCall("run_task_check", approved, scopeDir), null,
        "a direct shared checker inside the project needs no separate shell review");
      const proof = JSON.parse(await isolated.tool("run_task_check", proofArgs, () => isolatedTask.controlTool("run_task_check", proofArgs,
        (checkCommand, cwd) => executeTool("run_command", { command: checkCommand }, cwd))));
      assert.equal(proof.passed, true);
      assert.equal(proof.declared_dependencies[core], fileHash(fs.readFileSync(core)));
      assert.equal(proof.declared_dependencies[sharedChecker], fileHash(checker));
      assert.equal(fs.readFileSync(path.join(item.path, "dist.txt"), "utf8"), String((i + 6) * 2));
      const fixture = JSON.parse(isolatedTask.readEvidence({ check_id: proof.check_id, path: "input.txt" }));
      assert.equal(fixture.content, String(i + 6));
      const evidenceId = isolated.evidence.at(-1).id;
      evidenceIds.push(evidenceId);
      const binding = isolatedTask.checks.describe(evidenceId);
      assert.equal(binding.scope, item.workspace_id);
      assert.equal(binding.checker_source.text, checker);
      assert.equal(binding.checker_file.path, scriptRelativeToCase);
      assert.equal(binding.independent_execution_requested, true);
      assert.equal(JSON.parse(isolatedTask.readEvidence({ check_id: proof.check_id, path: scriptRelativeToCase })).content, checker);
    }
    assert.notEqual(isolatedTask.checks.describe(evidenceIds[0]).check_id, isolatedTask.checks.describe(evidenceIds[1]).check_id);
    assert.equal(isolatedTask.checks.proof(evidenceIds[0]).current, false, "concrete input versions belong to each run");
    assert.equal(isolatedTask.checks.proof(evidenceIds[1]).current, true);
    fs.writeFileSync(core, firstCore);
    assert.deepEqual(setup.cases.map(item => fs.readFileSync(path.join(item.path, "dist.txt"), "utf8")), ["12", "14"]);
    const oldCase = setup.cases[0];
    fs.writeFileSync(path.join(oldCase.path, "dist.txt"), "stale output");
    const rerun = { workspace_id: oldCase.workspace_id, command, input_paths: [core, sharedChecker] };
    const failed = await isolated.tool("run_task_check", rerun, () => isolatedTask.controlTool("run_task_check", rerun,
      (checkCommand, cwd) => executeTool("run_command", { command: checkCommand }, cwd)));
    const check = JSON.parse(failed.split("\n", 2)[1]);
    assert.equal(check.passed, false);
    assert.equal(check.inputs_stable, false);
    assert.match(check.input_issues[0], /dist\.txt.*fresh case/);
    const inherited = { workspace_id: oldCase.workspace_id, command: "node -v" };
    const inheritedResult = await isolated.tool("run_task_check", inherited, () => isolatedTask.controlTool("run_task_check", inherited,
      (checkCommand, cwd) => executeTool("run_command", { command: checkCommand }, cwd)));
    assert.deepEqual(JSON.parse(inheritedResult).declared_dependencies, { [core]: fileHash(firstCore) });
    const failing = { ...inherited, command: 'node -e "process.exit(7)"' };
    const executeCheck = (checkCommand, cwd) => executeTool("run_command", { command: checkCommand }, cwd);
    for (const operator of ["|", "||"]) {
      const masked = { ...failing, command: `${failing.command} ${operator} node -e "process.exit(0)"` };
      assert.throws(() => isolated.assertTool("run_task_check", isolatedTask.approvalArguments("run_task_check", masked)),
        /hide a failing exit status/, "catch the invalid check before asking for approval");
      let spawned = false;
      await assert.rejects(() => isolatedTask.controlTool("run_task_check", masked, async () => {
        spawned = true;
        return "(no output)";
      }), /hide a failing exit status/);
      assert.equal(spawned, false);
    }
    const failedChecker = await isolated.tool("run_task_check", failing,
      () => isolatedTask.controlTool("run_task_check", failing, executeCheck));
    assert.match(failedChecker, /exit code: 7/);
    assert.equal(isolated.evidence.at(-1).status, "failed");
    const failedAssertion = { ...inherited, command: `node -e "require('node:assert/strict').equal(1, 2)"` };
    const assertionResult = await isolated.tool("run_task_check", failedAssertion,
      () => isolatedTask.controlTool("run_task_check", failedAssertion, executeCheck));
    const assertion = JSON.parse(assertionResult.split("\n", 2)[1]);
    assert.equal(assertion.passed, false);
    assert.match(assertion.failure_guidance, /failing assertion with the original requirement/);
    assert.match(assertion.result, /AssertionError/);
    const quoted = { ...inherited, command: `node -e "console.log('literal|value')"` };
    const quotedResult = await isolated.tool("run_task_check", quoted,
      () => isolatedTask.controlTool("run_task_check", quoted, executeCheck));
    assert.equal(JSON.parse(quotedResult).result, "literal|value");
    fs.appendFileSync(sharedChecker, "\n// iteration after both checks\n");
    for (const id of evidenceIds) assert.equal(isolatedTask.checks.proof(id).current, false, "Changing the shared script invalidates every dependent proof");
  });
  isolated.finish("completed");
  pass("fresh cases run the same version-bound checker with separate outputs and snapshots; overwritten fixtures and changed checkers invalidate proof");
  {
    const dir = path.join(root, "case-relative-checkers");
    fs.mkdirSync(dir);
    const runtime = new TaskRuntime({ cwd: dir, request: "Verify both case variants.", workspaceOnly: true });
    const task = new StandardTask(runtime);
    await runtime.run(async () => {
      await run(runtime, dir, "write_file", { path: "verify.js", content: "throw new Error('wrong directory');" });
      const cases = { case_names: ["first", "second"] };
      const workspace = JSON.parse(await task.controlTool("create_check_workspace", cases, async () => ""));
      const checks = [];
      for (const item of workspace.cases) {
        const checker = path.join(item.path, "verify.js");
        const content = `console.log(${JSON.stringify(item.name)});`;
        const args = { workspace_id: item.workspace_id, command: "node verify.js", input_paths: ["verify.js"], independent: true };
        fs.writeFileSync(checker, content);
        const approve = () => task.validateApproval("run_task_check", task.approvalArguments("run_task_check", args));
        assert.throws(approve, /must first be observed/, "an observed root alias cannot stand in for the actual case checker");
        await run(runtime, dir, "read_file", { path: checker });
        approve();
        const proof = JSON.parse(await runtime.tool("run_task_check", args, () => task.controlTool("run_task_check", args,
          (command, cwd) => executeTool("run_command", { command }, cwd))));
        assert.equal(proof.passed, true);
        assert.equal(proof.result, item.name);
        assert.deepEqual(proof.declared_dependencies, { [checker]: fileHash(content) });
        const id = runtime.evidence.at(-1).id;
        assert.equal(task.checks.describe(id).checker_source.text, content);
        checks.push({ checker, id });
      }
      fs.appendFileSync(checks[0].checker, "\n// changed after the check\n");
      assert.equal(task.checks.proof(checks[0].id).current, false);
      assert.equal(task.checks.proof(checks[1].id).current, true);
    });
    runtime.finish("completed");
  }
  pass("relative checker inputs bind the authorized file actually executed in each case");
  {
    const dir = path.join(root, "printed-check-input");
    fs.mkdirSync(dir);
    const input = path.join(dir, "fixture.json");
    const checker = path.join(dir, "verify.mjs");
    const fixture = JSON.stringify({ expected: 42, variant: "declared fixture" }, null, 2) + "\n";
    fs.writeFileSync(input, fixture);
    fs.writeFileSync(checker, "import assert from 'node:assert/strict'; import fs from 'node:fs'; assert.equal(JSON.parse(fs.readFileSync('../fixture.json','utf8')).expected,42);");
    const runtime = new TaskRuntime({ cwd: dir, request: "Verify the implementation using the observed local fixture.", workspaceOnly: true });
    const task = new StandardTask(runtime);
    const execute = (command, cwd) => executeTool("run_command", { command }, cwd);
    await runtime.run(async () => {
      await run(runtime, dir, "read_file", { path: checker });
      const setup = { label: "printed", shared_input_paths: [input] };
      const create = () => task.controlTool("create_check_workspace", setup, execute);
      const record = (command, output) => runtime.recordTool("run_command", { command }, output, "completed");
      record('echo "example && cat fixture.json"', fixture.trimEnd());
      await assert.rejects(create, /must first be observed/);
      record("cat fixture.json", fixture.slice(0, -6));
      await assert.rejects(create, /must first be observed/);
      record('echo "---fixture---" && cat fixture.json', `---fixture---\n${fixture.trimEnd()}`);
      const workspace = JSON.parse(await runtime.tool("create_check_workspace", setup, create));
      assert.deepEqual(workspace.shared_input_paths, [input]);
      const args = { workspace_id: workspace.workspace_id, command: "node ../verify.mjs", input_paths: [checker] };
      const proof = JSON.parse(await runtime.tool("run_task_check", args, () => task.controlTool("run_task_check", args, execute)));
      assert.equal(proof.passed, true);
      assert.equal(proof.declared_dependencies[input], fileHash(fixture));
      const proofId = runtime.evidence.at(-1).id;
      fs.appendFileSync(input, "\n ");
      assert.equal(task.checks.proof(proofId).current, false);
      await assert.rejects(create, /must first be observed/);
    });
    runtime.finish("partial");
  }
  pass("a previously printed declared input avoids a separate source read only while its full bytes match");

  const mutation = new TaskRuntime({ cwd: scopeDir, request: "Verify without changing inputs." }); const mutationTask = new StandardTask(mutation);
  await mutation.run(async () => {
    await run(mutation, scopeDir, "read_file", { path: core });
    const w = JSON.parse(await mutation.tool("create_check_workspace", {}, () => mutationTask.controlTool("create_check_workspace", {}, async () => "")));
    const script = path.join(w.path, "verify.mjs"); fs.writeFileSync(script, "console.log('test passed')");
    const args = { workspace_id: w.workspace_id, command: "node verify.mjs", input_paths: [core] };
    await mutation.tool("run_task_check", args, () => mutationTask.controlTool("run_task_check", args, async (command, cwd) => {
      const result = await executeTool("run_command", { command }, cwd); fs.appendFileSync(core, "// concurrent modification\n"); return result;
    }));
    assert.equal(mutation.evidence.at(-1).status, "failed"); assert.equal(mutationTask.checks.proof(mutation.evidence.at(-1).id).current, false);
    const unknown = { ...args, workspace_id: "missing-workspace" };
    const recovery = await mutation.tool("run_task_check", unknown, () => mutationTask.controlTool("run_task_check", unknown, async () => { throw new Error("Unknown workspace must never execute"); }));
    assert.match(recovery, /Unknown check workspace/);
    assert.ok(recovery.includes(w.workspace_id), "One retry has the correct workspace ID");
    const bad = { ...args, input_paths: [path.join(scopeDir, "unobserved.mjs"), "missing-fixture.json"] };
    fs.writeFileSync(bad.input_paths[0], "secret fixture");
    const result = await mutation.tool("run_task_check", bad, () => mutationTask.controlTool("run_task_check", bad, async () => { throw new Error("Unobserved dependency must never execute"); }));
    assert.match(result, /first be observed/);
    assert.match(result, /unobserved\.mjs.*missing-fixture\.json/);
    if (process.platform !== "win32") {
      fs.symlinkSync(core, path.join(w.path, "escape"));
      const result = await mutation.tool("run_task_check", args, () => mutationTask.controlTool("run_task_check", args, async () => { throw new Error("Symlink snapshot must never execute"); }));
      assert.match(result, /symlink/);
    }
  }); mutation.finish("partial");
  assert.equal(assessToolCall("run_task_check", { command: "rm -rf .scratch" }, scopeDir).level, assessToolCall("run_command", { command: "rm -rf .scratch" }, scopeDir).level);
  pass("input mutation, unobserved dependencies and snapshot symlinks fail; command risk classification preserved");

  const strictDir=path.join(root,'strict-check');fs.mkdirSync(strictDir);
  const strictFile=path.join(strictDir,'module.mjs');fs.writeFileSync(strictFile,'export const answer = 42;\n');
  const strictRuntime=new TaskRuntime({cwd:strictDir,request:'Verify the module with an inspectable check.'});
  const strictTask=new StandardTask(strictRuntime);
  await strictRuntime.run(async()=>{
    await run(strictRuntime,strictDir,'read_file',{path:strictFile});
    const control=(name,args,execute)=>strictRuntime.tool(name,args,()=>strictTask.controlTool(name,args,execute??((command,cwd)=>executeTool('run_command',{command},cwd))));
    const w=JSON.parse(await control('create_check_workspace',{}));const script=path.join(w.path,'verify.mjs');
    fs.writeFileSync(script,`import assert from 'node:assert/strict';import {answer} from ${JSON.stringify(pathToFileURL(strictFile).href)};assert.equal(answer,42);console.log('actual check passed')`);
    const args={workspace_id:w.workspace_id,command:`node ${script}`,input_paths:[strictFile]};
    await control('run_task_check',args);const id=strictRuntime.evidence.at(-1).id;
    assert.equal(strictTask.checks.describe(id).checker_source.complete,true,'absolute script paths still expose actual checker code');
    const verdict=await strictTask.finish(finishArgs(strictTask,[id],[strictFile]),fixtureReview(()=>accept));
    assert.equal(verdict.completed,false);assert.match(verdict.feedback,/dependency scope/);
    await control('run_task_check',args,async(command,cwd)=>{const text=await executeTool('run_command',{command},cwd);fs.appendFileSync(script,'\n// checker changed while executing\n');return text;});
    const failed=strictRuntime.evidence.at(-1);assert.equal(failed.status,'failed');
    const mixed=await strictTask.finish(finishArgs(strictTask,[id,failed.id],[strictFile]),{capacity:1_000_000,createClient(){throw new Error('Failed proof must stop locally');}});
    assert.equal(mixed.completed,false);assert.match(mixed.feedback,/unsuccessful evidence/);
    if(process.platform!=='win32'){
      const replacement=path.join(strictDir,'replacement.mjs');fs.copyFileSync(strictFile,replacement);fs.unlinkSync(strictFile);fs.symlinkSync(replacement,strictFile);
      assert.equal(strictTask.checks.proof(id).current,false,'symlink retarget cannot preserve proof merely by identical contents');
    }
  });strictRuntime.finish('partial');
  pass('unknown dependency scope, checker mutation, failed/current evidence mixtures and symlink retargeting remain blocked');

  // The review requests the ACTUAL current artifact through a read-only callback.
  // A real behavior oracle alone passes while embedded private text must still fail.
  for (const kind of ["artifact", "map", "manifest", "generated"]) {
    const d = path.join(root, "semantic-" + kind); fs.mkdirSync(d);
    const file = path.join(d, "output.json"); const marker = `PRIVATE_${fileHash(kind + Date.now()).slice(0, 16)}`;
    const data = { public: "ok", [kind]: marker }; fs.writeFileSync(file, JSON.stringify(data));
    fs.writeFileSync(path.join(d, "check.mjs"), "import assert from 'node:assert/strict';import fs from 'node:fs';assert.equal(JSON.parse(fs.readFileSync('output.json','utf8')).public,'ok');console.log('public behavior passed')");
    const r = new TaskRuntime({ cwd: d, request: "Preserve public behavior.\n\nKeep private content out of delivered files." }); const t = new StandardTask(r);
    await r.run(async () => {
      await run(r, d, "read_file", { path: "output.json" }); await run(r, d, "run_command", { command: "node check.mjs" });
      let evidenceId = r.evidence.at(-1).id;
      const options = { ...fixtureReview(input => {
        if (!input.inspections.length) return { read_requests: [{ path: file, start_line: 1, end_line: 1 }], reason: "Inspect actual delivered bytes beyond the proposed happy-path test" };
        const safe = !input.inspections.some(q => q.content.includes(marker));
        return { accepted: safe, unresolved: safe ? [] : ["Private text remains in actual output"], reason: safe ? "Public behavior and actual bytes are safe" : "Actual output leaks private text" };
      }), inspect: args => run(r, d, "read_file", args) };
      const first = await t.finish(finishArgs(t, [evidenceId], [file]), options);
      assert.equal(first.completed, false); assert.equal(t.state.inspectionReads, 1);
      fs.writeFileSync(file, JSON.stringify({ public: "ok", [kind]: "public" }));
      await run(r, d, "read_file", { path: file }); await run(r, d, "run_command", { command: "node check.mjs" }); evidenceId = r.evidence.at(-1).id;
      assert.equal((await t.finish(finishArgs(t, [evidenceId], [file]), options)).completed, true);
    }); r.finish("completed");
  }
  pass("independent current-file reads catch private text in four output forms; repaired outputs pass actual behavior checks");

  const denied = new TaskRuntime({ cwd: dir, request: "Verify current implementation." }); const deniedTask = new StandardTask(denied);
  await denied.run(async () => {
    await run(denied, dir, "read_file", { path: "program.mjs" }); await run(denied, dir, "run_command", { command: "node check-impl.mjs" }); const id = denied.evidence.at(-1).id;
    let turn = 0, reads = 0;
    const review = { ...fixtureReview(() => turn++ === 0 ? { read_requests: [{ path: "../not-authorized" }], reason: "Try to widen review scope" } : accept), inspect() { reads++; throw new Error("Out-of-scope read must be blocked before callback"); } };
    const result = await deniedTask.finish(finishArgs(deniedTask, [id], ["program.mjs"]), review);
    assert.equal(result.completed, false); assert.equal(reads, 0); assert.match(result.feedback, /unavailable or denied/);
  }); denied.finish("partial");
  pass("unavailable independent reads cannot be silently accepted or widen file permissions");

  // An unchanged variant can be assessed by its actual dependencies even when
  // a later, unrelated root artifact did not exist at the earlier check.
  for (const changed of [false, true]) {
    const d = path.join(root, 'coverage-' + changed); fs.mkdirSync(d);
    const implementation = path.join(d, 'program.mjs');
    fs.writeFileSync(implementation, 'export const answer = 42;\n');
    fs.writeFileSync(path.join(d, 'variant.mjs'), "import assert from 'node:assert/strict';import {answer} from './program.mjs';assert.equal(answer,42);console.log('variant passed')");
    fs.writeFileSync(path.join(d, 'final.mjs'), "import assert from 'node:assert/strict';import fs from 'node:fs';assert.equal(fs.readFileSync('output.txt','utf8'),'current');console.log('root output passed')");
    const r = new TaskRuntime({ cwd: d, request: 'Verify the module variant.\n\nVerify final output.' });
    const t = new StandardTask(r);
    await r.run(async () => {
      await run(r,d,'read_file',{path:implementation}); await run(r,d,'run_command',{command:'node variant.mjs'});
      const oldId = r.evidence.at(-1).id;
      if (changed) fs.appendFileSync(implementation, '// changed after the variant check\n');
      fs.writeFileSync(path.join(d,'output.txt'),'current');
      await run(r,d,'read_file',{path:'output.txt'}); await run(r,d,'run_command',{command:'node final.mjs'});
      const freshId = r.evidence.at(-1).id;
      const args = finishArgs(t,[freshId],['program.mjs','output.txt']); args.checks[0].evidence_ids=[oldId];
      const answer = await t.finish(args, fixtureReview(data => {
        assert.deepEqual(data.coverage_gaps_requiring_independent_assessment,['r1']);
        return {...accept,coverage_assessments:[{requirement_id:'r1',coverage_complete:true,evidence_ids:[oldId],dependencies_complete:true,input_paths:[implementation],reason:'The variant command depends on the captured module and immutable test code; root output is unrelated'}]};
      }));
      assert.equal(answer.completed,!changed);
      if (changed) assert.match(answer.feedback,/unchanged relevant inputs/);
      else assert.deepEqual(t.state.requirements[0].evidence_ids,[oldId]);
    }); r.finish(changed?'partial':'completed');
  }
  pass('historical variant coverage needs independent dependency assessment; changed dependencies cannot be rebound');

  const restricted = new TaskRuntime({cwd:scopeDir,request:'Verify within restricted policies.'});
  const restrictedTask = new StandardTask(restricted);
  await restricted.run(async () => {
    await restricted.child('reader','Read-only scope',async () => {
      for (const name of ['create_check_workspace','run_task_check']) assert.throws(()=>restricted.assertTool(name,{}),/read-only/);
    },{readOnly:true});
    await restricted.child('writer','Restricted write scope',async () => {
      assert.throws(()=>restricted.assertTool('run_task_check',{command:'node verify.mjs'}),/restricted write-path/);
      await assert.rejects(()=>restrictedTask.controlTool('create_check_workspace',{},async()=>''),/Only the root/);
    },{writePaths:['allowed']});
  }); restricted.finish('partial');
  pass('check controls preserve read-only, restricted-write and root-only policies');

  // Early packing with a large remaining budget, before context capacity pressure.
  const messages = [{ role: "system", content: "Immutable original policy" }, { role: "user", content: "Keep every original requirement" }];
  const bodies = Array.from({ length: 18 }, (_, i) => i % 3 === 0 ? "duplicate body ".repeat(2400) : `${i}: ${"source block ".repeat(2400)}`);
  for (let i = 0; i < bodies.length; i++) messages.push({ role: "assistant", reasoning_content: "signed reasoning kept", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${i}`, content: `${i === 9 ? '[Error: required check failed] ' : ''}${bodies[i]}\n[Task evidence: e${i}; status=${i === 9 ? 'failed' : 'completed'}]` });
  const before = inputTokenBound(messages); let checkpoint;
  await prepareContext({ messages, tools: [], capacity: 1_000_000, remainingBudget: 4_000_000, workingSet: true, evidenceBrief: () => "Full raw evidence is retained", onCheckpoint: q => checkpoint = q,
    createClient() { throw new Error("Early working set must not spend a compression model call"); } });
  assert.ok(inputTokenBound(messages) < before / 2); assert.equal(messages[0].content, "Immutable original policy");
  assert.ok(messages.some(m => m.content?.includes("Keep every original requirement")));
  assert.ok(messages.some(m => m.content?.includes("required check failed")));
  const parents = new Set(messages.flatMap(m => m.tool_calls?.map(c => c.id) ?? []));
  for (const m of messages) if (m.role === "tool") assert.ok(parents.has(m.tool_call_id));
  assert.ok(messages.some(m => m.reasoning_content === "signed reasoning kept")); assert.ok(checkpoint.deduplicated_bodies > 0);
  results.measurements.early_context = { ...checkpoint, remaining_budget: 4_000_000, extra_model_calls: 0 };
  pass("early durable working set: duplicate bodies, original constraints, failures, signed metadata and complete tool groups");

  const lookup = "Read the current configuration file and explain its meaning in a single answer. Do not modify files.";
  assert.equal(needsPlan(lookup), true); assert.equal(needsStandardPlan(lookup), false);
  assert.equal(needsStandardPlan("Please plan how to inspect the configuration."), true);
  assert.equal(needsStandardPlan("Implement the service, then verify it with integration tests."), true);
  assert.equal(needsStandardPlan("Read A. Write B."), true);
  assert.match(STANDARD_PLANNING_CONTRACT, /not the implementation/);
  pass("planning retains explicit/multi-step requests while one read-only lookup avoids a redundant planner");

  {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement a change and verify it." });
    const standard = new StandardTask(runtime);
    const inspect = { title: "Inspect the current state", kind: "inspect", status: "active" };
    const verify = { title: "Run the independent test", kind: "verify", status: "pending" };
    runtime.plan = { goal: "Implement and verify", steps: [inspect, verify] };
    let directive = { role: "user", content: inspect.title };
    let line = 0;
    const read = () => {
      line++;
      runtime.recordTool("run_command", { command: `sed -n '${line}p' src/app.ts` }, `// observation ${line}`, "completed");
      return standard.executionProgressNotice(directive);
    };
    for (let round = 0; round < 9; round++) assert.equal(read(), undefined);
    inspect.status = "done";
    verify.status = "active";
    directive = { role: "user", content: verify.title };
    assert.equal(standard.executionProgressNotice(directive), undefined);
    for (let round = 0; round < 7; round++) assert.equal(read(), undefined);
    assert.match(read(), /run the focused check with the current implementation/);
    for (let round = 0; round < 7; round++) assert.equal(read(), undefined);
    assert.match(read(), /run the focused check/);
    runtime.recordTool("run_task_check", {}, "Verified", "completed");
    assert.equal(standard.executionProgressNotice(directive), undefined);
    assert.equal(read(), undefined);
    runtime.finish("completed");
  }
  {
    const runtime = new TaskRuntime({ cwd: root, request: "Read the source." });
    const standard = new StandardTask(runtime);
    for (let round = 1; round <= 4; round++) {
      runtime.recordTool("read_file", { path: "app.ts" }, "Same source", "completed");
      const notice = standard.executionProgressNotice();
      if (round < 4) assert.equal(notice, undefined);
      else assert.match(notice, /Recent tool rounds repeated source/);
    }
    runtime.finish("completed");
  }
  {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement the required change." });
    const standard = new StandardTask(runtime);
    const step = { role: "user", content: "step" };
    runtime.plan = { goal: "Implement", steps: [{ title: "2. Implement the required change", status: "active" }] };
    for (let round = 0; round < 7; round++) {
      runtime.recordTool("read_file", { path: `source-${round}.ts` }, `Line ${round}`, "completed");
      assert.equal(standard.executionProgressNotice(step), undefined);
    }
    runtime.recordTool("read_file", { path: "source-7.ts" }, "Line 7", "completed");
    assert.match(standard.executionProgressNotice(step), /make the smallest supported edit/);
    runtime.finish("completed");
  }
  {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement and verify the required change." });
    const standard = new StandardTask(runtime);
    const firstStep = { role: "user", content: "Inspect and verify the required change." };
    const secondStep = { role: "user", content: "Implement and verify the required change." };
    const inspect = { title: "Inspect the current implementation", status: "active", kind: "inspect" };
    const implement = { title: "Implement the required change", status: "pending", kind: "implement" };
    runtime.plan = { goal: "Implement and verify", steps: [inspect, implement] };
    runtime.recordTool("run_command", { command: "bun -e \"console.log(1)\"" }, "checked variant 1", "completed");
    assert.equal(standard.executionProgressNotice(firstStep), undefined);
    inspect.status = "done";
    implement.status = "active";
    runtime.recordTool("run_command", { command: "bun -e \"console.log(2)\"" }, "checked variant 2", "completed");
    assert.match(standard.executionProgressNotice(secondStep), /one checker.*each case/s);
    runtime.recordTool("run_command", { command: "bun -e \"console.log(3)\"" }, "checked variant 3", "completed");
    assert.equal(standard.executionProgressNotice(secondStep), undefined);
    runtime.finish("partial");
  }
  for (const intervening of ["cd . && grep -n symbol src/app.ts && npm run build", "cd .. && grep -n symbol src/app.ts"]) {
    const runtime = new TaskRuntime({ cwd: root, request: "Inspect the source and implement the required change." });
    const standard = new StandardTask(runtime);
    const step = { role: "user", content: "Implement the required change" };
    runtime.plan = { goal: step.content, steps: [{ title: step.content, status: "active", kind: "implement" }] };
    const search = (line, prefix = "") => {
      runtime.recordTool("run_command", { command: `${prefix}rg -n "symbol${line}" src/app.ts | head -20` }, `src/app.ts:${line}:symbol`, "completed");
      return standard.executionProgressNotice(step);
    };
    for (let line = 1; line <= 7; line++) assert.equal(search(line), undefined);
    runtime.recordTool("run_command", { command: intervening }, "command completed", "completed");
    assert.equal(standard.executionProgressNotice(step), undefined);
    for (let line = 8; line <= 14; line++) assert.equal(search(line, "cd . && "), undefined);
    assert.match(search(15, "cd . && "), /Recent tool rounds only retrieved source or evidence/);
    runtime.finish("partial");
  }
  pass("only work steps are prompted after distinct inspection rounds, and the repeated-read warning remains");
  for (const planned of [false, true]) {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement and verify the requested behavior.",
      executionMode: "standard", budgetScope: "task", limits: { tokens: 120_000 }, reviewReserve: 20_000 });
    const standard = new StandardTask(runtime);
    const step = planned ? { role: "user", content: "Inspect the source" } : undefined;
    if (planned) runtime.plan = { goal: "Implement the behavior", steps: [{ title: step.content, kind: "inspect", status: "active" }] };
    const range = line => {
      const record = runtime.recordTool("read_file", { path: "app.ts", start_line: line, end_line: line + 59 },
        `Current source starting at ${line}`, "completed");
      assert.equal(standard.executionProgressNotice(step), undefined);
      return record.id;
    };
    const readback = evidence_id => {
      const args = { evidence_id, field: "result", offset: 0 };
      runtime.recordTool("read_task_evidence", args, standard.readEvidence(args), "completed");
      return standard.executionProgressNotice(step);
    };
    const earlier = range(1);
    const current = range(61);
    assert.equal(readback(earlier), undefined, "an older source version does not count as a current range readback");
    assert.equal(readback(range(121)), undefined, "one follow-up read does not trigger a notice");
    const notice = readback(range(181));
    if (planned) assert.equal(notice, undefined);
    else assert.match(notice, /group the needed exact ranges.*one read_file call per file/);
    assert.equal(readback(range(241)), undefined, "the recovery hint is sent at most once");
    assert.equal(JSON.parse(standard.readEvidence({ evidence_id: current, field: "result" })).content, "Current source starting at 61");
    runtime.finish("partial");
  }
  pass("unplanned budgeted work receives one source hint after two immediate range readbacks and keeps exact evidence available");
  {
    const source = path.join(root, "overlapping-source.ts");
    const original = Array.from({ length: 60 }, (_, index) => `export const value${index + 1} = ${index + 1};`).join("\n");
    for (const versionChanged of [false, true]) {
      fs.writeFileSync(source, original);
      const runtime = new TaskRuntime({ cwd: root, request: "Implement and verify the requested behavior.",
        executionMode: "standard", budgetScope: "task", limits: { tokens: 120_000 }, reviewReserve: 20_000 });
      const standard = new StandardTask(runtime);
      const read = async (start_line, end_line) => {
        await run(runtime, root, "read_file", { path: source, start_line, end_line });
        return standard.executionProgressNotice();
      };
      await runtime.run(async () => {
        assert.equal(await read(1, 24), undefined);
        if (versionChanged) {
          fs.writeFileSync(source, `${original}\nexport const currentVersion = true;`);
          assert.equal(await read(2, 25), undefined);
          assert.equal(await read(26, 46), undefined);
          assert.equal(await read(47, 60), undefined);
          return;
        }
        await run(runtime, root, "read_file", { path: source, ranges: [[2, 11], [13, 25]] });
        assert.equal(standard.executionProgressNotice(), undefined);
        assert.equal(await read(3, 26), undefined);
        const evidence = runtime.evidence.at(-1);
        const args = { evidence_id: evidence.id, field: "result", offset: evidence.result.indexOf("8: ") };
        const page = standard.readEvidence(args);
        assert.equal(JSON.parse(page).content, evidence.result.slice(args.offset));
        runtime.recordTool("read_task_evidence", args, page, "completed");
        assert.match(standard.executionProgressNotice(), /repeated source or evidence already read/);
      });
      runtime.finish("partial");
    }
  }
  pass("unplanned inspection recognizes overlapping numbered ranges and evidence pages per file version");
  for (const scenario of ["truncated", "planning-off", "edited", "verified"]) {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement the new behavior and verify it.",
      executionMode: "standard", budgetScope: "task", limits: { tokens: 120_000 }, reviewReserve: 20_000 });
    const standard = new StandardTask(runtime);
    if (scenario !== "planning-off") standard.recordPlanningFallback("output_limit");
    await runtime.run(async () => {
      if (scenario === "edited" || scenario === "verified") {
        const file = `${scenario}-first-change.mjs`;
        await run(runtime, root, "write_file", { path: file, content: "import assert from 'node:assert/strict'; const ready = true; assert.equal(ready,true);" });
        if (scenario === "verified") {
          const input = path.join(root, file);
          const setup = { label: "fallback", shared_input_paths: [input] };
          const workspace = JSON.parse(await runtime.tool("create_check_workspace", setup,
            () => standard.controlTool("create_check_workspace", setup, async () => assert.fail("Workspace allocation does not use a shell"))));
          const args = { workspace_id: workspace.workspace_id, command: `node ../${file}`, input_paths: [input] };
          const result = await runtime.tool("run_task_check", args, () => standard.controlTool("run_task_check", args,
            (command, cwd) => executeTool("run_command", { command }, cwd)));
          assert.equal(JSON.parse(result).passed, true);
        }
      }
      const inspect = (round) => {
        runtime.recordTool("read_file", { path: `module-${round}.ts` }, `Source observation ${round}`, "completed");
        return standard.executionProgressNotice();
      };
      runtime.request(24_999, 256).settle(24_999);
      for (let round = 1; round <= 8; round++) assert.equal(inspect(round), undefined);
      runtime.request(1, 256).settle(1);
      const checkpoint = inspect(9);
      if (scenario === "truncated") assert.match(checkpoint, /Planning ended at its output limit.*smallest working slice/s);
      else if (scenario === "edited") assert.match(checkpoint, /Planning ended at its output limit.*Check the recorded change/s);
      else assert.equal(checkpoint, undefined);
      assert.equal(inspect(10), undefined);
    });
    runtime.finish("partial");
  }
  pass("a truncated budgeted planner prompts again after a quarter of working tokens only without current proof of the change");
  {
    const dir = path.join(root, "workspace-progress");
    fs.mkdirSync(dir);
    const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(dir, "example.ts"), "export const value = 1;\n");
    git("add", "--", "example.ts");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Base");
    const runtime = new TaskRuntime({ cwd: dir, request: "Create a feature branch, implement the change and verify it.",
      executionMode: "standard", budgetScope: "task", reviewReserve: 20_000, limits: { tokens: 250_000 } });
    const standard = new StandardTask(runtime);
    await runtime.run(async () => {
      runtime.recordTool("run_command", { command: "echo Switched to a new branch 'ghost'" }, "Switched to a new branch 'ghost'", "completed");
      assert.equal(standard.workspaceProgressNotice(), undefined, "an arbitrary command cannot establish branch creation");
      await run(runtime, dir, "run_command", { command: "git switch -c feature/progress main && git status --short --branch" });
      const branchId = runtime.evidence.at(-1).id;
      const branch = standard.workspaceProgressNotice();
      assert.match(branch, /"branch":"feature\/progress"/);
      assert.ok(branch.includes(branchId));
      assert.equal(standard.workspaceProgressNotice(), undefined, "ordinary read rounds do not emit another receipt");
      runtime.recordTool("edit_file", { path: "example.ts" }, JSON.stringify({ changed: false, sha256: "a".repeat(64) }), "completed");
      assert.equal(standard.workspaceProgressNotice(), undefined, "a no-op is not recorded as progress");
      const source = "export const value = 1;";
      const file = "example.ts";
      const edit = await run(runtime, dir, "edit_file", { path: file,
        expected_sha256: fileHash(source + "\n"), old_text: source, new_text: "export const value = 2;" });
      assert.equal(JSON.parse(edit).changed, true);
      const editId = runtime.evidence.at(-1).id;
      const receipt = standard.workspaceProgressNotice();
      assert.ok(receipt.includes(editId) && receipt.includes(branchId) && receipt.includes(file));
      assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), "export const value = 2;\n");

      const earlier = standardRuntimeNotice(branch, "workspace");
      const latest = standardRuntimeNotice(receipt, "workspace");
      const budget = standardRuntimeNotice("Budget warning is a separate notice.", true);
      const pending = standardRuntimeNotice("Run the latest checker before finishing.");
      const oldExchange = { role: "assistant", content: "Earlier source output. ".repeat(9_000) };
      const lastExchange = { role: "assistant", content: "Recent observation." };
      const transcript = [{ role: "system", content: "Runtime policy." }, { role: "user", content: runtime.originalRequest },
        earlier, latest, oldExchange, lastExchange, budget, pending];
      markPromptDispatched(transcript.slice(0, 6));
      await prepareContext({ messages: transcript, tools: [], capacity: 1_000_000, workingSet: true, reservedReview: true,
        remainingBudget: 200_000, createClient() { throw new Error("Unexpected model request"); } });
      assert.ok(!transcript.includes(oldExchange), "old source context was discarded");
      assert.ok(transcript.includes(latest), "keep the newest branch and edit receipt after it has been dispatched");
      assert.ok(!transcript.includes(earlier), "do not reintroduce older progress when packing a new prefix");
      assert.ok(transcript.includes(budget) && transcript.includes(pending), "workspace progress must not displace budget or next-action feedback");

      const restore = await run(runtime, dir, "run_command", { command: "git checkout -- example.ts" });
      const restoreId = runtime.evidence.at(-1).id;
      assert.doesNotMatch(restore, /\[Error:|\[exit code:/);
      assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), source + "\n");
      const changed = standard.workspaceProgressNotice();
      const state = JSON.parse(changed.split("\n").at(-1));
      assert.deepEqual(state.recent_completed_writes, []);
      assert.deepEqual(state.superseded_writes, [{ path: path.join(dir, file), evidence_id: editId, changed_version_observed_at: restoreId }]);
      assert.match(changed, /Inspect their current contents/);
      assert.equal(standard.workspaceProgressNotice(), undefined, "emit one correction per observed version change");
      assert.ok(latest.content.includes(receipt), "do not rewrite the already-dispatched progress message");
      const corrected = standardRuntimeNotice(changed, "workspace");
      const resumed = [...transcript, { role: "assistant", content: "More source inspection. ".repeat(8_000) }, corrected];
      await prepareContext({ messages: resumed, tools: [], capacity: 1_000_000, workingSet: true, reservedReview: true,
        remainingBudget: 200_000, createClient() { throw new Error("Unexpected model request"); } });
      assert.ok(resumed.includes(corrected), "the correction survives the next checkpoint");
      assert.ok(!resumed.includes(latest), "a discarded checkpoint must not resurrect a superseded receipt");
      assert.ok(runtime.evidence.some(entry => entry.id === editId), "earlier writes remain available in the evidence ledger");
    });
    runtime.finish("partial");
  }
  pass("Standard checkpoints carry confirmed branch creation and changed source through evidence churn");
  {
    const dir = path.join(root, "observed-project-scripts");
    fs.mkdirSync(dir);
    const file = path.join(dir, "package.json");
    const manifest = JSON.stringify({ packageManager: 'pnpm@10.0.0', typings: 'lib/index.d.ts', scripts: {
      build: 'tsc -p tsconfig.build.json', test: 'jest', publish: 'npm publish',
    } }, null, 2);
    fs.writeFileSync(file, manifest);
    const runtime = new TaskRuntime({ cwd: dir, request: 'Implement and verify a project change.', executionMode: 'standard',
      budgetScope: 'task', reviewReserve: 20_000, limits: { tokens: 250_000 } });
    const standard = new StandardTask(runtime);
    await runtime.run(async () => {
      const cat = { command: 'cd . && ls && cat package.json' };
      const output = `[stdout]\npackage.json\n${manifest}\n`;
      runtime.recordTool('run_command', cat, output.slice(0, -30), 'completed');
      runtime.recordTool('run_command', { command: 'cd nested && cat package.json' }, output, 'completed');
      assert.equal(standard.projectScriptsNotice(), undefined, 'an incomplete listing or different directory cannot establish scripts');
      runtime.recordTool('run_command', cat, output, 'completed');
      const evidenceId = runtime.evidence.at(-1).id;
      const message = standard.projectScriptsNotice();
      const evidence = JSON.parse(message.split('\n').at(-1)).observed_project_scripts;
      assert.deepEqual(evidence, { file, sha256: fileHash(manifest), evidence_id: evidenceId,
        scripts: { build: 'tsc -p tsconfig.build.json', test: 'jest' }, package_manager: 'pnpm@10.0.0' });
      runtime.recordTool('run_command', cat, output, 'completed');
      assert.equal(standard.projectScriptsNotice(), undefined);

      const originalNotice = standardRuntimeNotice(message, 'project-scripts');
      markPromptDispatched([originalNotice]);
      await run(runtime, dir, 'write_file', { path: 'example.ts', content: 'export const example = 1;\n' });
      const workspaceNotice = standardRuntimeNotice(standard.workspaceProgressNotice(), 'workspace');
      const longContext = { role: 'assistant', content: 'More source inspection. '.repeat(8_000) };
      const messages = [{ role: 'system', content: 'Use the recorded evidence.' }, { role: 'user', content: runtime.request },
        originalNotice, longContext, workspaceNotice];
      const compact = () => prepareContext({ messages, tools: [], capacity: 1_000_000, workingSet: true, reservedReview: true,
        remainingBudget: 200_000, createClient() { throw new Error('Unexpected model request'); } });
      await compact();
      assert.ok(!messages.includes(longContext), 'exercise a real context checkpoint');
      assert.ok(messages.includes(originalNotice), 'a later edit cannot displace the manifest advice');
      assert.ok(messages.includes(workspaceNotice), 'keep the recent workspace update too');
      assert.equal(standard.projectScriptsNotice(), undefined, 'ordinary edits do not repeat the script definitions');

      const failure = { command: 'npx tsc -p tsconfig.json --noEmit' };
      runtime.recordTool('run_command', failure, '[exit code: 2]', 'failed');
      const recovery = standard.projectScriptsNotice();
      assert.match(recovery, /choose a separate build or test/);
      assert.deepEqual(JSON.parse(recovery.split('\n').at(-1)).observed_project_scripts, evidence);
      runtime.recordTool('run_command', failure, '[exit code: 2]', 'failed');
      assert.equal(standard.projectScriptsNotice(), undefined);

      const ownImport = "examples/typed/src/index.ts(2,57): error TS2307: Cannot find module '../../..' or its corresponding type declarations.";
      const missingDependency = "src/index.ts:2:57 - error TS2307: Cannot find module 'dependency' or its corresponding type declarations.";
      runtime.recordTool('run_command', failure, missingDependency, 'failed');
      assert.equal(standard.projectScriptsNotice(), undefined, 'unrelated missing imports do not call for a project build');
      runtime.recordTool('run_command', { command: 'pnpm run build' }, ownImport, 'failed');
      assert.equal(standard.projectScriptsNotice(), undefined, 'a failed build should not trigger the same build again');
      fs.mkdirSync(path.join(dir, 'lib'));
      const declaration = path.join(dir, 'lib', 'index.d.ts');
      fs.writeFileSync(declaration, 'export declare const example: number;');
      runtime.recordTool('run_command', failure, ownImport, 'failed');
      assert.equal(standard.projectScriptsNotice(), undefined, 'the declared output already exists');
      fs.unlinkSync(declaration);
      const colored = "\u001b[96mexamples/typed/src/index.ts\u001b[0m:\u001b[93m2\u001b[0m:\u001b[93m57\u001b[0m - \u001b[91merror\u001b[0m TS2307: Cannot find module '../../..' or its corresponding type declarations.";
      runtime.recordTool('run_command', failure, colored, 'failed');
      const buildRecovery = standard.projectScriptsNotice();
      assert.match(buildRecovery, /Run "pnpm run build" from the project root/);
      assert.deepEqual(JSON.parse(buildRecovery.split('\n').at(-1)).missing_declaration_at_failed_check,
        { evidence_id: runtime.evidence.at(-1).id, declaration_path: path.join('lib', 'index.d.ts'), build_command: 'pnpm run build' });
      runtime.recordTool('run_command', failure, ownImport, 'failed');
      assert.equal(standard.projectScriptsNotice(), undefined, 'repeat failures retain the same recovery notice');

      fs.writeFileSync(file, '{"scripts":{"build":"node new-build.cjs"}}');
      runtime.recordTool('run_command', failure, '[exit code: 2]', 'failed');
      const invalidation = standardRuntimeNotice(standard.projectScriptsNotice(), 'project-scripts');
      assert.match(invalidation.content, /package\.json changed/);
      assert.doesNotMatch(invalidation.content, /new-build/);
      messages.push(longContext, invalidation);
      await compact();
      assert.ok(messages.includes(invalidation));
      assert.ok(!messages.includes(originalNotice), 'the checkpoint cannot revive superseded script advice');
      assert.equal(standard.projectScriptsNotice(), undefined, 'no repeated invalidation for the same unobserved manifest');
      await run(runtime, dir, 'read_file', { path: 'package.json' });
      const refreshed = JSON.parse(standard.projectScriptsNotice().split('\n').at(-1)).observed_project_scripts;
      assert.deepEqual(refreshed.scripts, { build: 'node new-build.cjs' });
      assert.notEqual(refreshed.sha256, evidence.sha256);
      assert.equal(runtime.evidence.find(item => item.id === evidenceId).result, output);
    });
    runtime.finish('partial');
  }
  pass('Standard keeps current package scripts through edits and checkpoints and invalidates stale script advice');
  {
    const runtime = new TaskRuntime({ cwd: root, request: "Inspect, implement and verify the change." });
    const standard = new StandardTask(runtime);
    const phases = [
      { title: "Inspect dependencies", kind: "inspect", status: "active" },
      { title: "Implement the protocol change", kind: "implement", status: "pending", targets: ["protocol.ts"] },
      { title: "Implement the reporting change", kind: "implement", status: "pending" },
    ];
    runtime.plan = { goal: "Implement reviewed changes", steps: phases };
    let step = { role: "user", content: phases[0].title };
    const mixedRound = (round) => {
      runtime.recordTool("read_file", { path: `module-${round}.ts` }, `Source observation ${round}`, "completed");
      runtime.recordTool("run_command", { command: "git status --short" }, "No source edits recorded", "completed");
      return standard.executionProgressNotice(step);
    };
    standard.executionProgressNotice(step);
    for (let round = 0; round < 13; round++) assert.equal(mixedRound(round), undefined);

    phases[0].status = "done";
    phases[1].status = "active";
    step = { role: "user", content: phases[1].title };
    standard.executionProgressNotice(step);
    const protocol = "export const protocol = 1;";
    const protocolPath = path.join(root, "protocol.ts");
    fs.writeFileSync(protocolPath, protocol);
    const unchanged = await run(runtime, root, "edit_file", { path: protocolPath, expected_sha256: fileHash(protocol),
      old_text: protocol, new_text: protocol });
    assert.equal(JSON.parse(unchanged).changed, false);
    assert.equal(standard.executionProgressNotice(step), undefined);
    await run(runtime, root, "write_file", { path: "protocol-check.mjs", content: "export {};" });
    assert.equal(standard.executionProgressNotice(step), undefined);
    for (let round = 0; round < 9; round++) assert.equal(mixedRound(round), undefined);
    assert.match(mixedRound(9), /implementation step.*without a recorded file edit/,
      "a no-op and a write outside the planned targets leave the implementation reminder active");
    assert.equal(mixedRound(10), undefined, "one reminder per implementation step");

    phases[1].status = "done";
    phases[2].status = "active";
    step = { role: "user", content: phases[2].title };
    standard.executionProgressNotice(step);
    const changedPath = path.join(root, "reported.ts");
    await run(runtime, root, "write_file", { path: changedPath, content: "export const updated = true;" });
    assert.equal(standard.executionProgressNotice(step), undefined);
    for (let round = 0; round < 13; round++) assert.equal(mixedRound(round), undefined,
      "an observed edit removes the need for a first-change reminder");
    runtime.finish("partial");
  }
  pass("mixed diagnostics trigger a scoped first-edit reminder while recorded edits and inspection steps do not");

  {
    const runtime = new TaskRuntime({ cwd: root, request: "Implement and verify both behavior changes.",
      executionMode: "standard", limits: { tokens: 120_000 }, reviewReserve: 20_000 });
    const standard = new StandardTask(runtime);
    const phases = [
      { title: "Implement the core behavior", kind: "implement", status: "active", targets: ["core.ts"] },
      { title: "Implement the reporting behavior", kind: "implement", status: "pending", targets: ["report.ts"] },
    ];
    runtime.plan = { goal: "Verify both behaviors", steps: phases };
    await runtime.run(async () => {
      let step = { role: "user", content: phases[0].title };
      assert.equal(standard.executionProgressNotice(step), undefined);
      const toolAfterUsage = (tokens, name, file, result = "Recorded fixture evidence") => {
        runtime.request(tokens, 256).settle(tokens);
        runtime.recordTool(name, { path: file }, result, "completed");
        return standard.executionProgressNotice(step);
      };
      assert.equal(toolAfterUsage(24_000, "write_file", "verify.mjs"), undefined);
      assert.match(toolAfterUsage(1_000, "edit_file", "core.ts", '{"changed":false}'),
        /25000 working tokens without a recorded file edit to a planned file.*end-to-end slice/s);
      assert.equal(toolAfterUsage(1_000, "read_file", "core.ts"), undefined, "one budget reminder per implementation step");
      phases[0].status = "done";
      phases[1].status = "active";
      step = { role: "user", content: phases[1].title };
      assert.equal(standard.executionProgressNotice(step), undefined);
      assert.equal(toolAfterUsage(20_000, "edit_file", "report.ts"), undefined,
        "an edit to the planned file takes precedence over budget advice");
    });
    runtime.finish("partial");
  }
  pass("implementation budget advice tracks the active step and the planned file, distinguishes checker edits and fires once");

  // Exercise actual Web and terminal loops: new check controls, shared approval
  // normalization, independent read callback, and real selected API Max settings.
  const {createWebSession} = await import('../dist/web/session.js');
  const {ChatScreen} = await import('../dist/screens/chat.js');
  const {defaultState} = await import('../dist/state.js');
  const config = await import('../dist/config.js');
  const model = {name:'deepseek-flash',url:'https://fixture.invalid/v1',api_key:'fixture-only',context_window:1_000_000,supports_json_output:true};
  process.env.NEUTRINO_PLAN = "on";
  config.saveModels({providers:[{name:'DeepSeek',models:[model]}]});
  config.saveConfig({...config.loadConfig(),selected_provider:'DeepSeek',selected_model:model.name,selected_intensity:'Max',plan_first:true,task_budget_scope:'task',task_max_tokens:2_000_000,task_max_requests:100,task_max_tools:100,
    task_max_output_tokens:32_768,task_review_reserve_tokens:500_000});
  const response = (content='',calls=[],finishReason='stop',promptTokens=100) => new Response(`data: ${JSON.stringify({choices:[{delta:{content,tool_calls:calls.map((c,index)=>({index,id:`c-${index}`,type:'function',function:{name:c.name,arguments:JSON.stringify(c.args)}}))},finish_reason:finishReason}],usage:{prompt_tokens:promptTokens,completion_tokens:80,total_tokens:promptTokens+80}})}\n\ndata: [DONE]\n\n`,{headers:{'Content-Type':'text/event-stream'}});
  const tool = (name,args) => ({name,args:{...args,reason:'Verify the requested local fixture'}});
  results.driver_results=[];
  for (const [kind, scenario] of [['web', 'planned'], ['terminal', 'planned'], ['web', 'branch-and-inspect'], ['terminal', 'branch-and-inspect'],
    ['web', 'closeout'], ['terminal', 'closeout'],
    ['web', 'planner-fallback'], ['terminal', 'planner-fallback'], ['web', 'planner-unusable'], ['terminal', 'planner-unusable']]) {
    const closeout = scenario === 'closeout';
    const plannerUnusable = scenario === 'planner-unusable';
    const plannerFallback = scenario === 'planner-fallback' || plannerUnusable;
    const branchAndInspect = scenario === 'branch-and-inspect';
    const groupedPlan = kind === 'web' || !closeout;
    const d=path.join(root, `driver-${kind}-${scenario}`); fs.mkdirSync(d);
    const program=path.join(d,'program.mjs');
    const unread = path.join(d, 'unread-input.json');
    fs.writeFileSync(unread, '{}');
    const observations = Array.from({ length: 8 }, (_, index) => `// observation ${index + 1}`);
    fs.writeFileSync(program, ['export const answer = 0;', ...observations, ''].join('\n'));
    const git = (...args) => execFileSync('git', args, { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    let branchBase;
    if (branchAndInspect) {
      git('init', '-b', 'main');
      git('add', 'program.mjs');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture base');
      branchBase = git('rev-parse', 'HEAD');
    }
    const request = branchAndInspect ? 'Create a feature branch from main and implement the answer as 42.\n\nVerify the actual program.'
      : 'Implement the answer as 42.\n\nVerify the actual program.';
    let planningCalls=0,stage=0,reviewCalls=0,checkId,approvalReads=0,approvalChecks=0,rejectedChecks=0,unobservedChecks=0,reviewPrefix;
    let session, remainingAfterCheck;
    globalThis.fetch=async(url,init)=>{
      assert.equal(new URL(String(url)).hostname,'fixture.invalid');
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer fixture-only');
      const body=JSON.parse(init.body);
      const isPlanner = body.messages[0].content.startsWith("You are Neutrino's planning agent.");
      assert.equal(body.model,'deepseek-flash');
      assert.equal(body.reasoning_effort, isPlanner ? undefined : 'max');
      assert.equal(body.thinking.type, isPlanner ? 'disabled' : 'enabled');
      const isReviewer = body.messages[0].content.includes('independent completion reviewer for Standard');
      assert.deepEqual(body.response_format, isPlanner || isReviewer ? { type: 'json_object' } : undefined);
      if (isPlanner || isReviewer || !closeout || stage < 13) assert.equal(body.max_tokens, isPlanner ? 8192 : 32_768);
      else assert.ok(body.max_tokens >= 4096 && body.max_tokens < 32_768);
      if (isPlanner) {
        planningCalls++;
        assert.match(body.messages[0].content, /public entry point.*one working path and a focused check/);
        if (plannerUnusable) return response(JSON.stringify({ summary: 'I will think about how to approach this request.' }));
        if (plannerFallback) return response('', [], 'length');
        // Exercise both planner JSON with typed steps and older untyped plans.
        const workGroup = "callable exported answer";
        const implementation = { title: "Implement and verify the answer", ...(groupedPlan ? {
          kind: "implement", work_group: workGroup, targets: [program], acceptance_criteria: ["Expose the answer through the public module"],
        } : {}) };
        const supporting = groupedPlan ? [{ title: "Exercise the module through an actual checker", kind: "implement",
          work_group: workGroup, targets: ["verify.mjs"], acceptance_criteria: ["Assert the exported value is 42"] }] : [];
        const opening = branchAndInspect ? { title: "Create a feature branch from main and inspect the program", kind: "deliver",
          detail: "Run git switch -c fixture-implementation from main, then read program.mjs." }
          : { title: "Inspect the starting program", kind: "inspect" };
        return response(JSON.stringify({ steps: [opening, implementation, ...supporting] }));
      }
      if(isReviewer) {
        reviewCalls++;const data=standardReviewPayload(body.messages.slice(1));
        const proof=data.evidence.find(e=>e.name==='run_task_check');
        assert.equal(proof.freshness.current,true);assert.match(proof.freshness.binding.checker_source.text,/answer,42/);
        assert.equal(body.tools,undefined);
        if(reviewCalls===1) {
          reviewPrefix=body.messages;
          return response(JSON.stringify({read_requests:[{path:program,start_line:1,end_line:2}],reason:'Inspect the delivered implementation independently'}));
        }
        assert.equal(reviewCalls,2);assert.match(data.inspections[0].content,/answer = 42/);
        assert.deepEqual(body.messages.slice(0, -2),reviewPrefix);
        assert.deepEqual(body.messages.slice(-2).map(message=>message.role),['assistant','user']);
        assert.equal(JSON.parse(body.messages.at(-1).content).inspections.length,1);
        return response(JSON.stringify({...accept,scope_assessments:[{check_id:checkId,dependencies_complete:true,reason:'Actual checker source only imports the bound module and Node assertions'}]}));
      }
      assert.match(body.messages[0].content, /working path through the affected entry point.*focused behavioral check/);
      const record = name => [...body.messages].reverse().find(m=>m.role==='tool'&&m.content.includes(name));
      const actorRound = stage++;
      const noticeText = plannerFallback ? 'Recent file lookups were followed' : 'Recent tool rounds';
      const notices = body.messages.filter(message => message.role === 'user' && message.content.includes(noticeText));
      if (branchAndInspect) {
        const directive = body.messages.find(message => message.content?.includes('Current step 1: Implement and verify the answer'))?.content;
        assert.match(directive ?? '', /1\. Create a feature branch[\s\S]*Verify the current branch before editing[\s\S]*2\. Implement and verify the answer/);
        if (actorRound === 0) {
          assert.equal(git('branch', '--show-current'), 'main');
          return response('', [tool('run_command', { command: 'git switch -c fixture-implementation' })]);
        }
        if (actorRound === 1) {
          assert.equal(git('branch', '--show-current'), 'fixture-implementation');
          assert.equal(git('rev-parse', 'HEAD'), branchBase);
          assert.ok(body.messages.some(message => message.content?.includes('"last_confirmed_branch_creation":{"branch":"fixture-implementation"')));
          return response('', [tool('read_file', { path: program, start_line: 1, end_line: 1 })]);
        }
      }
      if (plannerFallback && actorRound < 4) {
        assert.equal(notices.length, 0);
        assert.ok(!body.messages.some(message => message.content?.includes('Current step ')));
        const handoff = plannerUnusable ? 'Planning returned no usable outline.' : 'Planning reached its output limit before producing a usable outline.';
        assert.equal(body.messages.filter(message => message.content?.includes(handoff)).length, 1);
        if (actorRound % 2 === 0) {
          return response('', [tool('read_file', { path: program, start_line: 2 * actorRound + 1, end_line: 2 * actorRound + 4 })]);
        }
        const evidenceId = /\[Task evidence: ([^;]+);/.exec(record('[File ').content)[1];
        return response('', [tool('read_task_evidence', { evidence_id: evidenceId, field: 'result', offset: 0 })]);
      }
      if (!plannerFallback && !branchAndInspect && actorRound < 2) {
        assert.equal(notices.length, 0);
        assert.ok(body.messages.some(message => message.content?.includes('Current step 1: Inspect the starting program')));
        if (actorRound === 1) return response('The initial value is zero.');
        return response('', [tool('read_file', { path: program, start_line: 1, end_line: 1 })]);
      }
      const implementationRound = actorRound - 2;
      if (!plannerFallback && !branchAndInspect && implementationRound < observations.length) {
        assert.equal(notices.length, 0);
        assert.ok(body.messages.some(message => message.content?.includes('Current step 2: Implement and verify the answer')));
        if (groupedPlan) assert.ok(body.messages.some(message => message.role === "user" &&
          message.content?.includes("Acceptance criteria for this step:") && message.content.includes("Assert the exported value is 42")));
        const line = implementationRound + 2;
        return response('', [tool('read_file', { path: program, start_line: line, end_line: line })]);
      }
      if (!branchAndInspect && (!closeout || stage < 14)) assert.equal(notices.length, 1, 'progress notice is sent before the edit');
      const workRound = branchAndInspect ? actorRound - 2 : plannerFallback ? actorRound - 4 : implementationRound - observations.length;
      switch(workRound) {
        case 0:
          for(const name of ['create_check_workspace','run_task_check','finish_standard_task']) assert.ok(body.tools.some(t=>t.function.name===name));
          assert.match(body.messages.at(-1).content, branchAndInspect ? /export const answer = 0/ :
            plannerFallback ? /one read_file call per file/ : /make the smallest supported edit/);
          return response('Prepare focused verification',[tool('create_check_workspace',{label:'actual driver check'})]);
        case 1: {
          const workspace=JSON.parse(record('workspace_id').content.split('\n[Task evidence:')[0]);
          return response('Small edit and retained checker',[tool('edit_file',{path:program,expected_sha256:fileHash(fs.readFileSync(program)),old_text:'answer = 0',new_text:'answer = 42'}),tool('write_file',{path:path.join(workspace.path,'verify.mjs'),content:`import assert from 'node:assert/strict';import {answer} from ${JSON.stringify(pathToFileURL(program).href)};assert.equal(answer,42);console.log('driver scoped oracle passed')`})]);
        }
        case 2: {
          if (branchAndInspect) {
            const progress = body.messages.findLast(message => message.content?.includes('Recorded workspace progress.'));
            const state = JSON.parse(progress?.content.split('\n').at(-1) ?? '{}');
            assert.equal(state.last_confirmed_branch_creation.branch, 'fixture-implementation');
            assert.deepEqual(state.recent_completed_writes.map(edit => edit.path), [program]);
          }
          const workspace=JSON.parse(record('workspace_id').content.split('\n[Task evidence:')[0]);
          const args = { workspace_id:workspace.workspace_id, command:'node verify.mjs', input_paths:[program],
            requirement_ids:requirementInventory(request).map(requirement=>requirement.id) };
          if (closeout) {
            const brief = body.messages.filter(message => message.role === 'system' || message.content === request);
            // Keep the simulated historical spend fixed when the driver's initial
            // tool descriptions change. Closeout still receives the actual wire schema.
            const originalTools = new Map(getToolDefinitions({ preciseEditing: true }).map(tool => [tool.function.name, tool]));
            const referenceTools = body.tools.map(tool => originalTools.get(tool.function.name) ?? tool);
            remainingAfterCheck = inputTokenBound({ messages: brief, tools: referenceTools }) + 4096 + 512 - 1050;
          }
          return response('Verify', [tool('run_task_check', { ...args, command: 'node verify.mjs | node -e "process.exit(0)"' }),
            tool('run_task_check', { ...args, command: 'node -e "process.exit(0)"', input_paths: [unread] }),
            tool('run_task_check', args)], 'stop', closeout ? 12_000 : 100);
        }
        case 3: {
          if (closeout) {
            const lastCheck = session.taskRuntime.evidence.findLast(entry => entry.name === 'run_task_check' && entry.status === 'completed');
            checkId = JSON.parse(lastCheck.result).check_id;
            const evidenceContext = body.messages.filter(message => message.role !== 'system').map(message => message.content).join('\n');
            assert.ok(evidenceContext.includes(checkId) && evidenceContext.includes('driver scoped oracle passed'),
              `the closeout actor must receive the current successful check ID and result: ${evidenceContext.slice(-2200)}`);
            assert.match(evidenceContext, /Final working allowance at this checkpoint: \d+ tokens before independent review/);
            assert.ok(body.tools.some(tool => tool.function.name === 'finish_standard_task'));
          } else {
            assert.match(record('hide a failing exit status')?.content ?? '', /Not executed:/);
            assert.match(record('unread-input.json')?.content ?? '', /Not executed: Check inputs must first be observed/);
            const proof=record('driver scoped oracle passed');assert.ok(proof,JSON.stringify(body.messages.slice(-5)));
            const value=JSON.parse(proof.content.split('\n[Task evidence:')[0]);assert.equal(value.passed,true);checkId=value.check_id;
          }
          return response('',[tool('finish_standard_task',{status:'completed',report:'Actual program and independent review passed',unresolved:[],artifact_paths:[program],checks:requirementInventory(request).map(r=>({requirement_id:r.id,detail:'Real scoped oracle',evidence_ids:[]}))})]);
        }
        default:throw new Error('Unexpected fixture actor call '+stage+' in '+kind);
      }
    };
    if(kind==='web'){session=createWebSession(d,{provider:'DeepSeek',model,intensity:'Max'});session.start();}
    else {
      session=new ChatScreen('');session.app={width:100,height:30,state:{...defaultState(),selectedProvider:'DeepSeek',selectedModelName:model.name,selectedModelUrl:model.url,selectedModelApiKey:model.api_key,selectedModelStreaming:true,selectedIntensity:'Max'},render(){},popScreen(){},showToast(){},bell(){}};
      session.loadedCwd=d;session.loadedModel=model.name;session.loadedProvider='DeepSeek';session.loadedIntensity='Max';session.onActivate();
    }
    const originalApproval=session.requestApproval;
    session.requestApproval=async function(name,args,context){
      if(name==='read_file'&&args.reason.startsWith('Independent completion review'))approvalReads++;
      const decision = await originalApproval.call(this,name,args,context);
      if (name === 'run_task_check') {
        assert.ok(path.basename(args.cwd).startsWith('.neutrino-check-'));
        if (args.command.includes('|')) {
          assert.equal(decision.source, 'input');
          assert.equal(decision.approved, false);
          rejectedChecks++;
        } else if (args.input_paths.includes(unread)) {
          assert.equal(decision.source, 'input');
          assert.equal(decision.approved, false);
          unobservedChecks++;
        } else {
          assert.equal(args.command, 'node verify.mjs');
          assert.equal(decision.approved, true);
          approvalChecks++;
          if (closeout) {
            const runtime = session.taskRuntime;
            // Carry the spend of earlier actor turns without replaying their model calls.
            const settledEarlierWork = runtime.remainingRequestTokens() - remainingAfterCheck;
            runtime.request(settledEarlierWork - 1, 1).settle(settledEarlierWork);
          }
        }
      }
      return decision;
    };
    try {
      session.liveSend(request);const stop=Date.now()+15000;
      while(session.liveMeta().busy){assert.ok(Date.now()<stop,'New Standard driver integration timed out');await new Promise(r=>setTimeout(r,5));}
      const snapshot=session.liveMeta().task;
      assert.equal(snapshot.state,'completed',JSON.stringify(session.messages.slice(-3)));
      assert.equal(snapshot.standard.semanticReviews,1);assert.equal(snapshot.standard.reviewRequests,2);assert.equal(snapshot.standard.inspectionReads,1);
      assert.equal(stage, branchAndInspect ? 6 : plannerFallback ? 8 : 14);
      assert.equal(snapshot.counts.modelRequests, stage + (closeout ? 4 : 3));
      assert.equal(planningCalls,1);assert.equal(approvalReads,1);assert.equal(approvalChecks,1);
      assert.equal(rejectedChecks, 1);
      assert.equal(unobservedChecks, 1);
      if (plannerFallback) assert.equal(session.plan, null);
      else assert.deepEqual(session.plan.steps.map(step => step.status), branchAndInspect ? ["done"] : ["done", "done"]);
      assert.match(fs.readFileSync(program,'utf8'),/answer = 42/);
      results.driver_results.push({driver:kind,closeout,branch_and_inspect:branchAndInspect,planner_fallback:plannerFallback,passed:true,state:snapshot.state,fixture_model_requests:snapshot.counts.modelRequests,review_requests:reviewCalls,approved_review_reads:approvalReads,approved_scoped_checks:approvalChecks,model:'deepseek-flash',actual_api_effort:'max',thinking:'enabled',output_ceiling:32_768});
    }finally{kind==='web'?session.dispose():session.onDeactivate();}
    pass(`${kind} ${scenario}: real edit, check preflight, direct check and independent review`);
  }
  globalThis.fetch=async()=>{throw new Error('No external provider authorized');};
  results.passed = true;
  if (process.env.NEUTRINO_STANDARD_REVISION_RESULTS) fs.writeFileSync(process.env.NEUTRINO_STANDARD_REVISION_RESULTS, JSON.stringify(results, null, 2) + "\n");
  console.log("STANDARD P0-P4 REVISION REGRESSION PASSED; real providers=0");
} finally {
  if (process.env.NEUTRINO_STANDARD_REVISION_FIXTURES) {
    const destination = path.join(process.env.NEUTRINO_STANDARD_REVISION_FIXTURES, path.basename(root));
    fs.mkdirSync(path.dirname(destination), {recursive:true}); fs.cpSync(root, destination, {recursive:true});
  }
  globalThis.fetch = oldFetch; os.homedir = oldHome; delete process.env.NEUTRINO_REVISION_CHECK_ENV;
  fs.rmSync(root, { recursive: true, force: true });
}
