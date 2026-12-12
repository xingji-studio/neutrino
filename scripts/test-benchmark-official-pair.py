import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


runner = runpy.run_path(str(Path(__file__).with_name("benchmark-official-pair.py")))
standard_phases = runner["standard_phases"]
standard_objective_met = runner["standard_objective_met"]
summarize_cache_usage = runner["summarize_cache_usage"]
ledger_cache_usage = runner["ledger_cache_usage"]
ledger_prompt_prefix_usage = runner["ledger_prompt_prefix_usage"]
verifier_score = runner["verifier_score"]


def usage(prompt, hit, output):
    return {"input_tokens": prompt, "cached_input_tokens": hit, "output_tokens": output}


class OfficialBenchmarkTests(unittest.TestCase):
    def phase_report(self, attempts, traced, runtime_events=()):
        ledger = {field: sum(attempt[field] for attempt in attempts) for field in usage(0, 0, 0)}
        ledger["spent_protected"] = ledger["input_tokens"] + ledger["output_tokens"]
        ledger["attempts"] = [dict(attempt, usage_complete=True, cache_usage_complete=True,
                                   protected_tokens=attempt["input_tokens"] + attempt["output_tokens"])
                              for attempt in attempts]
        with tempfile.TemporaryDirectory() as root:
            agent = Path(root)
            traces = agent / "traces"
            traces.mkdir()
            events = [{"event": "provider_attempt_end", "data": {"role": "verification", **part}} for part in traced]
            events.extend(runtime_events)
            (traces / "task.jsonl").write_text("\n".join(json.dumps(event) for event in events), encoding="utf-8")
            return standard_phases(agent, ledger)

    def test_out_of_order_streams_match_the_same_attempts(self):
        attempts = [usage(1000, 980, 50), usage(2000, 1960, 60)]
        report = self.phase_report(attempts, list(reversed(attempts)))
        self.assertTrue(report["phase_usage_matches_gateway"])
        self.assertEqual(report["cache_usage_by_phase"]["verification"]["output_tokens"], 110)

    def test_final_budget_notice_records_remaining_allowance_without_affecting_metering(self):
        attempts = [usage(1000, 980, 50)]
        checkpoint = {"working_tokens_remaining": 3_350_000, "tool_round": 48}
        notices = [{"event": "standard_planning_output_limit", "data": {}},
                   {"event": "standard_unplanned_work_checkpoint", "data": checkpoint},
                   {"event": "standard_working_budget_closeout", "data": {"remaining_tokens": 553251}},
                   {"event": "standard_working_budget_final", "data": {"remaining_tokens": 126386}}]
        report = self.phase_report(attempts, attempts, notices)
        self.assertEqual(report["planning_output_limits"], 1)
        self.assertEqual(report["unplanned_work_checkpoints"], [checkpoint])
        self.assertEqual(report["working_budget_closeout_notices"], 1)
        self.assertEqual(report["working_budget_final_remaining_tokens"], [126386])
        self.assertTrue(report["phase_usage_matches_gateway"])

    def test_equal_totals_cannot_mask_different_attempts(self):
        attempts = [usage(1000, 980, 50), usage(2000, 1960, 60)]
        traced = [usage(900, 880, 40), usage(2100, 2060, 70)]
        self.assertFalse(self.phase_report(attempts, traced)["phase_usage_matches_gateway"])
        self.assertFalse(self.phase_report(attempts, [*attempts, usage(None, None, None)])["phase_usage_matches_gateway"])

    def test_quality_requires_metered_independent_verification(self):
        manifest = {"expected_checks": 186, "git_delivery_base": "base"}
        standard = {"exception": False, "pier_exit_code": 0, "reward": 1, "checks": 186, "passed": 186,
                    "model_patch_bytes": 1200, "git_delivery_verified": True, "acceptance": "completed",
                    "task_status": "completed", "review_requests": 1, "cache_usage_by_phase": {}}
        self.assertFalse(standard_objective_met(standard, manifest, True))
        verification = {"verification": {"metered_attempts": 1, "input_tokens": 1200, "output_tokens": 24}}
        self.assertTrue(standard_objective_met(dict(standard, cache_usage_by_phase=verification), manifest, True))
        self.assertFalse(standard_objective_met(dict(standard, cache_usage_by_phase=verification, passed=185), manifest, True))
        verification["verification"]["output_tokens"] = 0
        self.assertFalse(standard_objective_met(dict(standard, cache_usage_by_phase=verification), manifest, True))

    def test_cache_rate_requires_complete_provider_counts(self):
        ledger = {"input_tokens": 5_000_000, "cached_input_tokens": 4_900_000, "unknown_requests": 0,
                  "unknown_cache_requests": 0}
        self.assertEqual(summarize_cache_usage([ledger])["cache_hit_rate"], runner["CACHE_HIT_TARGET"])
        self.assertLess(summarize_cache_usage([dict(ledger, cached_input_tokens=4_899_999)])["cache_hit_rate"],
                        runner["CACHE_HIT_TARGET"])
        self.assertIsNone(summarize_cache_usage([dict(ledger, unknown_cache_requests=1)])["cache_hit_rate"])

    def test_cache_rate_reconciles_each_dispatched_attempt(self):
        attempt = dict(usage(1000, 980, 50), usage_complete=True, cache_usage_complete=True, protected_tokens=1050)
        ledger = dict(usage(1000, 980, 50), unknown_requests=0, attempts=[attempt])
        self.assertTrue(ledger_cache_usage(ledger)["cache_usage_matches_attempts"])
        self.assertEqual(summarize_cache_usage([ledger_cache_usage(ledger)])["cache_hit_rate"], 0.98)
        self.assertIsNone(summarize_cache_usage([ledger_cache_usage(dict(ledger, cached_input_tokens=1000))])["cache_hit_rate"])

        attempts = [dict(attempt, cached_input_tokens=1001), dict(attempt, cached_input_tokens=959)]
        aggregate = dict(usage(2000, 1960, 100), unknown_requests=0, attempts=attempts)
        self.assertEqual(ledger_cache_usage(aggregate)["unknown_cache_requests"], 1)
        self.assertIsNone(summarize_cache_usage([ledger_cache_usage(aggregate)])["cache_hit_rate"])

        partial = dict(usage(1000, None, None), usage_complete=False, cache_usage_complete=False, protected_tokens=4000)
        interrupted = ledger_cache_usage(dict(usage(1000, 0, 0), unknown_requests=1, attempts=[partial]))
        self.assertTrue(interrupted["cache_usage_matches_attempts"])
        self.assertIsNone(summarize_cache_usage([ledger_cache_usage(ledger), interrupted])["cache_hit_rate"])

    def test_prefix_shortfall_uses_only_metered_full_prior_prompts(self):
        def attempt(id, prompt, hit, prior=None, protocol="chat", full=True):
            prefix = {"prior_is_full_prefix": prior is not None and full, "prior_attempt_id": prior}
            return dict(usage(prompt, hit, 0), id=id, protocol=protocol, usage_complete=True,
                        cache_usage_complete=hit is not None, prompt_prefix=prefix)

        ledger = {"attempts": [attempt(1, 1000, 0), attempt(2, 2000, 980, 1), attempt(3, 3000, 2100, 2),
                               attempt(4, 3100, None, 3), attempt(5, 100, 0, 1), attempt(6, 2000, 2, 1, "messages"),
                               {"id": 7}, attempt(8, 3000, 100, 1, full=False)]}
        self.assertEqual(ledger_prompt_prefix_usage(ledger), {
            "dispatches_with_layout": 7, "full_prior_prefix_matches": 4, "metered_full_prior_prefix_matches": 2,
            "uncached_tokens_on_matches": 1920, "prior_input_shortfall_proxy": 20,
        })
        self.assertEqual(ledger_prompt_prefix_usage({"attempts": [{"id": 1}]})["dispatches_with_layout"], 0)

    def test_verifier_breakdown_reconciles_official_totals(self):
        tests = [{"name": "[p2p] Regression", "status": "passed"},
                 {"name": "[f2p] New behavior", "status": "failed"},
                 {"name": "Other", "status": "passed"}]
        report = {"summary": {"passed": 2, "tests": 3}, "tests": tests}
        self.assertEqual(verifier_score(report), {"passed": 2, "checks": 3, "verifier_counts_match": True, "checks_by_group": {
            "p2p": {"passed": 1, "checks": 1}, "f2p": {"passed": 0, "checks": 1}, "other": {"passed": 1, "checks": 1}}})
        self.assertEqual(verifier_score(dict(report, tests=tests[:2])), {"passed": 2, "checks": 3, "verifier_counts_match": False})
        inconsistent = verifier_score(dict(report, summary={"passed": 3, "tests": 3}))
        self.assertEqual(inconsistent, {"passed": 3, "checks": 3, "verifier_counts_match": False})
        self.assertFalse(runner["official_delivery_met"](dict(inconsistent, exception=False, pier_exit_code=0, reward=1),
                                                        {"expected_checks": 3}, False))


class SplitOfficialBenchmarkTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.manifest_path = self.root / "manifest.json"
        template_path = self.root / "template.json"
        self.write(template_path, {"agents": [{"kwargs": {}}], "environment": {}, "retry": {}, "verifier": {}})
        self.manifest = {"template": str(template_path), "template_sha256": runner["digest"](template_path),
                         "token_cap": 5_000_000, "paired_token_cap": 10_000_000, "review_reserve_tokens": 500_000,
                         "model": "deepseek-flash", "output_ceiling": 32768, "timeout_ms": 1200,
                         "expected_checks": 186, "git_delivery_base": "base", "adapter_root": "adapters", "pier": "pier",
                         "bundles": {side: {"path": side} for side in runner["SIDES"]}}
        self.write(self.manifest_path, self.manifest)
        self.manifest_sha = runner["digest"](self.manifest_path)
        self.write(self.root / "preflight-summary.json", {"manifest_sha256": self.manifest_sha,
                   "runs": dict.fromkeys(runner["SIDES"], {})})
        self.validate = mock.Mock(return_value=("task-image", True))
        self.trial = mock.Mock(side_effect=self.trial_summary)
        self.launch = mock.Mock(return_value=SimpleNamespace(returncode=0))
        self.enterContext(mock.patch.dict(runner["main"].__globals__, {"validate_manifest": self.validate,
                          "read_trial": self.trial, "subprocess": SimpleNamespace(run=self.launch)}))

    def write(self, path, value):
        runner["write_json"](path, value)

    def trial_summary(self, manifest, job_dir, side, dry, cap, task_image):
        report = {"trial": str(job_dir / "trial"), "task_checksum": "task", "token_cap": cap, "requests": 2,
                  "protected_tokens": 1050, "input_tokens": 1000, "output_tokens": 50, "cached_input_tokens": 980,
                  "unknown_requests": 0, "unknown_cache_requests": 0, "cache_hit_rate": 0.98, "exception": False,
                  "reward": 1, "passed": 186, "checks": 186, "model_patch_bytes": 200, "model_patch_sha256": "patch",
                  "git_delivery_verified": True, "pier_seconds": {"agent_execution": 24.5}}
        if side == "standard":
            report.update(task_status="completed", acceptance="completed", review_requests=1,
                          phase_usage_matches_gateway=True, cache_usage_by_phase={
                              "verification": {"metered_attempts": 1, "input_tokens": 250, "output_tokens": 20}})
        return report

    def run_phase(self, phase):
        runner["main"](self.manifest_path, phase)
        return runner["read_json"](self.root / runner["REPORT_FILES"][phase])

    def save_side(self, side, **changes):
        job_dir = self.root / "jobs" / (side + "-live")
        run = self.trial_summary(self.manifest, job_dir, side, False, 5_000_000, "task-image")
        report = {"manifest_sha256": self.manifest_sha, "runs": {side: {**run, "pier_exit_code": 0}},
                  "combined_protected_tokens": run["protected_tokens"], **changes}
        self.write(self.root / (side + "-live-summary.json"), report)

    def test_harness_only_keeps_existing_standard(self):
        self.save_side("standard")
        standard_path = self.root / "standard-live-summary.json"
        existing = standard_path.read_bytes()
        (self.root / "jobs" / "standard-live").mkdir(parents=True)
        report = self.run_phase("harness-live")
        self.assertEqual(set(report["runs"]), {"harness"})
        self.assertEqual(report["harness_token_cap"], 5_000_000)
        self.assertEqual(report["combined_protected_tokens"], 1050)
        self.assertEqual(standard_path.read_bytes(), existing)
        self.launch.assert_called_once()
        args = self.launch.call_args.args[0]
        config = runner["read_json"](Path(args[-1]))
        self.assertEqual(config["job_name"], "harness-live")
        self.assertEqual(config["agents"][0]["kwargs"]["agent_mode"], "dsh_minimal")
        self.trial.assert_called_once_with(self.manifest, self.root / "jobs" / "harness-live", "harness", False,
                                           5_000_000, "task-image")

    def test_compare_reads_saved_trials_without_launching_pier(self):
        self.save_side("standard")
        self.save_side("harness")
        report = self.run_phase("compare")
        self.assertTrue(report["paired_completed_comparison_available"])
        self.assertTrue(report["standard_quality_and_cache_met"])
        self.assertEqual(report["combined_protected_tokens"], 2100)
        self.assertEqual([call.args[2] for call in self.trial.call_args_list], ["standard", "harness"])
        self.launch.assert_not_called()
        self.assertFalse((self.root / "configs").exists())

    def test_default_high_is_evaluated_without_claiming_matched_effort(self):
        sides = {side: {**self.trial_summary(self.manifest, self.root, side, False, 5_000_000, "task-image"),
                        "pier_exit_code": 0, "actual_api_effort": "high" if side == "standard" else "max"}
                 for side in ("standard", "harness")}
        report = {"runs": sides, "interrupted_standard": [], "carried_standard_tokens": 0}
        runner["complete_report"](report, self.manifest, True)
        self.assertTrue(report["standard_quality_and_cache_met"])
        self.assertFalse(report["paired_completed_comparison_available"])

    def test_compare_rejects_incomplete_mismatched_and_changed_summaries(self):
        self.save_side("standard")
        run = self.trial_summary(self.manifest, self.root / "jobs" / "harness-live", "harness", False,
                                 5_000_000, "task-image")
        for changes, message in (({"manifest_sha256": "different"}, "do not belong to this manifest"),
                                 ({"combined_protected_tokens": None}, "summary is not settled"),
                                 ({"runs": {"harness": {**run, "pier_exit_code": 0, "passed": 185}}}, "results changed: passed")):
            with self.subTest(message=message):
                self.save_side("harness", **changes)
                with self.assertRaisesRegex(ValueError, message):
                    self.run_phase("compare")
        self.launch.assert_not_called()
        self.assertFalse((self.root / "comparison-summary.json").exists())

    def test_partial_result_remains_visible_without_completed_comparison(self):
        def partial_harness(*args):
            report = self.trial_summary(*args)
            if args[2] == "harness":
                report.update(passed=162, reward=0)
            return report

        self.trial.side_effect = partial_harness
        self.run_phase("standard-live")
        self.run_phase("harness-live")
        self.launch.reset_mock()
        report = self.run_phase("compare")
        self.assertFalse(report["paired_completed_comparison_available"])
        self.assertEqual(report["runs"]["harness"]["passed"], 162)
        self.launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
