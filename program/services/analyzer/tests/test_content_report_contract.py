"""Source preservation and storage bounds must match the JavaScript consumer."""

import json
from types import SimpleNamespace

import pytest

from liming_analyzer.adapters import StructureOutput, TranscriptOutput, TranscriptSegment, build_analysis_result
from liming_analyzer.content_analysis import _text, build_evidence_registry
from liming_analyzer.content_report_contract import (
    EVIDENCE_REGISTRY_MAX_ENTRIES,
    REPORT_MAX_UTF16_UNITS,
    utf16_units,
    validate_evidence_storage,
)


def test_dense_sources_retain_whitespace_unicode_and_full_text():
    text = "  会议记录😀\n" + "完整画面原文" * 700 + "\n  "
    media = SimpleNamespace(info=SimpleNamespace(duration_ms=1000))
    transcript = SimpleNamespace(segments=[SimpleNamespace(start_ms=0, end_ms=1000, text=text)])
    visuals = SimpleNamespace(
        keyframes=[SimpleNamespace(timestamp_ms=0, ocr_text=text, asset_id=None, roles=())],
        observations=[SimpleNamespace(kind="vision", start_ms=0, end_ms=0, text=text)],
        stats={},
    )
    registry = build_evidence_registry(media, transcript, visuals)
    assert [row["text"] for row in registry if row["source"] != "frame"] == [text, text, text]


def test_generated_text_uses_the_same_utf16_units_as_the_reader():
    assert utf16_units("甲😀乙") == 4
    assert _text("😀" * 1000, 2000)
    assert not _text("😀" * 1001, 2000)
    assert _text("😀" * 600, 1200)
    assert not _text("😀" * 601, 1200)


def test_evidence_rejects_an_unstorable_entry_and_total_before_model_requests():
    with pytest.raises(ValueError, match="text_exceeds_report_budget"):
        validate_evidence_storage([{"text": "😀" * (REPORT_MAX_UTF16_UNITS // 2 + 1)}])
    row = {"id": "ocr:0001", "text": "字" * 600_000}
    with pytest.raises(ValueError, match="registry_exceeds_report_budget"):
        validate_evidence_storage([row, row])
    with pytest.raises(ValueError, match="registry_exceeds_entry_limit"):
        validate_evidence_storage([{"text": ""}] * (EVIDENCE_REGISTRY_MAX_ENTRIES + 1))


@pytest.mark.parametrize("segment_count", [1, 2000])
def test_result_fits_large_transcript_metrics_without_losing_evidence(segment_count):
    transcript = TranscriptOutput("zh", [TranscriptSegment(0, 1000, "完整原稿")])
    registry = [{"id": "transcript:0001", "text": "完整证据"}]
    segment = {"source_segment_id": "transcript:0001", "start_ms": 0, "end_ms": 1000,
               "character_count": 4, "characters_per_second": 4, "status": "estimated"}
    statistics = {"segments": [segment] * segment_count, "character_count": 4 * segment_count}
    report = {
        "summary": "😀" * 400_000,
        "content_analysis": {"evidence_registry": registry, "metrics": {"transcript_statistics": statistics}},
    }

    result = build_analysis_result(transcript, StructureOutput("unified.v12", report))

    size = utf16_units(json.dumps(result.report, ensure_ascii=False, separators=(",", ":")))
    assert size <= REPORT_MAX_UTF16_UNITS
    result_content = result.report["content_analysis"]
    assert result_content["evidence_registry"] == registry
    result_statistics = result_content["metrics"]["transcript_statistics"]
    assert result_statistics["character_count"] == statistics["character_count"]
    assert result_statistics["segments"] == ([segment] if segment_count == 1 else [])
    assert len(statistics["segments"]) == segment_count
    assert result.transcript.full_text == "完整原稿"
