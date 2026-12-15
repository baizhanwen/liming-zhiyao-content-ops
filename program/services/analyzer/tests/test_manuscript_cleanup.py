"""Full-manuscript integration, no paid model calls."""
from unittest.mock import patch

import pytest
from test_reviewed_analysis import ReviewedSdk, review_inputs, run_reviewed
from test_unified_analysis import payload_of

from liming_analyzer.adapters import TranscriptOutput, TranscriptSegment
from liming_analyzer.content_analysis import MODULES
from liming_analyzer.manuscript_cleanup import cleanup_manuscript


def test_whole_document_one_call_free_rewrite_reaches_report_and_analysis():
    media, transcript, visuals = review_inputs()
    original = transcript.full_text
    edited = "开头直接讲重点，不用再绕圈子。\n\n这份会议纪要该怎么整理？分两步就行。"
    sdk = ReviewedSdk()
    sdk.mutate_canonical = lambda _: {"text": edited}
    with patch("liming_analyzer.canonical_review.build_reviewed_transcript", side_effect=AssertionError):
        result, _, _, checkpoints = run_reviewed(sdk)
    report = result.report
    doc = report["unified_report"]
    assert doc["outcome"]["manuscript"] == "organized"
    assert doc["canonical"]["paragraphs"] == edited.split("\n\n")
    assert report["spoken_script_set"]["corrected_original"]["text"] == edited
    assert report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 0
    assert doc["canonical"]["segments"][0]["original_text"] == original
    assert doc["canonical"]["segments"][0]["end_ms"] == transcript.segments[-1].end_ms
    assert transcript.full_text == original
    editor, *requests = sdk.calls
    assert payload_of(editor) == {"text": original}
    assert "全文" in editor["messages"][0]["content"]
    assert not any(row["task"].startswith("canonical") for row in requests)
    for module in MODULES[:2]:
        body = next(payload_of(r) for r in requests if r["task"] == "content_classification:" + module)
        assert "会议纪要" in "".join(r["x"] for r in body["e"] if r["s"] == "t")
    resumed, sdk, ledger, _ = run_reviewed(checkpoint=checkpoints[-1], targets=["visual"])
    assert not sdk.calls and not ledger.events
    assert resumed.report["unified_report"]["canonical"] == doc["canonical"]


def test_single_full_request_including_long_segments_and_reusable_checkpoint():
    source = TranscriptOutput("zh", tuple(TranscriptSegment(i * 50, i * 50 + 40,
        "甲" * 2400 if i == 0 else f"这是第{i}句原始转写") for i in range(105)))
    calls, checkpoints = [], []
    def edit(payload):
        calls.append(payload)
        return {"text": "一段完整的新文案。\n这是第104句原始转写。"}
    result = cleanup_manuscript(source, edit, on_checkpoint=checkpoints.append)
    assert calls == [{"text": source.full_text}]
    assert len(checkpoints) == 1
    assert result.segments[0]["end_ms"] == source.segments[103].end_ms
    assert result.segments[1]["start_ms"] == source.segments[104].start_ms
    assert cleanup_manuscript(source, None, resume=checkpoints[0], revalidation_only=True).segments == result.segments
    edited = {**checkpoints[0], "text": "tampered"}
    with pytest.raises(RuntimeError, match="未通过复验"):
        cleanup_manuscript(source, edit, resume=edited, revalidation_only=True)
    assert len(calls) == 1


def test_scoped_retry_requires_saved_organized_script_before_calling_model():
    _, _, _, checkpoints = run_reviewed()
    sdk = ReviewedSdk()
    with pytest.raises(RuntimeError, match="口播整理检查点"):
        run_reviewed(sdk, checkpoint={**checkpoints[-1], "canonical": None}, targets=["visual"])
    assert not sdk.calls


@pytest.mark.parametrize("failure", ["missing", "empty", "timeout"])
def test_fallback_is_labeled_original_and_reused(failure):
    sdk = ReviewedSdk()
    def fail(_):
        if failure == "timeout":
            raise TimeoutError("private error")
        return {} if failure == "missing" else {"text": "  "}
    sdk.mutate_canonical = fail
    result, _, _, checkpoints = run_reviewed(sdk)
    assert result.report["unified_report"]["outcome"]["manuscript"] == "original"
    assert result.report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 3
    assert "private error" not in repr(result.report)
    assert [r["text"] for r in result.report["content_analysis"]["evidence_registry"]
            if r["source"] == "transcript"] == [s.text for s in review_inputs()[1].segments]
    resumed, sdk, _, _ = run_reviewed(checkpoint=checkpoints[-1])
    assert not sdk.calls
    assert resumed.report["analysis_meta"]["transcript_cleanup_fallback_segments"] == 3
