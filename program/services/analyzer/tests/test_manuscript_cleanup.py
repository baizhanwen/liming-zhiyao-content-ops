"""Offline tests for direct ASR cleanup and evidence-bound manuscript reuse."""
import copy
from dataclasses import replace
from unittest.mock import patch

import pytest
from test_reviewed_analysis import ReviewedSdk, review_inputs, run_reviewed
from test_unified_analysis import payload_of

from liming_analyzer.adapters import TranscriptOutput, TranscriptSegment
from liming_analyzer.content_analysis import MODULES
from liming_analyzer.manuscript_cleanup import MAX_CHARACTERS, MAX_SEGMENTS, cleanup_manuscript


def test_cleaned_asr_reaches_text_analysis_with_original_order_and_timestamps():
    media, transcript, visuals = review_inputs()
    raw = "然后咱们这个，是，就是看一下这个会议季要怎么整里。"
    cleaned = "接下来，看看这份会议纪要该怎么整理。"
    transcript = replace(transcript, segments=(transcript.segments[0], replace(transcript.segments[1], text=raw),
                                               transcript.segments[2]))
    sdk = ReviewedSdk()
    def organize(value):
        value["segments"][1]["text"] = cleaned
        return value
    sdk.mutate_canonical = organize
    with patch("liming_analyzer.canonical_review.build_reviewed_transcript", side_effect=AssertionError), \
         patch("liming_analyzer.canonical_review.restore_reviewed_transcript", side_effect=AssertionError):
        result, _, _, checkpoints = run_reviewed(sdk, custom_inputs=(media, transcript, visuals))
    report = result.report
    document = report["unified_report"]
    assert document["outcome"]["manuscript"] == "organized"
    assert document["methodology"]["transcript_review_method"] == "contextual_cleanup"
    assert report["analysis_meta"]["transcript_review_method"] == "contextual_cleanup"
    assert report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 0
    assert document["canonical"]["status"] == "completed"
    assert document["outcome"]["review_segment_count"] == 0
    assert checkpoints[0]["transcript_review_method"] == "contextual_cleanup"
    assert checkpoints[-1]["canonical"]["validation_version"] == "contextual-cleanup.v1"
    assert transcript.segments[1].text == raw
    for index, (row, original) in enumerate(zip(document["canonical"]["segments"], transcript.segments, strict=True), 1):
        assert row["source_segment_id"] == f"transcript:{index:04d}"
        assert (row["start_ms"], row["end_ms"], row["original_text"]) == (original.start_ms, original.end_ms, original.text)
        assert row["review_status"] == "accepted" and row["candidate_text"] is None and not row["issues"]
    assert cleaned in report["spoken_script_set"]["corrected_original"]["text"]
    assert cleaned == next(row["text"] for row in report["content_analysis"]["evidence_registry"]
                           if row["id"] == "transcript:0002")
    editor, *requests = sdk.calls
    assert editor["task"] == "canonical_review"
    assert set(payload_of(editor)) == {"protocol_version", "method", "batch_id", "before", "segments", "after"}
    assert [row["text"] for row in payload_of(editor)["segments"]] == [row.text for row in transcript.segments]
    assert "上下文" in editor["messages"][0]["content"]
    for module in MODULES[:2]:
        body = next(payload_of(request) for request in requests if request["task"] == "content_classification:" + module)
        assert [row["x"] for row in body["e"] if row["s"] == "t"][1] == cleaned
    resumed, sdk, ledger, _ = run_reviewed(checkpoint=checkpoints[-1], targets=["visual"],
                                           custom_inputs=(media, transcript, visuals))
    assert not sdk.calls and not ledger.events
    assert resumed.report["unified_report"]["canonical"] == document["canonical"]


def test_scoped_retry_requires_saved_organized_script_before_calling_model():
    _, _, _, checkpoints = run_reviewed()
    checkpoint = {**checkpoints[-1], "canonical": None}
    sdk = ReviewedSdk()

    with pytest.raises(RuntimeError, match="口播整理检查点"):
        run_reviewed(sdk, checkpoint=checkpoint, targets=["visual"])

    assert not sdk.calls


@pytest.mark.parametrize("failure", ["missing", "reordered", "extra", "duplicate", "empty", "boolean", "timeout"])
def test_cleanup_rejects_malformed_batches_without_candidates_or_missing_evidence(failure):
    sdk = ReviewedSdk()
    def break_response(value):
        rows = value["segments"]
        if failure == "missing":
            rows.pop()
        elif failure == "reordered":
            rows.reverse()
        elif failure == "extra":
            rows[0]["start_ms"] = 100
        elif failure == "duplicate":
            rows[1]["s"] = 1
        elif failure == "empty":
            rows[0]["text"] = "  "
        elif failure == "boolean":
            rows[0]["s"] = True
        else:
            raise TimeoutError("private error")
        return value
    sdk.mutate_canonical = break_response
    result, _, _, checkpoints = run_reviewed(sdk)
    report = result.report
    assert report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 3
    assert report["unified_report"]["outcome"]["review_segment_count"] == 0
    assert report["unified_report"]["outcome"]["manuscript"] == "organized"
    assert [row["text"] for row in report["content_analysis"]["evidence_registry"] if row["source"] == "transcript"] == [
        row.text for row in review_inputs()[1].segments]
    assert "private error" not in repr(report)
    resumed, sdk, _, _ = run_reviewed(checkpoint=checkpoints[-1])
    assert not sdk.calls
    assert resumed.report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 3


def test_cleanup_is_bounded_contextual_and_resumes_at_a_complete_batch_boundary():
    transcript = TranscriptOutput("zh", tuple(TranscriptSegment(i * 20, i * 20 + 15, f"这是原始第{i}句")
                                              for i in range(105)))
    calls, checkpoints = [], []
    def organize(payload):
        calls.append(payload)
        assert len(payload["segments"]) <= MAX_SEGMENTS
        assert sum(len(row["text"]) for row in payload["segments"]) <= MAX_CHARACTERS
        if len(calls) == 2:
            raise TimeoutError()
        return {"segments": [{**row, "text": row["text"] + "。"} for row in payload["segments"]]}
    def checkpoint(value):
        checkpoints.append(value)
        if len(checkpoints) == 1:
            raise RuntimeError("stop after first checkpoint")
    with pytest.raises(RuntimeError, match="stop after first checkpoint"):
        cleanup_manuscript(transcript, organize, on_checkpoint=checkpoint)
    assert len(calls) == 1
    result = cleanup_manuscript(transcript, organize, resume=checkpoints[-1], on_checkpoint=checkpoint)
    assert len(calls) == 3
    assert calls[0]["after"] == [row.text for row in transcript.segments[48:50]]
    assert calls[1]["before"] == [row.text for row in transcript.segments[46:48]]
    assert result.diagnostics["fallback_segments"] == MAX_SEGMENTS
    assert [row.text for row in result.analysis_transcript.segments] == [
        row.text if 48 <= i < 96 else row.text + "。" for i, row in enumerate(transcript.segments)]
    assert cleanup_manuscript(transcript, None, resume=checkpoints[-1], revalidation_only=True).segments == result.segments
    tampered = copy.deepcopy(checkpoints[-1])
    tampered["segments"][0]["text"] = "改动过的缓存"
    with pytest.raises(RuntimeError, match="未通过复验"):
        cleanup_manuscript(transcript, organize, resume=tampered, revalidation_only=True)
    assert len(calls) == 3


def test_oversized_single_slot_preserves_source_and_does_not_swallow_adjacent_lines():
    source = TranscriptOutput("zh", (TranscriptSegment(0, 50, "甲" * (MAX_CHARACTERS + 1)),
                                     TranscriptSegment(50, 60, "第二句")))
    calls = []
    def organize(payload):
        calls.append(payload)
        return {"segments": [{"s": 2, "text": "第二句。"}]}
    result = cleanup_manuscript(source, organize)
    assert len(calls) == 1 and calls[0]["before"] == ["甲" * 120]
    assert result.diagnostics["fallback_segments"] == 1
    assert result.analysis_transcript.segments[0] == source.segments[0]
    assert result.analysis_transcript.segments[1].text == "第二句。"
