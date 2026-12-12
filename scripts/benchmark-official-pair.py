"""Run isolated Standard and Harness trials from one manifest."""

import hashlib
import json
import os
import re
import subprocess
import sys
import tomllib
from collections import Counter
from copy import deepcopy
from datetime import datetime
from pathlib import Path

SIDES = {"standard": "standard", "harness": "dsh_minimal"}
CACHE_HIT_TARGET = 0.98
REPORT_FILES = {"preflight": "preflight-summary.json", "live": "comparison-summary.json",
                "standard-live": "standard-live-summary.json", "harness-live": "harness-live-summary.json",
                "compare": "comparison-summary.json"}
SINGLE_SIDE_PHASES = {"standard-live": "standard", "harness-live": "harness"}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(block)
    return sha.hexdigest()


def image_layers_digest(image):
    layers = subprocess.check_output(
        ["docker", "image", "inspect", "-f", "{{json .RootFS.Layers}}", image],
        text=True,
    ).strip()
    return hashlib.sha256(layers.encode()).hexdigest()


def validate_manifest(manifest, template):
    cap = manifest["token_cap"]
    require(type(cap) is int and cap > 0 and 2 * cap == manifest["paired_token_cap"], "Invalid paired cap")
    require(0 < manifest["review_reserve_tokens"] < cap, "Independent review must fit inside the Standard cap")
    production_planner = manifest.get("production_planner", False)
    require(type(production_planner) is bool and (not production_planner or manifest.get("review_json_output") is True),
            "The production planner policy requires explicit JSON support")
    standard_effort = manifest.get("standard_effort", "max")
    require(standard_effort in ("max", "high") and (standard_effort != "high" or production_planner),
            "High is available only with the Standard production planner policy")
    require(len(template["agents"]) == len(template["tasks"]) == 1 and not template["datasets"], "Expected one task and one agent template")
    task = Path(template["tasks"][0]["path"]).resolve()
    revision = subprocess.check_output(["git", "-C", str(task), "rev-parse", "HEAD"], text=True).strip()
    require(revision == manifest["task_commit"], "Task checkout revision changed")
    dirty = subprocess.check_output(["git", "-C", str(task), "status", "--porcelain", "--", "."], text=True)
    require(not dirty and digest(task / "instruction.md") == manifest["instruction_sha256"], "Task inputs changed")
    task_config = tomllib.loads((task / "task.toml").read_text(encoding="utf-8"))
    task_environment = task_config.get("environment", {})
    task_image = task_environment.get("docker_image") if not template["environment"].get("force_build") else None
    if task_image:
        require(image_layers_digest(task_image) == manifest["rootfs_layers_sha256"], "Prebuilt task image layers changed")
    for side in SIDES:
        bundle = manifest["bundles"][side]
        base = Path(bundle["path"])
        expected = {"runtime.tar.gz", "node-runtime.tar.gz"}
        if side == "harness":
            expected |= {"python-runtime.tar.gz", "dsh-dist.tar.gz"}
        require(set(bundle["sha256"]) == expected, f"{side} archive list is incomplete")
        for name, sha in bundle["sha256"].items():
            require(digest(base / name) == sha, f"{side} archive changed: {name}")
    expects_model_patch = any(Path(artifact).name == "model.patch" for artifact in task_config.get("artifacts", []))
    git_base = manifest.get("git_delivery_base")
    if git_base is not None:
        require(isinstance(git_base, str) and re.fullmatch(r"[0-9a-f]{40}", git_base) and expects_model_patch,
                "Git delivery requires a pinned base and a model.patch artifact")
        diff_command = rf"\bgit diff --binary {git_base} HEAD\b"
        require(any(re.search(diff_command, hook["command"]) for hook in task_config.get("verifier", {}).get("collect", [])),
                "Git delivery base does not match the official patch collector")
    return task_image, expects_model_patch


def ledger_cache_usage(ledger):
    input_tokens = output_tokens = cached_input_tokens = unknown_requests = unknown_cache_requests = 0
    for attempt in ledger["attempts"]:
        prompt, output = (attempt.get(field) for field in ("input_tokens", "output_tokens"))
        has_input = type(prompt) is int and prompt >= 0
        has_output = type(output) is int and output >= 0
        input_tokens += prompt if has_input else 0
        output_tokens += output if has_output else 0
        usage_known = (attempt.get("usage_complete") is True and has_input and has_output
                       and attempt.get("protected_tokens") == prompt + output)
        if not usage_known:
            unknown_requests += 1
        cached = attempt.get("cached_input_tokens")
        if usage_known and attempt.get("cache_usage_complete") is True and type(cached) is int and 0 <= cached <= prompt:
            cached_input_tokens += cached
        else:
            unknown_cache_requests += 1
    matches_attempts = ((input_tokens, output_tokens, cached_input_tokens, unknown_requests) ==
                        tuple(ledger[field] for field in ("input_tokens", "output_tokens", "cached_input_tokens", "unknown_requests")))
    return {"input_tokens": ledger["input_tokens"], "cached_input_tokens": ledger["cached_input_tokens"],
            "unknown_requests": ledger["unknown_requests"],
            "unknown_cache_requests": unknown_cache_requests, "cache_usage_matches_attempts": matches_attempts}


def ledger_prompt_prefix_usage(ledger):
    attempts = {attempt["id"]: attempt for attempt in ledger["attempts"] if type(attempt.get("id")) is int}
    measured = Counter()
    for attempt in attempts.values():
        prefix = attempt.get("prompt_prefix")
        if not isinstance(prefix, dict):
            continue
        measured["dispatches_with_layout"] += 1
        if prefix.get("prior_is_full_prefix") is not True:
            continue
        prior = attempts.get(prefix.get("prior_attempt_id"))
        if not prior or prior["id"] >= attempt["id"] or prior.get("protocol") != attempt.get("protocol"):
            continue
        measured["full_prior_prefix_matches"] += 1
        current_input = attempt.get("input_tokens")
        prior_input = prior.get("input_tokens")
        cached = attempt.get("cached_input_tokens")
        if (attempt.get("cache_usage_complete") is not True or prior.get("usage_complete") is not True
                or any(type(value) is not int for value in (current_input, prior_input, cached))
                or not 0 <= prior_input <= current_input or not 0 <= cached <= current_input):
            continue
        measured["metered_full_prior_prefix_matches"] += 1
        measured["uncached_tokens_on_matches"] += current_input - cached
        measured["prior_input_shortfall_proxy"] += max(0, prior_input - cached)
    fields = ("dispatches_with_layout", "full_prior_prefix_matches", "metered_full_prior_prefix_matches",
              "uncached_tokens_on_matches", "prior_input_shortfall_proxy")
    return {key: measured[key] for key in fields}


def summarize_cache_usage(runs):
    totals = {field: sum(run[field] for run in runs) for field in
              ("input_tokens", "cached_input_tokens", "unknown_requests", "unknown_cache_requests")}
    inputs, hits = totals["input_tokens"], totals["cached_input_tokens"]
    matches_attempts = all(run.get("cache_usage_matches_attempts", True) for run in runs)
    complete = (inputs > 0 and 0 <= hits <= inputs and not (totals["unknown_requests"] or totals["unknown_cache_requests"])
                and matches_attempts)
    return {**totals, "cache_hit_rate": hits / inputs if complete else None,
            "uncached_input_tokens": inputs - hits if complete else None, "cache_usage_matches_attempts": matches_attempts}


def recover_standard_budget(manifest):
    remaining = manifest["token_cap"]
    interrupted = []
    for item in manifest.get("interrupted_standard_ledgers", []):
        file = Path(item["path"])
        require(digest(file) == item["sha256"], "Interrupted provider ledger changed")
        ledger = read_json(file)
        require((ledger["cap"], ledger["model"], ledger["output_ceiling"], ledger["request_cap"]) ==
                (remaining, manifest["model"], manifest["output_ceiling"], 500), "Interrupted run limits changed")
        require(ledger.get("effort", "max") == manifest.get("standard_effort", "max"), "Interrupted run effort changed")
        charged = sum(attempt["protected_tokens"] or 0 for attempt in ledger["attempts"])
        held = sum(attempt["reserved"] for attempt in ledger["attempts"] if attempt["protected_tokens"] is None)
        require((charged, held) == (ledger["spent_protected"], ledger["held_tokens"]), "Interrupted ledger does not reconcile")
        remaining -= charged + held
        interrupted.append({"ledger": str(file), "requests": len(ledger["attempts"]),
                            "spent_protected": charged, "held_tokens": held, **ledger_cache_usage(ledger)})
    require(remaining > manifest["review_reserve_tokens"], "Remaining Standard budget cannot fund the independent review reserve")
    return remaining, interrupted


def job_config(manifest, template, root, side, dry, cap, task_image=None):
    cfg = deepcopy(template)
    name = side + ("-dry" if dry else "-live")
    cfg.update(job_name=name, jobs_dir=str(root / "jobs"), n_attempts=1, n_concurrent_trials=1)
    if task_image:
        # Both trials reuse the fingerprinted registry image after container teardown.
        cfg["environment"]["delete"] = False
    cfg["retry"]["max_retries"] = 0
    cfg["verifier"]["disable"] = dry
    agent = cfg["agents"][0]
    agent["model_name"] = manifest["model"]
    agent["kwargs"].update(agent_mode=SIDES[side], bundle_dir=manifest["bundles"][side]["path"],
                           token_cap=cap, output_ceiling=manifest["output_ceiling"],
                           review_reserve_tokens=manifest["review_reserve_tokens"] if side == "standard" else 0,
                           dry_run=dry, probe=False)
    if side == "standard" and manifest.get("production_planner") is True:
        agent["kwargs"]["production_planner"] = True
    if side == "standard" and manifest.get("standard_effort", "max") != "max":
        agent["kwargs"]["standard_effort"] = manifest["standard_effort"]
    if manifest.get("git_delivery_base"):
        agent["kwargs"]["git_delivery_base"] = manifest["git_delivery_base"]
    return cfg


def seconds(interval):
    if not interval or not interval.get("started_at") or not interval.get("finished_at"):
        return None
    start = datetime.fromisoformat(interval["started_at"].replace("Z", "+00:00"))
    end = datetime.fromisoformat(interval["finished_at"].replace("Z", "+00:00"))
    return round((end - start).total_seconds(), 3)


def union_ms(intervals):
    total = end = 0
    for start, stop in sorted(intervals):
        total += max(0, stop - max(start, end))
        end = max(end, stop)
    return total


def metered_tokens(record):
    prompt, cached, output = (record.get(field) for field in ("input_tokens", "cached_input_tokens", "output_tokens"))
    if all(type(value) is int for value in (prompt, cached, output)) and 0 <= cached <= prompt and output >= 0:
        return prompt, cached, output
    return None


def standard_phases(agent_dir, ledger):
    times = {}
    usage = {}
    checkpoints = 0
    checkpoint_stats = {}
    inspection_notices = 0
    implementation_delay_notices = 0
    implementation_budget_notices = 0
    planning_output_limits = 0
    unplanned_work_checkpoints = []
    working_budget_closeout_notices = 0
    working_budget_final_notices = []
    trace_attempts = Counter()
    for file in sorted((agent_dir / "traces").glob("*.jsonl")):
        starts, intervals = {}, {}
        packed_main_requests = {}
        checkpoint_phase = None
        for line in file.read_text(encoding="utf-8").splitlines():
            event = json.loads(line)
            details = event["data"]
            event_type = event["event"]
            role = details.get("role") or event.get("role", "main")
            if event_type == "standard_inspection_stall":
                inspection_notices += 1
            if event_type == "standard_implementation_delay":
                implementation_delay_notices += 1
            if event_type == "standard_implementation_budget":
                implementation_budget_notices += 1
            if event_type == "standard_planning_output_limit":
                planning_output_limits += 1
            if event_type == "standard_unplanned_work_checkpoint":
                unplanned_work_checkpoints.append(details)
            if event_type == "standard_working_budget_closeout":
                working_budget_closeout_notices += 1
            if event_type == "standard_working_budget_final":
                working_budget_final_notices.append(details["remaining_tokens"])
            if event_type == "standard_context_checkpoint" and details.get("compacted", True):
                checkpoints += 1
                budget_limited = details.get("budget_limited")
                trigger = "budget" if budget_limited is True else "working_set_or_context" if budget_limited is False else "unknown"
                stats = checkpoint_stats.setdefault(trigger, {"count": 0, "retained_request_boundaries": 0})
                stats["count"] += 1
                stats["retained_request_boundaries"] += bool(details.get("retained_request_boundary"))
                checkpoint_phase = "main_after_budget_checkpoint" if budget_limited is True else "main_after_checkpoint"
            if event_type == "model_stream_start":
                request = details["request_id"]
                starts[request] = (role, event["at_ms"])
                if checkpoint_phase and role == "main":
                    packed_main_requests[request] = checkpoint_phase
                    checkpoint_phase = None
            if event_type == "provider_attempt_end":
                phase = packed_main_requests.get(details["request_id"], role) if role == "main" else role
                record = usage.setdefault(phase, {"metered_attempts": 0, "unmetered_attempts": 0,
                                                  "input_tokens": 0, "cached_input_tokens": 0, "uncached_input_tokens": 0,
                                                  "output_tokens": 0})
                tokens = metered_tokens(details)
                if tokens is not None:
                    prompt, cached, output = tokens
                    trace_attempts[tokens] += 1
                    record["metered_attempts"] += 1
                    record["input_tokens"] += prompt
                    record["cached_input_tokens"] += cached
                    record["uncached_input_tokens"] += prompt - cached
                    record["output_tokens"] += output
                else:
                    record["unmetered_attempts"] += 1
            if event_type == "model_stream_end" and details["request_id"] in starts:
                role, start = starts.pop(details["request_id"])
                intervals.setdefault(role, []).append((start, event["at_ms"]))
        for role, spans in intervals.items():
            times[role] = times.get(role, 0) + union_ms(spans)
    # Provider calls can finish out of order. Compare the multiset of metered
    # requests and the ledger totals before attributing usage to runtime phases.
    gateway_attempts = Counter()
    for attempt in ledger["attempts"]:
        tokens = metered_tokens(attempt)
        if tokens is not None and attempt.get("usage_complete") is True and attempt.get("cache_usage_complete") is True:
            prompt, _, output = tokens
            if attempt.get("protected_tokens") == prompt + output:
                gateway_attempts[tokens] += 1
    matches_gateway = (bool(trace_attempts) and trace_attempts == gateway_attempts
                       and gateway_attempts.total() == len(ledger["attempts"])
                       and all(record["unmetered_attempts"] == 0 for record in usage.values())
                       and all(sum(record[key] for record in usage.values()) == ledger[key]
                               for key in ("input_tokens", "cached_input_tokens", "output_tokens"))
                       and ledger["spent_protected"] == ledger["input_tokens"] + ledger["output_tokens"])
    return {"model_wall_ms": {role: round(span, 2) for role, span in times.items()}, "context_checkpoints": checkpoints,
            "inspection_notices": inspection_notices,
            "implementation_delay_notices": implementation_delay_notices,
            "implementation_budget_notices": implementation_budget_notices,
            "planning_output_limits": planning_output_limits,
            "unplanned_work_checkpoints": unplanned_work_checkpoints,
            "working_budget_closeout_notices": working_budget_closeout_notices,
            "working_budget_final_remaining_tokens": working_budget_final_notices,
            "context_checkpoint_stats": checkpoint_stats,
            "cache_usage_by_phase": usage, "phase_usage_matches_gateway": matches_gateway}


def verifier_score(report):
    total = report["summary"]
    score = {"passed": total["passed"], "checks": total["tests"]}
    tests = report.get("tests")
    if tests is None:
        return score
    score["verifier_counts_match"] = False
    if not isinstance(tests, list) or len(tests) != score["checks"]:
        return score
    by_group = {}
    for test in tests:
        if not isinstance(test, dict):
            return score
        name = test.get("name", "")
        if not isinstance(name, str) or not isinstance(test.get("status"), str):
            return score
        group = "p2p" if name.startswith("[p2p] ") else "f2p" if name.startswith("[f2p] ") else "other"
        counts = by_group.setdefault(group, {"passed": 0, "checks": 0})
        counts["passed"] += test.get("status") == "passed"
        counts["checks"] += 1
    score["verifier_counts_match"] = sum(group["passed"] for group in by_group.values()) == score["passed"]
    if score["verifier_counts_match"] and ("p2p" in by_group or "f2p" in by_group):
        score["checks_by_group"] = by_group
    return score


def read_trial(manifest, job_dir, side, dry, cap, task_image=None):
    trials = [p for p in job_dir.iterdir() if p.is_dir() and (p / "result.json").is_file()]
    require(len(trials) == 1, f"{job_dir.name} has {len(trials)} trial results")
    trial = trials[0]
    result = read_json(trial / "result.json")
    agent_dir = trial / "agent"
    ledger = read_json(agent_dir / "provider-usage.json")
    metadata = read_json(agent_dir / "comparison-metadata.json")
    prefix = "neutrino" if side == "standard" else "dsh"
    conditions = read_json(agent_dir / f"{prefix}-conditions.json")
    require(result["task_checksum"] == manifest["task_checksum"], f"{side} evaluated a different task")
    image = task_image or f"{trial.name.lower()}-main:latest"
    require(image_layers_digest(image) == manifest["rootfs_layers_sha256"], f"{side} task image layers changed")
    require(metadata["preflight"] == dry and not metadata["probe"], f"{side} runner phase changed")
    effort = manifest.get("standard_effort", "max") if side == "standard" else "max"
    require((ledger["cap"], ledger["output_ceiling"], ledger["model"], ledger["effort"]) ==
            (cap, manifest["output_ceiling"], manifest["model"], effort), f"{side} gateway limits or effort changed")
    require(conditions["context_window"] == manifest["context_window"], f"{side} context window changed")
    require(ledger["request_cap"] == (0 if dry else 500), f"{side} gateway request cap changed")
    require(ledger["held_tokens"] == 0 and ledger["spent_protected"] <= ledger["cap"], f"{side} ledger did not settle within cap")
    if side == "standard":
        production_planner = manifest.get("production_planner", False)
        require(conditions.get("production_planner", False) is production_planner and
                ledger.get("production_planner", False) is production_planner, "Standard planner policy changed")
        require(conditions.get("actual_api_effort", "max") == effort, "Standard runner effort changed")
        require(conditions["review_reserve_tokens"] == manifest["review_reserve_tokens"], "Standard review reserve changed")
        if "review_json_output" in manifest:
            require(conditions.get("review_json_output") is manifest["review_json_output"], "Standard reviewer JSON mode changed")
        require(conditions["approval_mode"] == "auto" and conditions["auto_approve_extreme_risk"] and not conditions["auto_title"],
                "Standard approval or title setting changed")
        for name, sha in manifest["standard_revisions"].items():
            require(conditions["revision_sha256"][name] == sha, f"Standard runner loaded unexpected {name}")
    else:
        require(conditions["sdk_version"] == manifest["harness_sdk"], "Harness SDK changed")
    attempts = ledger["attempts"]
    if side == "standard" and manifest.get("production_planner") is True and attempts:
        first, *attempts = attempts
        require(first.get("production_planner") is True and first.get("effort") is None and 0 < first["output_bound"] <= 8192,
                "Only the first planning request may use production reasoning")
    require(all(a.get("effort") == effort and not a.get("production_planner") for a in attempts), f"{side} attempt effort changed")
    summary = {"trial": str(trial), "task_checksum": result["task_checksum"], "token_cap": cap, "requests": len(ledger["attempts"]),
               "actual_api_effort": effort,
               "protected_tokens": ledger["spent_protected"], "input_tokens": ledger["input_tokens"],
               "output_tokens": ledger["output_tokens"], "cached_input_tokens": ledger["cached_input_tokens"],
               "remaining_tokens": ledger["cap"] - ledger["spent_protected"], "unknown_requests": ledger["unknown_requests"],
               "dispatch_rejections": ledger["rejected_before_dispatch"], "gateway_stop": ledger.get("stop_reason"),
               "rejected_reservation": ledger.get("last_rejected_reservation"), "exception": bool(result.get("exception_info")),
               "pier_seconds": {name: seconds(result.get(name)) for name in ("environment_setup", "agent_setup", "agent_execution", "verifier")}}
    if side == "standard":
        summary["review_json_output"] = conditions.get("review_json_output")
        summary["production_planner"] = conditions.get("production_planner", False)
    git_base = manifest.get("git_delivery_base")
    delivery_file = agent_dir / "git-delivery.json"
    delivery = read_json(delivery_file) if git_base and delivery_file.is_file() else {}
    if git_base:
        summary["git_delivery"] = delivery
    if dry:
        require(not summary["exception"] and summary["requests"] == summary["protected_tokens"] ==
                summary["dispatch_rejections"] == 0, f"{side} zero-request preflight failed")
        if git_base:
            require(delivery.get("base") == delivery.get("head") == delivery.get("main") == git_base and
                    delivery.get("branch") == "main" and delivery.get("worktree_changes") == [],
                    f"{side} preflight did not start from a clean main at the official base")
        return summary
    summary["reward"] = (result.get("verifier_result") or {}).get("rewards", {}).get("reward")
    summary.update(summarize_cache_usage([ledger_cache_usage(ledger)]))
    summary["prompt_prefix_usage"] = ledger_prompt_prefix_usage(ledger)
    counts = trial / "verifier" / "ctrf.json"
    if counts.exists():
        summary.update(verifier_score(read_json(counts)["results"]))
    patch = trial / "artifacts" / "model.patch"
    if patch.is_file():
        summary.update(model_patch_bytes=patch.stat().st_size, model_patch_sha256=digest(patch))
    if git_base:
        summary["git_delivery_verified"] = git_delivery_verified(git_base, delivery, summary)
        worktree = delivery.get("uncommitted_worktree")
        if worktree and worktree.get("status") == "captured":
            snapshot = agent_dir / "uncommitted-worktree.patch"
            summary["uncommitted_worktree_patch_verified"] = (
                worktree.get("relative_to") == delivery.get("head") and snapshot.is_file()
                and snapshot.stat().st_size == worktree.get("patch_bytes") and digest(snapshot) == worktree.get("patch_sha256"))
    outcome_file = agent_dir / f"{prefix}-result.json"
    outcome = read_json(outcome_file) if outcome_file.exists() else {}
    provider_spans = [(datetime.fromisoformat(attempt["started_at"].replace("Z", "+00:00")).timestamp() * 1000,
                       datetime.fromisoformat(attempt["finished_at"].replace("Z", "+00:00")).timestamp() * 1000)
                      for attempt in ledger["attempts"] if attempt.get("finished_at")]
    summary.update(runner_ms=outcome.get("elapsed_ms"), provider_wall_ms=round(union_ms(provider_spans), 2),
                   provider_http_statuses=dict(Counter(str(a["http_status"]) for a in ledger["attempts"])))
    if side == "standard":
        task = outcome.get("task") or {}
        acceptance = task.get("standard") or {}
        summary.update(standard_phases(agent_dir, ledger), task_status=task.get("state"), acceptance=acceptance.get("status"),
                       completion_attempts=acceptance.get("completionAttempts"), review_requests=acceptance.get("reviewRequests"),
                       human_wait_ms=outcome.get("approval_wait_ms"), human_approvals=len(outcome.get("approvals", [])),
                       working_budget_stop=task.get("budgetStop"))
    else:
        summary["finish_reason"] = outcome.get("finish_reason")
    return summary


def git_delivery_verified(base, delivery, summary):
    branch = delivery.get("branch")
    head = delivery.get("head")
    starting_branches = delivery.get("starting_branches")
    origin = delivery.get("origin_action")
    from_main = origin in ("branch: Created from main", "branch: Created from refs/heads/main") or (
        origin in ("branch: Created from HEAD", f"branch: Created from {base}") and delivery.get("checkout_from_main") is True)
    return bool(branch and isinstance(starting_branches, list) and "main" in starting_branches and branch not in starting_branches and
                from_main and isinstance(head, str) and head != base and re.fullmatch(r"[0-9a-f]{40}", head) and
                delivery.get("base") == delivery.get("main") == delivery.get("origin_commit") == base and
                delivery.get("descends_from_base") is True and delivery.get("worktree_changes") == [] and
                summary.get("model_patch_bytes", 0) > 0 and summary["model_patch_sha256"] == delivery.get("patch_sha256"))


def official_delivery_met(run, manifest, expects_model_patch):
    checks = run.get("checks")
    expected_checks = manifest.get("expected_checks", 37)
    return (not run["exception"] and run["pier_exit_code"] == 0
            and run.get("reward") == 1 and bool(checks) and run.get("passed") == checks
            and run.get("verifier_counts_match") is not False
            and (expected_checks is None or checks == expected_checks)
            and (not expects_model_patch or run.get("model_patch_bytes", 0) > 0)
            and (not manifest.get("git_delivery_base") or run.get("git_delivery_verified") is True))


def standard_objective_met(standard, manifest, expects_model_patch):
    verification = standard.get("cache_usage_by_phase", {}).get("verification", {})
    return (official_delivery_met(standard, manifest, expects_model_patch)
            and standard.get("acceptance") == standard.get("task_status") == "completed"
            and (standard.get("review_requests") or 0) > 0
            and verification.get("metered_attempts", 0) > 0
            and verification.get("input_tokens", 0) > 0 and verification.get("output_tokens", 0) > 0)


def complete_report(report, manifest, expects_model_patch, dry=False):
    runs = report["runs"]
    report["combined_protected_tokens"] = sum(run["protected_tokens"] for run in runs.values())
    if dry:
        return
    report["combined_protected_tokens"] += report["carried_standard_tokens"]
    standard = runs.get("standard")
    if standard is not None:
        report["standard_objective_met"] = standard_objective_met(standard, manifest, expects_model_patch)
        report["standard_cache_target"] = CACHE_HIT_TARGET
        report["standard_cache_usage"] = summarize_cache_usage([*report["interrupted_standard"], standard])
        rate = report["standard_cache_usage"]["cache_hit_rate"]
        report["standard_cache_target_met"] = rate is not None and rate >= CACHE_HIT_TARGET
        report["standard_quality_and_cache_met"] = (report["standard_objective_met"] and report["standard_cache_target_met"]
                                                    and standard["phase_usage_matches_gateway"])
    if set(runs) == set(SIDES):
        harness = runs["harness"]
        paired_quality = report["standard_objective_met"] and official_delivery_met(harness, manifest, expects_model_patch)
        same_scope = (not report["interrupted_standard"] and standard["token_cap"] == harness["token_cap"]
                      and standard.get("actual_api_effort", "max") == harness.get("actual_api_effort", "max"))
        report["paired_completed_comparison_available"] = bool(
            paired_quality and same_scope and standard["phase_usage_matches_gateway"]
            and report["standard_cache_usage"]["cache_hit_rate"] is not None and harness["cache_hit_rate"] is not None
            and all(run["pier_seconds"]["agent_execution"] is not None for run in runs.values()))


def read_saved_side(manifest, manifest_sha, root, side, cap, task_image, carried):
    summary_path = root / REPORT_FILES[side + "-live"]
    require(summary_path.is_file(), f"Missing {side} live summary: {summary_path}")
    saved = read_json(summary_path)
    require(saved.get("manifest_sha256") == manifest_sha and set(saved.get("runs", {})) == {side},
            f"{side} results do not belong to this manifest")
    recorded = saved["runs"][side]
    protected = recorded.get("protected_tokens")
    require(type(protected) is int and saved.get("combined_protected_tokens") == protected + carried and
            type(recorded.get("pier_exit_code")) is int, f"{side} summary is not settled")
    current = read_trial(manifest, root / "jobs" / (side + "-live"), side, False, cap, task_image)
    for field in ("trial", "task_checksum", "token_cap", "requests", "protected_tokens", "input_tokens", "output_tokens",
                  "cached_input_tokens", "unknown_requests", "unknown_cache_requests", "reward", "passed", "checks", "model_patch_sha256"):
        require(current.get(field) == recorded.get(field), f"{side} saved results changed: {field}")
    for field in ("checks_by_group", "verifier_counts_match", "cache_usage_matches_attempts", "actual_api_effort"):
        if field in recorded:
            require(current.get(field) == recorded[field], f"{side} saved results changed: {field}")
    return {**current, "pier_exit_code": recorded["pier_exit_code"]}


def main(manifest_path, phase):
    path = Path(manifest_path).resolve()
    root = path.parent
    manifest = read_json(path)
    template_path = Path(manifest["template"])
    require(digest(template_path) == manifest["template_sha256"], "Pier template changed")
    template = read_json(template_path)
    task_image, expects_model_patch = validate_manifest(manifest, template)
    only_side = SINGLE_SIDE_PHASES.get(phase)
    standard_cap, interrupted = manifest["token_cap"], []
    if only_side != "harness":
        standard_cap, interrupted = recover_standard_budget(manifest)
    caps = {"standard": standard_cap, "harness": manifest["token_cap"]}
    manifest_sha = digest(path)
    dry = phase == "preflight"
    if not dry:
        preflight = read_json(root / "preflight-summary.json")
        require(preflight["manifest_sha256"] == manifest_sha and set(preflight["runs"]) == set(SIDES),
                "The live manifest must match both preflights")
    output = root / REPORT_FILES[phase]
    carried = manifest["token_cap"] - standard_cap
    report = {"manifest_sha256": manifest_sha, "interrupted_standard": interrupted, "carried_standard_tokens": carried, "runs": {}}
    if only_side:
        report[only_side + "_token_cap"] = manifest["token_cap"]
    else:
        report["paired_token_cap"] = manifest["paired_token_cap"]
    if phase == "compare":
        for side in SIDES:
            report["runs"][side] = read_saved_side(manifest, manifest_sha, root, side, caps[side], task_image,
                                                   carried if side == "standard" else 0)
        complete_report(report, manifest, expects_model_patch)
        write_json(output, report)
        return
    configs = root / "configs"
    configs.mkdir(exist_ok=True)
    env = {**os.environ, "PYTHONPATH": manifest["adapter_root"], "LITELLM_LOCAL_MODEL_COST_MAP": "True",
           "NEUTRINO_OFFICIAL_TIMEOUT_MS": str(manifest["timeout_ms"])}
    for side in (only_side,) if only_side else SIDES:
        cfg = job_config(manifest, template, root, side, dry, caps[side], task_image)
        job_dir = Path(cfg["jobs_dir"]) / cfg["job_name"]
        require(not job_dir.exists(), f"Trial directory already exists: {job_dir}")
        config_file = configs / f"{cfg['job_name']}.json"
        write_json(config_file, cfg)
        print(f"Starting {cfg['job_name']}", flush=True)
        launched = subprocess.run([manifest["pier"], "run", "-c", str(config_file)], env=env, cwd=root)
        if dry:
            require(launched.returncode == 0, f"{side} preflight command failed")
        summary = read_trial(manifest, job_dir, side, dry, caps[side], task_image)
        summary["pier_exit_code"] = launched.returncode
        report["runs"][side] = summary
        write_json(output, report)
        print(f"Finished {cfg['job_name']}: {summary['requests']} model requests, {summary['protected_tokens']} protected tokens", flush=True)
    complete_report(report, manifest, expects_model_patch, dry)
    write_json(output, report)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[2] not in REPORT_FILES:
        sys.exit("Usage: benchmark-official-pair.py MANIFEST (preflight|live|standard-live|harness-live|compare)")
    main(sys.argv[1], sys.argv[2])
