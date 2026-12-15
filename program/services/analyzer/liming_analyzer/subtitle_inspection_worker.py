"""Process an on-demand subtitle read in an OCR-only, time-bounded subprocess."""
from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import tempfile
from collections.abc import Callable, Mapping
from dataclasses import asdict
from pathlib import Path
from typing import Any

from .api_client import AnalyzerApiClient, AnalyzerApiError, ClaimedSubtitleInspection
from .subtitle_inspection import SubtitleSourceUnavailable, inspect_burned_subtitles

logger = logging.getLogger(__name__)
_WORK_TIMEOUT_SECONDS = 110
_MAX_OUTPUT_BYTES = 700 * 1024  # Five 96 KiB images expanded to base64 plus bounded OCR text.


def run_subtitle_inspection(inspection: ClaimedSubtitleInspection) -> Mapping[str, Any]:
    with tempfile.TemporaryDirectory(prefix="liming-subtitle-job-") as directory:
        work = Path(directory)
        command = [sys.executable, "-m", "liming_analyzer.subtitle_inspection_worker", str(work)]
        try:
            process = subprocess.run(
                command, input=json.dumps(asdict(inspection)).encode(),
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=_WORK_TIMEOUT_SECONDS, check=False,
            )
            output = work / "result.json"
            if process.returncode == 0 and output.stat().st_size <= _MAX_OUTPUT_BYTES:
                result = json.loads(output.read_bytes())
                if isinstance(result, dict):
                    return result
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            logger.warning("Subtitle inspection subprocess failed (%s).", type(error).__name__)
    return {"error": "INSPECTION_FAILED"}


def process_subtitle_inspection_once(
    client: AnalyzerApiClient, *, release_processor: Callable[[], None],
    run: Callable[[ClaimedSubtitleInspection], Mapping[str, Any]] = run_subtitle_inspection,
) -> bool:
    inspection = client.claim_subtitle_inspection()
    if inspection is None:
        return False
    # Avoid holding the idle analysis child's models in memory alongside PaddleOCR.
    release_processor()
    result = run(inspection)
    try:
        client.complete_subtitle_inspection(inspection, result)
    except AnalyzerApiError as error:
        if error.status != 409:
            raise
        logger.info("Subtitle inspection lease changed: %s", inspection.id)
    return True


def _inspect_in_child(inspection: ClaimedSubtitleInspection, work: Path) -> Mapping[str, Any]:
    from .bootstrap import (
        AnalyzerSettings,
        _configure_paddlex_model_source,
        _initialize_model_with_cache_repair,
        _paddlex_cache_paths,
        build_client,
    )
    from .providers import PaddleOcrEngine

    settings = AnalyzerSettings.from_environment()
    source_path = work / "source-video"
    try:
        build_client(settings).download_subtitle_inspection_source(inspection, source_path)
    except (AnalyzerApiError, OSError, ValueError):
        return {"error": "SOURCE_UNAVAILABLE"}
    try:
        cache = Path(settings.model_cache).expanduser().resolve() / "paddlex"
        cache.mkdir(parents=True, exist_ok=True)
        _configure_paddlex_model_source(settings.paddle_model_source)
        os.environ["PADDLE_PDX_CACHE_HOME"] = str(cache)
        ocr = _initialize_model_with_cache_repair(
            "PaddleOCR visual recognition",
            lambda: PaddleOcrEngine(
                detection_model=settings.paddle_ocr_detection_model,
                recognition_model=settings.paddle_ocr_recognition_model,
            ),
            cache,
            _paddlex_cache_paths(settings),
        )
    except (OSError, ImportError, RuntimeError, ValueError):
        return {"error": "OCR_UNAVAILABLE"}
    try:
        result = inspect_burned_subtitles(source_path, inspection.start_ms, inspection.end_ms,
                                         ocr=ocr)
    except SubtitleSourceUnavailable:
        return {"error": "SOURCE_UNAVAILABLE"}
    except ImportError:
        return {"error": "OCR_UNAVAILABLE"}
    return {"frames": result["frames"]}


if __name__ == "__main__":
    job = ClaimedSubtitleInspection(**json.loads(sys.stdin.buffer.read(4096)))
    work_directory = Path(sys.argv[1])
    # Put the OCR crops under the same parent-owned temporary directory, so
    # they are cleaned up even when the owner terminates this child on timeout.
    tempfile.tempdir = str(work_directory)
    response = _inspect_in_child(job, work_directory)
    (work_directory / "result.json").write_text(json.dumps(response, ensure_ascii=False),
                                                encoding="utf-8")
