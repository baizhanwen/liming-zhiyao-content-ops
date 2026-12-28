"""Structured module recovery keeps reusable work and a finite request budget."""
import copy

import pytest
from test_content_review import failed_visual_candidate, reviewed_inputs
from test_reviewed_analysis import ReviewedSdk, run_reviewed
from test_unified_analysis import module_section, payload_of, run_unified

from liming_analyzer.content_analysis import MODULES, build_content_analysis_bundle


@pytest.mark.parametrize("reviewed", [False, True])
def test_schema_failure_gets_one_field_specific_repair_and_keeps_other_modules_once(reviewed):
    task = "content_classification:" + MODULES[1]
    sdk = ReviewedSdk()
    sdk.failures = {task: ["schema"]}
    result, sdk, ledger, *_rest = run_reviewed(sdk) if reviewed else run_unified(sdk=sdk)
    calls = [row for row in sdk.calls if row["task"] == task]
    assert len(calls) == 2
    assert "response_repair" not in payload_of(calls[0])
    repair = payload_of(calls[1])["response_repair"]
    assert "c:missing" in repair["issues"]
    assert "u.t" in repair["instruction"]
    assert result.report["unified_report"]["status"] == "complete"
    assert module_section(result, MODULES[1])["diagnostics"]["attempts"] == 2
    assert sum(row["task"] == task and row["status"] == "started" for row in ledger.events) == 2
    assert sum(row["task"] == task and row["status"] == "failed" for row in ledger.events) == 1
    for module in (MODULES[0], "visual", "synthesis"):
        assert sum(row["task"] == "content_classification:" + module for row in sdk.calls) == 1


@pytest.mark.parametrize("reviewed", [False, True])
@pytest.mark.parametrize("failures", [["schema", "schema"], ["length", "schema"]])
def test_second_silent_repair_and_post_length_repair_recover_within_three_attempts(reviewed, failures):
    task = "content_classification:" + MODULES[0]
    sdk = ReviewedSdk()
    sdk.failures = {task: failures}
    result, sdk, ledger, *_rest = run_reviewed(sdk) if reviewed else run_unified(sdk=sdk)
    assert sum(row["task"] == task for row in sdk.calls) == 3
    assert sum(row["task"] == task and row["status"] == "started" for row in ledger.events) == 3
    assert result.report["unified_report"]["status"] == "complete"
    assert module_section(result, MODULES[0])["status"] == "completed"
    assert module_section(result, MODULES[0])["diagnostics"]["attempts"] == 3


@pytest.mark.parametrize("reviewed", [False, True])
@pytest.mark.parametrize("failures", [["schema", "schema", "schema"], ["length", "schema", "schema"]])
def test_length_and_schema_repairs_share_the_same_three_paid_request_limit(reviewed, failures):
    task = "content_classification:" + MODULES[0]
    sdk = ReviewedSdk()
    sdk.failures = {task: failures}
    result, sdk, ledger, *_rest = run_reviewed(sdk) if reviewed else run_unified(sdk=sdk)
    assert sum(row["task"] == task for row in sdk.calls) == 3
    assert sum(row["task"] == task and row["status"] == "started" for row in ledger.events) == 3
    assert module_section(result, MODULES[0])["status"] == "failed"
    assert module_section(result, MODULES[0])["diagnostics"]["attempts"] == 3


@pytest.mark.parametrize("reviewed", [False, True])
def test_semantic_reference_error_is_repaired_using_the_same_input_and_exact_failure(reviewed):
    task = "content_classification:" + MODULES[0]

    class BadReferenceSdk(ReviewedSdk):
        def create_with_completion(self, **arguments):
            response, completion = super().create_with_completion(**arguments)
            payload = payload_of(arguments)
            if payload.get("m") == MODULES[0] and self.attempts[task] == 1:
                raw = response.model_dump()
                raw["c"][0]["e"] = [len(payload["e"]) + 10]
                response = arguments["response_model"].model_validate(raw)
            return response, completion

    result, sdk, _ledger, *_rest = run_reviewed(BadReferenceSdk()) if reviewed else run_unified(sdk=BadReferenceSdk())
    calls = [payload_of(row) for row in sdk.calls if row["task"] == task]
    assert len(calls) == 2
    assert calls[1]["response_repair"]["issues"] == ["compact_evidence_index"]
    original = copy.deepcopy(calls[1])
    original.pop("response_repair")
    assert original == calls[0]
    assert module_section(result, MODULES[0])["status"] == "completed"


def test_explicit_saved_candidate_repair_carries_error_and_requests_only_failed_module_once():
    from test_content_module_protocol import compact_synthetic_response

    inputs, review = reviewed_inputs()
    current, failed = failed_visual_candidate(inputs, review)
    failed["candidate"]["c"][0]["e"] = [999_999]
    calls = []

    def request(module, wire, cap):
        calls.append((module, copy.deepcopy(wire)))
        return compact_synthetic_response(module, wire, cap)

    result = build_content_analysis_bundle(*inputs, request, review_context=review,
        resume_modules=current["module_results"], resume_failures={"visual": failed}, retry_module_keys=("visual",))
    assert [module for module, _wire in calls] == ["visual"]
    assert "compact_evidence_index" in calls[0][1]["response_repair"]["issues"]
    assert result["content_analysis"]["status"] == "complete"


def test_targeted_repair_refreshes_synthesis_when_new_active_topic_classifications_change_its_input():
    task = "content_classification:" + MODULES[0]

    class TopicAwareSdk(ReviewedSdk):
        def create_with_completion(self, **arguments):
            response, completion = super().create_with_completion(**arguments)
            payload = payload_of(arguments)
            if payload.get("m") == "synthesis":
                value = response.model_dump(mode="json")
                topic_known = any(row[0] == "选题赛道" for row in payload["prior"])
                value["f"][0]["x"] = ("职场成长赛道，以会后行动清单教学为主题。" if topic_known
                                         else "选题分类尚未取得，保留其余独立观察。")
                response = arguments["response_model"].model_validate(value)
            return response, completion

    first_sdk = TopicAwareSdk()
    first_sdk.failures = {task: ["schema", "schema", "schema"]}
    first, _sdk, _ledger, checkpoints = run_reviewed(first_sdk)
    previous = checkpoints[-1]
    assert module_section(first, MODULES[0])["status"] == "failed"
    assert module_section(first, "synthesis")["status"] == "completed"
    assert "选题分类尚未取得" in module_section(first, "synthesis")["findings"][0]["text"]
    original_signature = previous["modules"]["synthesis"]["signature"]

    result, sdk, ledger, resumed = run_reviewed(TopicAwareSdk(), checkpoint=previous, targets=[MODULES[0]])
    assert [row["task"] for row in sdk.calls] == [task, "content_classification:synthesis"]
    assert sum(row["status"] == "started" for row in ledger.events) == 2
    assert result.report["unified_report"]["status"] == "complete"
    assert module_section(result, "synthesis")["diagnostics"]["reused"] is False
    assert "会后行动清单教学" in module_section(result, "synthesis")["findings"][0]["text"]
    for module in (MODULES[1], "visual"):
        assert module_section(result, module)["diagnostics"]["reused"] is True
        assert resumed[-1]["modules"][module] == previous["modules"][module]
    saved = resumed[-1]["modules"]["synthesis"]
    assert "generation_signature" not in saved
    assert "revalidated_from_signature" not in saved
    assert saved["signature"] != original_signature
    assert resumed[-1]["source_signature"] == previous["source_signature"]


def test_changed_source_cannot_revalidate_a_previous_synthesis_on_targeted_retry():
    from dataclasses import replace

    from test_reviewed_analysis import review_inputs

    _first, _sdk, _ledger, checkpoints = run_reviewed()
    media, transcript, visuals = review_inputs()
    media = replace(media, info=replace(media.info, width=media.info.width + 1))
    from liming_analyzer.source_errors import CheckpointSourceChanged
    from liming_analyzer.worker import classify_worker_error

    sdk = ReviewedSdk()
    saved = copy.deepcopy(checkpoints[-1])
    with pytest.raises(CheckpointSourceChanged, match="完整重新分析") as error:
        run_reviewed(sdk, checkpoint=checkpoints[-1], targets=[MODULES[0]], custom_inputs=(media, transcript, visuals))
    assert classify_worker_error(error.value)[0] == "CHECKPOINT_SOURCE_CHANGED"
    assert not sdk.calls
    assert saved == checkpoints[-1]
