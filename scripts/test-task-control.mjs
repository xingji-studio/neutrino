import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TaskController, TaskStore } from "../dist/tasks/controller.js";

if (process.argv[2] === "--crash-at-retirement") {
  const link = fs.linkSync;
  fs.linkSync = (source, target) => {
    link(source, target);
    if (path.basename(target).startsWith("retired-")) process.exit(42);
  };
  new TaskController(process.argv[3], "crashing-recovery", "continue");
  assert.fail("The recovery process should exit after publishing its retirement claim");
} else if (process.argv[2] === "--owner") {
  const owner = new TaskController(process.argv[3], "child-attempt", "Build the complete original task");
  if (process.argv[4]) owner.event("tool_started", { id: "in-flight", name: process.argv[4], arguments: { path: "fixture" } });
  process.send({ ready: true });
  setInterval(() => {}, 60000);
} else {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "neutrino-control-"));
  process.env.NEUTRINO_HOME = path.join(fixture, "home");
  const children = new Set();
  async function startOwner(directory, tool) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--owner", directory, ...(tool ? [tool] : [])],
      { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    children.add(child);
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Owner startup timed out")), 10000);
      child.once("message", () => { clearTimeout(timeout); resolve(); });
      child.once("exit", () => { clearTimeout(timeout); reject(new Error("Owner exited before ready")); });
      child.once("error", reject);
    });
    return child;
  }
  async function kill(child) {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL"); await exited; children.delete(child);
  }
  try {
    const directory = path.join(fixture, "lease");
    const child = await startOwner(directory);
    assert.throws(() => new TaskController(directory, "duplicate", "continue"), { code: "task_owned" });
    await kill(child);
    const resumed = new TaskController(directory, "next-attempt", "继续");
    assert.equal(resumed.spec.objective, "Build the complete original task");
    const taskId = resumed.spec.taskId;
    resumed.finish("partial");
    const retry = new TaskController(directory, "retry", "开始？");
    assert.equal(retry.spec.taskId, taskId);
    retry.finish("completed");
    const next = new TaskController(directory, "new", "Create a different task");
    assert.notEqual(next.spec.taskId, taskId); next.finish("completed");
    console.log("ok single writer, forced worker death, original objective and stable task identity");

    for (const mode of ["crash", "legacy", "release"]) {
      const retiring = path.join(fixture, `retirement-${mode}`);
      await kill(await startOwner(retiring));
      const lock = path.join(retiring, "owner.lock");
      const old = JSON.parse(fs.readFileSync(lock, "utf8"));
      const claim = path.join(retiring, "retired-" + createHash("sha256").update(old.leaseId).digest("hex"));
      if (mode === "legacy") {
        fs.writeFileSync(claim, "");
        assert.throws(() => new TaskController(retiring, "legacy-race", "continue"), { code: "legacy_retirement_owner_unknown" });
        assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).leaseId, old.leaseId);
        assert.equal(fs.readFileSync(claim, "utf8"), "");
        // This fixture controls the earlier process and waited for its exit.
        fs.unlinkSync(claim);
      } else if (mode === "release") {
        const unlink = fs.unlinkSync;
        fs.unlinkSync = file => {
          if (file === lock) throw new Error("could not retire the lease");
          unlink(file);
        };
        try { assert.throws(() => new TaskController(retiring, "failed-retirement", "continue"), /could not retire the lease/); }
        finally { fs.unlinkSync = unlink; }
        assert.equal(JSON.parse(fs.readFileSync(claim, "utf8")).pid, process.pid);
        assert.ok(fs.existsSync(claim + ".released"), "failure releases the claim without replacing its owner record");
      } else {
        const claimant = new TaskController(path.join(fixture, "live-claimant"), "claimant", "Retire an older owner");
        fs.writeFileSync(claim, JSON.stringify(claimant.owner));
        try {
          assert.throws(() => new TaskController(retiring, "racing", "continue"), { code: "recovery_in_progress" });
          assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).leaseId, old.leaseId);
        } finally {
          claimant.finish("partial");
          fs.unlinkSync(claim);
        }
        const crash = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--crash-at-retirement", retiring],
          { encoding: "utf8", timeout: 10000, windowsHide: true });
        assert.equal(crash.status, 42, crash.stderr);
        assert.ok(JSON.parse(fs.readFileSync(claim, "utf8")).leaseId);
      }
      assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).leaseId, old.leaseId);
      const resumed = new TaskController(retiring, "after-retirement-crash", "continue");
      try {
        resumed.check();
        assert.throws(() => new TaskController(retiring, "duplicate", "continue"), { code: "task_owned" });
      } finally { resumed.finish("partial"); }
    }
    console.log("ok identifiable retirement claims recover and an ambiguous legacy claim leaves the previous lease intact");

    const unsafeDir = path.join(fixture, "unknown");
    await kill(await startOwner(unsafeDir, "run_command"));
    assert.throws(() => new TaskController(unsafeDir, "unsafe-retry", "继续"), { code: "tool_outcome_unknown" });
    const unsafe = new TaskStore(unsafeDir);
    assert.equal(unsafe.record.state, "blocked");
    assert.equal(unsafe.unknownTools()[0].id, "in-flight");
    console.log("ok unknown command side effects block recovery instead of replaying");

    const readDir = path.join(fixture, "read");
    await kill(await startOwner(readDir, "read_file"));
    const read = new TaskController(readDir, "safe-retry", "继续");
    assert.equal(read.store.pendingTools().length, 0);
    read.event("tool_started", { id: "read2", name: "read_file", arguments: {} });
    assert.throws(() => read.event("finished", { state: "completed" }), { code: "pending_tools" });
    read.event("tool_finished", { id: "read2", name: "read_file", arguments: {}, result: "content", status: "completed" });
    read.finish("completed");
    console.log("ok read-only recovery reconciles interruption and pending reads prevent completion");

    fs.appendFileSync(path.join(readDir, "events.jsonl"), '{"torn":');
    const torn = new TaskController(readDir, "after-torn", "New task");
    torn.finish("completed");
    assert.equal(new TaskStore(readDir).record.attemptId, "after-torn");
    const corruptFile = path.join(readDir, "events.jsonl");
    const text = fs.readFileSync(corruptFile, "utf8");
    fs.writeFileSync(corruptFile, text.replace('"version":1', '"version":2'));
    assert.throws(() => new TaskController(readDir, "corrupt", "continue"), { code: "task_store_corrupt" });
    console.log("ok torn tail recovery and checksum failure prevent fabricated task success");

    const { TaskRuntime } = await import("../dist/llm/runtime.js");
    const persistence = path.join(fixture, "persistence");
    const runtime = new TaskRuntime({ request: "Write a fixture", journalDir: persistence });
    const fsync = fs.fsyncSync;
    let executed = false, syncFailed = false;
    fs.fsyncSync = fd => {
      if (syncFailed) return fsync(fd);
      syncFailed = true;
      throw new Error("injected disk failure after append");
    };
    try {
      await runtime.run(() => runtime.tool("write_file", { path: "fixture" }, async () => { executed = true; return "wrote"; }));
      assert.equal(executed, false);
      assert.throws(() => runtime.check(), /could not be persisted/);
    } finally { fs.fsyncSync = fsync; runtime.finish("blocked"); }
    assert.equal(runtime.snapshot().state, "blocked");
    const reopened = new TaskStore(path.join(persistence, "controller"));
    assert.equal(reopened.record.state, "blocked");
    assert.equal(reopened.pendingTools().length, 0);
    console.log("ok a failed sync prevents execution and the blocked attempt stays recoverable");

    const uncertainDir = path.join(fixture, "uncertain-tail");
    const uncertain = new TaskController(uncertainDir, "uncertain", "Check the fixture");
    const truncate = fs.ftruncateSync;
    fs.fsyncSync = () => { throw new Error("injected disk failure after append"); };
    fs.ftruncateSync = () => { throw new Error("injected rollback failure"); };
    try {
      assert.throws(() => uncertain.event("model_started", { request: 1, inputTokens: 10, outputTokens: 10 }), /disk failure/);
    } finally { fs.fsyncSync = fsync; fs.ftruncateSync = truncate; }
    assert.throws(() => uncertain.finish("blocked"), { code: "task_store_write_uncertain" });
    assert.equal(new TaskStore(uncertainDir).record.phase, "model");
    const fresh = new TaskController(uncertainDir, "fresh", "Check the fixture");
    fresh.finish("completed");
    assert.equal(new TaskStore(uncertainDir).record.attemptId, "fresh");
    console.log("ok an uncertain transaction tail fences the writer until the journal is reread");
    const { WebSession } = await import("../dist/web/session.js");
    const { loadSession, saveSession, sessionDir } = await import("../dist/config.js");
    const { recoverStoredTasks } = await import("../dist/tasks/recovery.js");
    const { GoalController } = await import("../dist/goal.js");
    const rawInput = "Verify the updated example.";
    const goals = new GoalController();
    goals.handle("/goal Verify all examples.", false);
    const goal = goals.snapshot();
    const wrapped = goals.request(rawInput);
    const saveInterrupted = (id, latestInput, state, goal = null, legacyExit = false, pendingInput = null) => {
      const attemptId = randomUUID();
      const spec = { taskId: randomUUID(), revision: 1, objective: goal ? wrapped : rawInput, latestInput };
      const owner = { pid: process.pid, instance: randomUUID(), startedAt: new Date().toISOString(), leaseId: randomUUID() };
      const saved = { rootRunId: attemptId, state: "running", spec, counts: {}, limits: {} };
      saveSession([{ role: "user", content: rawInput }], "fixture", "Fixture", "High", fixture, id,
        undefined, undefined, undefined, undefined, "standard", undefined, "ptc", saved, undefined, undefined, goal,
        { pending_input: pendingInput });
      const store = new TaskStore(path.join(sessionDir("standard"), "tasks", id, "controller"));
      const record = { spec, attemptId, owner, state, phase: "model", at: new Date().toISOString() };
      store.commit(record, state === "cancelling" ? "cancelling" : "attempt_started", {});
      if (legacyExit) store.commit({ ...record, state: "interrupted", reason: "process_exit:1" }, "attempt_ended", {});
      return store;
    };
    const race = saveInterrupted("owner-starting", rawInput, "running");
    const liveLock = path.join(race.directory, "owner.lock");
    const link = fs.linkSync;
    let observedLiveOwner = false;
    fs.linkSync = (source, target) => {
      link(source, target);
      if (target !== liveLock) return;
      observedLiveOwner = true;
      assert.equal(new TaskStore(race.directory).record.attemptId, race.record.attemptId);
      assert.equal(recoverStoredTasks().some(candidate => candidate.source.id === "owner-starting"), false);
      assert.equal(loadSession("owner-starting").task_run.state, "running");
    };
    try {
      const starting = new TaskController(race.directory, "current-owner", rawInput);
      starting.finish("completed");
      assert.ok(observedLiveOwner, "recovery ran between lease acquisition and the first transaction");
    } finally { fs.linkSync = link; }
    console.log("ok recovery leaves the session alone when a live owner is still starting");

    saveInterrupted("durable-pause", rawInput, "cancelling");
    saveInterrupted("legacy-pause-exit", rawInput, "cancelling", null, true);
    saveInterrupted("legacy-goal-input", wrapped, "running", goal);
    saveInterrupted("new-goal-input", rawInput, "running", goal);
    saveInterrupted("different-input", "Verify a different example.", "running", goal);
    saveInterrupted("queued-unfinished", "Verify the earlier example.", "running", null, false, rawInput);
    const recovered = new Map(recoverStoredTasks().map(candidate => [candidate.source.id, candidate]));
    for (const id of ["durable-pause", "legacy-pause-exit"]) {
      assert.equal(recovered.get(id).autoResume, false);
      assert.equal(recovered.get(id).source.task_run.state, "cancelled");
    }
    for (const id of ["legacy-goal-input", "new-goal-input"]) {
      const candidate = recovered.get(id);
      assert.equal(candidate.autoResume, true);
      assert.equal(candidate.source.task_run.spec.latestInput, rawInput);
      assert.equal(candidate.source.task_run.spec.objective, wrapped);
    }
    assert.equal(recovered.get("different-input").autoResume, false);
    const unfinished = recovered.get("queued-unfinished");
    assert.equal(unfinished.autoResume, false);
    const restored = new WebSession(unfinished.source, { name: "fixture", url: "http://127.0.0.1:1/v1", api_key: "fixture" });
    try {
      assert.equal(restored.liveMeta().queued, rawInput);
      assert.equal(restored.liveMeta().paused, true);
    } finally { restored.dispose(); }
    const retried = recoverStoredTasks();
    assert.deepEqual(retried.filter(candidate => candidate.autoResume).map(candidate => candidate.source.id).sort(),
      ["legacy-goal-input", "new-goal-input"], "another crash before takeover can retry the previously eligible tasks");

    function interruptedGoal(id, tokenBudget, legacy = false) {
      const controller = new GoalController();
      controller.handle("/goal --tokens " + tokenBudget + " " + rawInput, false);
      const goal = controller.snapshot();
      const journalDir = path.join(sessionDir("standard"), "tasks", id);
      const directory = path.join(journalDir, "controller");
      const store = new TaskStore(directory);
      const spec = { taskId: randomUUID(), revision: 1, objective: rawInput, latestInput: rawInput };
      const owner = { pid: process.pid, instance: randomUUID(), startedAt: new Date().toISOString(), leaseId: randomUUID() };
      const record = { spec, attemptId: randomUUID(), owner, state: "running", phase: "starting", at: new Date().toISOString() };
      store.commit(record, "attempt_started", legacy ? {} : { goal: { id: goal.id, tokensUsed: 0 } });
      const task = { rootRunId: record.attemptId, state: "running", spec, counts: { tokens: legacy ? 1000 : 0 }, limits: {} };
      goal.tokensUsed = task.counts.tokens;
      saveSession([{ role: "user", content: rawInput }], "fixture", "Fixture", "High", fixture, id,
        undefined, undefined, undefined, undefined, "standard", undefined, "ptc", task, undefined, undefined, goal);
      store.commit({ ...record, phase: "model" }, "model_started", { request: 1, inputTokens: 1000, outputTokens: 1500 });
      store.commit({ ...record, phase: "executing" }, "model_finished", { request: 1, tokens: 2000 });
      store.commit({ ...record, phase: "model" }, "model_started", { request: 2, inputTokens: 500, outputTokens: 2500 });
      return { goal, task, journalDir };
    }
    const staleBudget = interruptedGoal("budget-tagged", 7000);
    interruptedGoal("budget-legacy", 7000, true);
    interruptedGoal("budget-exhausted", 5000);
    const budgetRecovery = new Map(recoverStoredTasks().map(candidate => [candidate.source.id, candidate]));
    for (const id of ["budget-tagged", "budget-legacy"]) {
      assert.equal(budgetRecovery.get(id).source.goal.tokensUsed, 5000);
      assert.equal(budgetRecovery.get(id).autoResume, true);
    }
    assert.equal(budgetRecovery.get("budget-exhausted").autoResume, false);
    assert.equal(budgetRecovery.get("budget-exhausted").source.goal.status, "budget_exhausted");
    assert.equal(budgetRecovery.get("budget-exhausted").reason, "goal_token_budget");
    assert.equal(recoverStoredTasks().some(candidate => candidate.source.id === "budget-exhausted" && candidate.autoResume), false);
    for (const id of ["budget-tagged", "budget-legacy", "budget-exhausted"]) assert.equal(loadSession(id).goal.tokensUsed, 5000);
    const reloaded = new GoalController(staleBudget.goal, false);
    const budgetRuntime = new TaskRuntime({ request: rawInput, goal: staleBudget.goal, previousTask: staleBudget.task,
      journalDir: staleBudget.journalDir });
    try {
      reloaded.begin(budgetRuntime);
      assert.equal(reloaded.snapshot().tokensUsed, 5000);
      assert.equal(budgetRuntime.remainingRequestTokens(), 2000);
      assert.throws(() => budgetRuntime.request(1000, 1001), { code: "goal_token_budget" });
    } finally { budgetRuntime.finish("partial"); }
    console.log("ok recovery charges settled requests and unconfirmed reservations once, restores old checkpoints, and enforces the remaining goal budget");

    const cancelled = new TaskController(path.join(fixture, "exit-during-pause"), "pausing", rawInput);
    cancelled.event("cancelling", { reason: "Task was paused" });
    cancelled.finish("interrupted", "process_exit:1");
    assert.equal(cancelled.store.record.state, "cancelled");
    assert.equal(cancelled.store.record.reason, "Task was paused");
    console.log("ok durable pauses survive stale snapshots and both saved goal formats match the actual user input");

    const session = new WebSession({ id: "blocked-startup", provider: "Fixture", model: "fixture", intensity: "High", cwd: fixture, messages: [] },
      { name: "fixture", url: "http://127.0.0.1:1/v1", api_key: "fixture" });
    session.start();
    const lockDir = path.join(sessionDir("standard"), "tasks", "blocked-startup", "controller");
    fs.mkdirSync(lockDir, { recursive: true }); fs.writeFileSync(path.join(lockDir, "owner.lock"), "unverifiable owner");
    session.liveSend("A new task whose ownership cannot be established");
    for (let n = 0; session.liveMeta().busy && n < 100; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(session.liveMeta().busy, false);
    assert.equal(session.liveMeta().task.state, "blocked");
    assert.match(session.liveMeta().task.stopReason, /owner record cannot be verified/);
    session.dispose();
    console.log("ok executor startup refusal is visibly blocked instead of inheriting a completed or idle state");
  } finally {
    for (const child of children) await kill(child);
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}
