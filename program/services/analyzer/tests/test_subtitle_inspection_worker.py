from __future__ import annotations

import hashlib
import io
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from liming_analyzer.api_client import (
    AnalyzerApiClient,
    AnalyzerApiError,
    ClaimedSubtitleInspection,
)
from liming_analyzer.subtitle_inspection_worker import (
    process_subtitle_inspection_once,
    run_subtitle_inspection,
)
from liming_analyzer.worker import run_forever


def _claim(source: bytes = b"synthetic video") -> ClaimedSubtitleInspection:
    return ClaimedSubtitleInspection(
        "inspection-id", 100, 3_600, "lease-id", len(source), hashlib.sha256(source).hexdigest(),
    )


def test_claim_and_complete_use_only_the_inspection_service_contract():
    expected = _claim()
    posts = []

    def transport(method, url, headers, body):
        posts.append((method, url, headers, json.loads(body)))
        if url.endswith("/claim"):
            return 200, json.dumps({"inspection": {
                "id": expected.id, "startMs": expected.start_ms, "endMs": expected.end_ms,
                "leaseToken": expected.lease_token, "sizeBytes": expected.size_bytes,
                "sha256": expected.sha256,
            }}).encode()
        return 200, b"{}"

    client = AnalyzerApiClient("http://localhost", "synthetic-token", "worker-test", transport)
    assert client.claim_subtitle_inspection() == expected
    client.complete_subtitle_inspection(expected, {"error": "OCR_UNAVAILABLE"})
    assert posts[0][3] == {"workerId": "worker-test"}
    assert posts[1][2]["Authorization"] == "Bearer synthetic-token"
    assert posts[1][2]["X-Inspection-Lease"] == expected.lease_token
    assert posts[1][3] == {"error": "OCR_UNAVAILABLE"}


@pytest.mark.parametrize("reply", [(404, b"<html>not found</html>"), (204, b"")])
def test_missing_or_idle_inspection_endpoint_has_no_work(reply):
    client = AnalyzerApiClient("http://localhost", "test-token", "worker-test", lambda *_: reply)
    assert client.claim_subtitle_inspection() is None


def test_source_download_checks_size_and_digest_and_cleans_invalid_bytes(tmp_path, monkeypatch):
    source = b"synthetic video"
    client = AnalyzerApiClient("http://localhost", "test-token", "worker-test")
    inspection = _claim(source)
    destination = tmp_path / "source-video"
    response_source = [source]

    def urlopen(request, timeout):
        assert request.full_url == f"http://localhost/api/internal/subtitle-inspections/{inspection.id}"
        assert request.get_header("Authorization") == "Bearer test-token"
        assert request.get_header("X-inspection-lease") == inspection.lease_token
        response = io.BytesIO(response_source[0])
        response.headers = {"Content-Length": str(len(response_source[0]))}
        return response

    monkeypatch.setattr("urllib.request.urlopen", urlopen)
    assert client.download_subtitle_inspection_source(inspection, destination).read_bytes() == source
    destination.unlink()
    response_source[0] = b"x" * len(source)
    with pytest.raises(AnalyzerApiError, match="SOURCE_INTEGRITY_MISMATCH"):
        client.download_subtitle_inspection_source(inspection, destination)
    assert not destination.exists()
    assert not destination.with_suffix(".part").exists()


def test_subprocess_timeout_is_bounded_and_temporary_video_is_removed(monkeypatch):
    workspaces = []
    inspection = _claim()

    def blocked(command, *, input, timeout, **_options):
        work = Path(command[-1])
        workspaces.append(work)
        assert inspection.lease_token not in command
        assert json.loads(input)["lease_token"] == inspection.lease_token
        assert timeout <= 110
        (work / "source-video").write_bytes(b"synthetic video")
        raise subprocess.TimeoutExpired(command, timeout)

    monkeypatch.setattr("subprocess.run", blocked)
    assert run_subtitle_inspection(inspection) == {"error": "INSPECTION_FAILED"}
    assert workspaces and not workspaces[0].exists()


def test_inspection_releases_idle_analysis_process_and_tolerates_a_superseded_lease():
    inspection = _claim()
    operations = []

    def complete(job, result):
        operations.append(("complete", job.id, result))
        raise AnalyzerApiError(409, "LEASE_CHANGED", "synthetic expired lease")

    client = SimpleNamespace(claim_subtitle_inspection=lambda: inspection,
                             complete_subtitle_inspection=complete)
    assert process_subtitle_inspection_once(
        client, release_processor=lambda: operations.append("release"),
        run=lambda _job: {"error": "OCR_UNAVAILABLE"},
    )
    assert operations == ["release", ("complete", inspection.id, {"error": "OCR_UNAVAILABLE"})]


def test_optional_inspection_transport_failure_does_not_stop_ordinary_claim(monkeypatch):
    operations = []

    def inspect():
        operations.append("inspection")
        raise AnalyzerApiError(503, "UNAVAILABLE", "synthetic transport failure")

    def process_once(*_args):
        operations.append("analysis")
        return True

    monkeypatch.setattr("liming_analyzer.worker.process_once", process_once)
    run_forever(None, None, stop=lambda: len(operations) >= 2, process_inspection=inspect)
    assert operations == ["inspection", "analysis"]
