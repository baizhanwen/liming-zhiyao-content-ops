"""Storage bounds shared with the web reader, measured in UTF-16 code units."""

from __future__ import annotations

import json
from collections.abc import Mapping
from importlib.resources import files
from typing import Any

_contract = json.loads(files("liming_analyzer").joinpath(
    "resources/content-report-contract.v1.json",
).read_text(encoding="utf-8"))
REPORT_MAX_UTF16_UNITS = _contract["report_max_utf16_units"]
EVIDENCE_REGISTRY_MAX_ENTRIES = _contract["evidence_registry_max_entries"]
RETIRED_DIMENSION_IDS = frozenset(_contract.get("retired_dimension_ids", ()))


def utf16_units(text: str) -> int:
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def _fits_report_storage(report: Mapping[str, Any]) -> bool:
    encoded = json.dumps(dict(report), ensure_ascii=False, separators=(",", ":"))
    return utf16_units(encoded) <= REPORT_MAX_UTF16_UNITS


def fit_report_storage(report: Mapping[str, Any]) -> Mapping[str, Any]:
    """Keep the report and its evidence intact by removing derived detail under storage pressure."""
    if _fits_report_storage(report):
        return report

    content = report.get("content_analysis")
    metrics = content.get("metrics") if isinstance(content, dict) else None
    statistics = metrics.get("transcript_statistics") if isinstance(metrics, dict) else None
    if isinstance(statistics, dict) and statistics.get("segments"):
        # These measurements can be reproduced from the separately saved raw transcript.
        # Keep the full-video totals and the array required by the report schema.
        return {
            **report,
            "content_analysis": {
                **content,
                "metrics": {**metrics, "transcript_statistics": {**statistics, "segments": []}},
            },
        }
    return report


def validate_evidence_storage(registry: list[dict[str, Any]]) -> None:
    """Preserve raw sources while rejecting evidence that cannot fit a report."""
    if len(registry) > EVIDENCE_REGISTRY_MAX_ENTRIES:
        raise ValueError("content_evidence_registry_exceeds_entry_limit")
    if any(utf16_units(row["text"]) > REPORT_MAX_UTF16_UNITS for row in registry):
        raise ValueError("content_evidence_text_exceeds_report_budget")
    encoded = json.dumps(registry, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    if utf16_units(encoded) > REPORT_MAX_UTF16_UNITS:
        raise ValueError("content_evidence_registry_exceeds_report_budget")
