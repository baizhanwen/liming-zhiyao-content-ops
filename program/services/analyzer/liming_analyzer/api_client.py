from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, BinaryIO, Protocol
from urllib.parse import urlencode

if TYPE_CHECKING:
    from .adapters import SourceMetadata

logger = logging.getLogger(__name__)
SOURCE_UPLOAD_TIMEOUT_SECONDS = 120
_SUBTITLE_INSPECTION_SOURCE_LIMIT = 1024 * 1024 * 1024


class AnalyzerApiError(RuntimeError):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.status = status
        self.code = code


class Transport(Protocol):
    def __call__(self, method: str, url: str, headers: Mapping[str, str], body: bytes | BinaryIO) -> tuple[int, bytes]: ...


class _SourceUploadBody:
    """Bound every read and never send more than the declared source length."""

    def __init__(self, stream: BinaryIO, length: int) -> None:
        self.stream, self.remaining = stream, length

    def read(self, size: int = -1) -> bytes:
        if not self.remaining or size == 0:
            return b""
        count = min(self.remaining, 1024 * 1024, size if size > 0 else 1024 * 1024)
        chunk = self.stream.read(count)
        if not chunk:
            raise OSError("Source artifact ended before its declared length")
        self.remaining -= len(chunk)
        return chunk


@dataclass(frozen=True)
class ClaimedJob:
    id: str
    organization_id: str
    project_id: str
    video_id: str
    source_type: str
    status: str
    progress: int
    version: int
    source: Mapping[str, Any]
    analysis_profile: str = "standard"
    checkpoint_stage: str | None = None
    checkpoint: Mapping[str, Any] | None = None
    resume_count: int = 0
    attempt_count: int = 0
    lease_expires_at: str | None = None


@dataclass(frozen=True)
class ClaimedSubtitleInspection:
    id: str
    start_ms: int
    end_ms: int
    lease_token: str
    size_bytes: int
    sha256: str


@dataclass(frozen=True)
class TranscriptResult:
    language: str
    full_text: str
    segments: list[Mapping[str, Any]]
    confidence: int | None = None


@dataclass(frozen=True)
class AnalysisResult:
    schema_version: str
    report: Mapping[str, Any]
    confidence: int | None = None
    transcript: TranscriptResult | None = None
    model_provider: str | None = None
    model_name: str | None = None
    prompt_version: str | None = None
    source_metadata: SourceMetadata | None = None


def _urllib_transport(method: str, url: str, headers: Mapping[str, str], body: bytes | BinaryIO, *, timeout_seconds: float = 30) -> tuple[int, bytes]:
    request = urllib.request.Request(url, data=None if method == "GET" else body, headers=dict(headers), method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


class AnalyzerApiClient:
    def __init__(self, base_url: str, token: str, worker_id: str, transport: Transport | None = None, *, browser_auth_probe: Callable[[], Mapping[str, Any]] | None = None, browser_auth_interval_seconds: float = 60.0, browser_auth_nonblocking: bool = False) -> None:
        if not base_url.startswith(("http://", "https://")):
            raise ValueError("base_url must be HTTP or HTTPS")
        if not token.strip() or not worker_id.strip():
            raise ValueError("token and worker_id are required")
        self.base_url = base_url.rstrip("/")
        self.worker_id = worker_id
        self._token = token
        self._transport = transport or _urllib_transport
        self._browser_auth_probe = browser_auth_probe
        self._browser_auth_interval_seconds = max(5.0, browser_auth_interval_seconds)
        self._last_browser_auth: Mapping[str, Any] | None = None
        self._last_browser_auth_at = 0.0
        self._browser_auth_nonblocking = browser_auth_nonblocking
        self._browser_probe_thread: threading.Thread | None = None

    def _browser_auth(self) -> Mapping[str, Any] | None:
        if self._browser_auth_probe is None:
            return None
        now = time.monotonic()
        if self._last_browser_auth is not None and now - self._last_browser_auth_at < self._browser_auth_interval_seconds:
            return self._last_browser_auth
        if self._browser_auth_nonblocking:
            if self._browser_probe_thread is None or not self._browser_probe_thread.is_alive():
                self._browser_probe_thread = threading.Thread(target=self._read_browser_auth, daemon=True, name="analyzer-browser-probe")
                self._browser_probe_thread.start()
            # A stuck browser probe never blocks claiming or task heartbeats, and
            # stale logged-in results are not advertised indefinitely.
            return {"status": "unknown", "message": "主机浏览器登录状态正在检测，可使用已上传的 Cookie。"}
        return self._read_browser_auth()

    def _read_browser_auth(self) -> Mapping[str, Any]:
        try:
            status = dict(self._browser_auth_probe())
        except Exception:
            status = {"status": "unavailable", "message": "暂时无法检测分析主机浏览器登录状态。"}
        previous_status = self._last_browser_auth.get("status") if self._last_browser_auth else None
        if status.get("status") != previous_status:
            safe_status = status.get("status") if status.get("status") in {"logged_in", "not_logged_in", "unavailable", "disabled", "unknown"} else "unknown"
            logger.info("Browser probe state changed: status=%s", safe_status)
        self._last_browser_auth = status
        self._last_browser_auth_at = time.monotonic()
        return status
    def _post(self, path: str, payload: Mapping[str, Any], *, allow_empty: bool = False,
              request_headers: Mapping[str, str] | None = None,
              timeout_seconds: float | None = None) -> Mapping[str, Any] | None:
        arguments = (
            "POST",
            f"{self.base_url}{path}",
            {"Authorization": f"Bearer {self._token}", "Content-Type": "application/json",
             "Accept": "application/json", **(request_headers or {})},
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        )
        # Heartbeats run in the owner process; a stalled local HTTP connection
        # must not postpone subprocess timeout/cancellation for 30 seconds.
        try:
            timeout = 3 if path.endswith("/heartbeat") else timeout_seconds
            status, raw = (_urllib_transport(*arguments, timeout_seconds=timeout)
                           if timeout is not None and self._transport is _urllib_transport
                           else self._transport(*arguments))
        except OSError as error:
            if not path.endswith("/heartbeat"):
                raise
            logger.warning("Analyzer API transport unavailable: operation=heartbeat type=%s", type(error).__name__)
            raise AnalyzerApiError(503, "ANALYZER_HEARTBEAT_UNAVAILABLE", "分析服务心跳请求超时或连接中断。") from error
        if status == 204 and allow_empty:
            return None
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise AnalyzerApiError(status, "INVALID_RESPONSE", "response is not valid JSON") from error
        if not 200 <= status < 300:
            error = data.get("error", {}) if isinstance(data, dict) else {}
            raise AnalyzerApiError(status, str(error.get("code", "API_ERROR")), str(error.get("message", "request failed")))
        if not isinstance(data, dict):
            raise AnalyzerApiError(status, "INVALID_RESPONSE", "response must be an object")
        return data

    def claim_subtitle_inspection(self) -> ClaimedSubtitleInspection | None:
        try:
            response = self._post("/api/internal/subtitle-inspections/claim",
                                  {"workerId": self.worker_id}, allow_empty=True, timeout_seconds=3)
        except AnalyzerApiError as error:
            if error.status == 404:
                # Older web versions do not expose this queue.
                return None
            raise
        if response is None:
            return None
        row = response.get("inspection")
        if not isinstance(row, dict):
            raise AnalyzerApiError(200, "INVALID_RESPONSE", "subtitle inspection claim is malformed")
        inspection_id, lease_token, sha256 = (row.get(key) for key in ("id", "leaseToken", "sha256"))
        start_ms, end_ms, size_bytes = (row.get(key) for key in ("startMs", "endMs", "sizeBytes"))
        if (
            not isinstance(inspection_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", inspection_id)
            or not isinstance(lease_token, str) or not re.fullmatch(r"[a-zA-Z0-9_.=-]{1,200}", lease_token)
            or not isinstance(sha256, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", sha256)
            or type(start_ms) is not int or type(end_ms) is not int or start_ms < 0
            or not 0 < end_ms - start_ms <= 30_000 or end_ms > 24 * 60 * 60 * 1000
            or type(size_bytes) is not int or not 0 < size_bytes <= _SUBTITLE_INSPECTION_SOURCE_LIMIT
        ):
            raise AnalyzerApiError(200, "INVALID_RESPONSE", "subtitle inspection claim is malformed")
        return ClaimedSubtitleInspection(inspection_id, start_ms, end_ms, lease_token, size_bytes, sha256)

    def complete_subtitle_inspection(self, inspection: ClaimedSubtitleInspection,
                                     payload: Mapping[str, Any]) -> None:
        self._post(f"/api/internal/subtitle-inspections/{inspection.id}", payload,
                   request_headers={"X-Inspection-Lease": inspection.lease_token},
                   timeout_seconds=10)

    def download_subtitle_inspection_source(self, inspection: ClaimedSubtitleInspection,
                                            destination: Path) -> Path:
        request = urllib.request.Request(
            f"{self.base_url}/api/internal/subtitle-inspections/{inspection.id}",
            headers={"Accept": "application/octet-stream"}, method="GET",
        )
        request.add_unredirected_header("Authorization", f"Bearer {self._token}")
        request.add_unredirected_header("X-Inspection-Lease", inspection.lease_token)
        return self._download_verified_source(
            request, destination, max_bytes=_SUBTITLE_INSPECTION_SOURCE_LIMIT,
            expected_size=inspection.size_bytes, expected_sha256=inspection.sha256,
        )

    def claim(self, lease_seconds: int = 300) -> ClaimedJob | None:
        payload: dict[str, Any] = {"workerId": self.worker_id, "leaseSeconds": lease_seconds}
        browser_auth = self._browser_auth()
        if browser_auth is not None:
            payload["browserAuth"] = browser_auth
        response = self._post("/api/internal/analysis-jobs/claim", payload, allow_empty=True)
        if response is None:
            return None
        job = response.get("job")
        if not isinstance(job, dict) or not isinstance(job.get("source"), dict):
            raise AnalyzerApiError(200, "INVALID_RESPONSE", "claim response is malformed")
        return ClaimedJob(
            id=str(job["id"]), organization_id=str(job["organization_id"]), project_id=str(job["project_id"]),
            video_id=str(job["video_id"]), source_type=str(job["source_type"]), status=str(job["status"]),
            progress=int(job["progress"]), version=int(job["version"]), source=job["source"],
            analysis_profile=str(job.get("analysis_profile") or "standard"),
            checkpoint_stage=str(job["checkpoint_stage"]) if job.get("checkpoint_stage") else None,
            checkpoint=job["checkpoint"] if isinstance(job.get("checkpoint"), dict) else None,
            resume_count=int(job.get("resume_count") or 0),
            attempt_count=int(job.get("attempt_count") or 0),
            lease_expires_at=job.get("lease_expires_at") if isinstance(job.get("lease_expires_at"), str) else None,
        )

    def check_control(self, job: ClaimedJob) -> Mapping[str, Any]:
        arguments = (
            "GET", f"{self.base_url}/api/internal/analysis-jobs/{job.id}/control",
            {"Authorization": f"Bearer {self._token}", "X-Worker-Id": self.worker_id, "X-Worker-Attempt": str(job.attempt_count), "Accept": "application/json"}, b"",
        )
        try:
            status, raw = (_urllib_transport(*arguments, timeout_seconds=2)
                           if self._transport is _urllib_transport else self._transport(*arguments))
        except OSError as error:
            logger.warning("Analyzer API transport unavailable: operation=control job=%s type=%s", job.id, type(error).__name__)
            raise AnalyzerApiError(503, "CONTROL_CHECK_TIMEOUT", "分析服务执行权检查请求超时或连接中断。") from error
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as error:
            raise AnalyzerApiError(status, "INVALID_RESPONSE", "control response is malformed") from error
        if status != 200:
            detail = data.get("error", {}) if isinstance(data, dict) else {}
            raise AnalyzerApiError(status, str(detail.get("code", "CONTROL_UNAVAILABLE")), "Unable to verify analyzer execution ownership")
        if not isinstance(data, dict) or not isinstance(data.get("version"), int):
            raise AnalyzerApiError(status, "INVALID_RESPONSE", "control response is malformed")
        if "attempt" in data and (type(data["attempt"]) is not int or data["attempt"] != job.attempt_count):
            raise AnalyzerApiError(409, "JOB_EXECUTION_REVOKED", "Analyzer execution attempt no longer matches")
        return data

    def release_cancelled(self, job: ClaimedJob) -> None:
        self._post(f"/api/internal/analysis-jobs/{job.id}/release", {
            "workerId": self.worker_id, "attempt": job.attempt_count,
        })

    def record_model_call(self, job: ClaimedJob, record: Mapping[str, Any]) -> Mapping[str, Any]:
        response = self._post(f"/api/internal/analysis-jobs/{job.id}/model-calls", {
            **record, "workerId": self.worker_id, "attempt": job.attempt_count,
        })
        return response["summary"]

    def heartbeat(self, job: ClaimedJob, status: str, progress: int, stage: str, lease_seconds: int = 300, observation: Mapping[str, Any] | None = None) -> ClaimedJob:
        payload: dict[str, Any] = {
            "workerId": self.worker_id, "version": job.version, "status": status, "progress": progress,
            "stage": stage, "leaseSeconds": lease_seconds,
        }
        if observation is not None:
            from .task_progress import safe_observation
            safe = safe_observation(observation)
            if safe is not None:
                payload["observation"] = safe
        browser_auth = self._browser_auth()
        if browser_auth is not None:
            payload["browserAuth"] = browser_auth
        try:
            response = self._post(f"/api/internal/analysis-jobs/{job.id}/heartbeat", payload)
        except (OSError, AnalyzerApiError) as error:
            if isinstance(error, AnalyzerApiError) and error.status < 500 and error.code != "INVALID_RESPONSE":
                raise
            # A lost heartbeat ACK may have advanced the server version. Read
            # the owned attempt before deciding whether the worker must stop.
            owned = self.check_control(job)
            if owned["version"] == job.version + 1 and owned.get("status") == status and owned.get("progress") == progress:
                expiry = owned.get("leaseExpiresAt")
                return replace(job, status=status, progress=progress, version=owned["version"],
                               lease_expires_at=expiry if isinstance(expiry, str) else job.lease_expires_at)
            raise
        assert response is not None
        updated = response["job"]
        expiry = updated.get("leaseExpiresAt", updated.get("lease_expires_at"))
        return replace(job, status=str(updated["status"]), progress=int(updated["progress"]), version=int(updated["version"]),
                       lease_expires_at=expiry if isinstance(expiry, str) else job.lease_expires_at)

    def model_configuration(self, job: ClaimedJob) -> Mapping[str, str]:
        """Retrieve only this leased job's organization model snapshot."""
        response = self._post(f"/api/internal/analysis-jobs/{job.id}/model-settings", {
            "workerId": self.worker_id, "version": job.version,
        })
        configuration = response.get("configuration") if response else None
        allowed = {"llm_provider", "llm_base_url", "llm_model", "llm_api_key",
                   "vision_provider", "vision_base_url", "vision_model", "vision_api_key"}
        if not isinstance(configuration, dict) or any(
            key not in allowed or not isinstance(value, str) for key, value in configuration.items()
        ):
            raise AnalyzerApiError(200, "INVALID_RESPONSE", "model configuration response is malformed")
        if not all(configuration.get(key) for key in ("llm_provider", "llm_base_url", "llm_model", "llm_api_key")):
            raise AnalyzerApiError(409, "ANALYZER_MODEL_REQUIRED", "请在设置页保存完整的分析文本模型配置。")
        return configuration

    def save_checkpoint(self, job: ClaimedJob, stage: str, checkpoint: Mapping[str, Any]) -> Mapping[str, Any]:
        if stage not in {"transcript_ready", "evidence_ready", "segment_progress"}:
            raise ValueError("unsupported analysis checkpoint stage")
        response = self._post(f"/api/internal/analysis-jobs/{job.id}/checkpoint", {
            "workerId": self.worker_id, "version": job.version, "stage": stage, "checkpoint": checkpoint,
            **({"attempt": job.attempt_count} if job.attempt_count > 0 else {}),
        })
        assert response is not None
        return response

    def complete(self, job: ClaimedJob, result_key: str, result: AnalysisResult) -> Mapping[str, Any]:
        payload: dict[str, Any] = {
            "workerId": self.worker_id, "version": job.version, "resultKey": result_key,
            "analysis": {"schemaVersion": result.schema_version, "report": result.report, "confidence": result.confidence,
                         "modelProvider": result.model_provider, "modelName": result.model_name, "promptVersion": result.prompt_version},
        }
        if result.transcript is not None:
            payload["transcript"] = {"language": result.transcript.language, "fullText": result.transcript.full_text,
                                     "segments": result.transcript.segments, "confidence": result.transcript.confidence}
        if result.source_metadata is not None:
            payload["sourceMetadata"] = {
                "platformWorkId": result.source_metadata.platform_work_id,
                "title": result.source_metadata.title,
                "authorName": result.source_metadata.author_name,
                "publishedAt": result.source_metadata.published_at,
                "durationSec": result.source_metadata.duration_sec,
                "metrics": {
                    "plays": result.source_metadata.plays,
                    "likes": result.source_metadata.likes,
                    "comments": result.source_metadata.comments,
                    "favorites": result.source_metadata.favorites,
                    "shares": result.source_metadata.shares,
                },
            }
        response = self._post(f"/api/internal/analysis-jobs/{job.id}/complete", payload)
        assert response is not None
        return response

    def upload_artifact(
        self,
        job: ClaimedJob,
        *,
        kind: str,
        path: Path,
        content_type: str,
        timestamp_ms: int | None = None,
        ocr_text: str | None = None,
        confidence: int | None = None,
    ) -> Mapping[str, Any]:
        if kind not in {"keyframe", "subtitle", "report", "source_video", "source_audio"}:
            raise ValueError("unsupported analysis artifact kind")
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": content_type,
            "Accept": "application/json",
            "X-Worker-Id": self.worker_id,
            "X-Job-Version": str(job.version),
            "X-Artifact-Kind": kind,
            "X-Artifact-Filename": path.name,
        }
        if job.attempt_count > 0:
            headers["X-Worker-Attempt"] = str(job.attempt_count)
        if timestamp_ms is not None:
            headers["X-Artifact-Timestamp-Ms"] = str(timestamp_ms)
        if confidence is not None:
            headers["X-Artifact-Confidence"] = str(confidence)
        url = f"{self.base_url}/api/internal/analysis-jobs/{job.id}/artifacts"
        if kind in {"source_video", "source_audio"}:
            # urllib/http.client accepts a readable request body when its length
            # is explicit. The descriptor stays open until the response returns.
            from .douyin_collector.python.limits import MAX_MEDIA_BYTES
            try:
                with path.open("rb") as stream:
                    size = os.fstat(stream.fileno()).st_size
                    if not 0 < size <= MAX_MEDIA_BYTES:
                        raise ValueError("Source artifact must be between 1 byte and 1 GiB")
                    headers["Content-Length"] = str(size)
                    arguments = ("POST", url, headers, _SourceUploadBody(stream, size))
                    status, raw = (_urllib_transport(*arguments, timeout_seconds=SOURCE_UPLOAD_TIMEOUT_SECONDS)
                                   if self._transport is _urllib_transport else self._transport(*arguments))
            except OSError as error:
                logger.warning("Analyzer API transport unavailable: operation=source_upload job=%s type=%s", job.id, type(error).__name__)
                raise AnalyzerApiError(504, "SOURCE_PERSISTENCE_FAILED", "原片保存请求超时或连接中断，尚未取得保存回执。请检查主机服务后重试。") from error
        else:
            status, raw = self._transport("POST", url, headers, path.read_bytes())
        data = json.loads(raw.decode("utf-8")) if raw else {}
        if not 200 <= status < 300:
            error = data.get("error", {}) if isinstance(data, dict) else {}
            raise AnalyzerApiError(status, str(error.get("code", "ARTIFACT_UPLOAD_FAILED")), str(error.get("message", "artifact upload failed")))
        if not isinstance(data, dict) or not isinstance(data.get("asset"), dict):
            raise AnalyzerApiError(status, "INVALID_RESPONSE", "artifact response is malformed")
        return data["asset"]

    def fail(self, job: ClaimedJob, result_key: str, error_code: str, error_message: str, stage: str, progress: int) -> Mapping[str, Any]:
        response = self._post(f"/api/internal/analysis-jobs/{job.id}/fail", {
            "workerId": self.worker_id, "version": job.version, "resultKey": result_key, "errorCode": error_code,
            "errorMessage": error_message, "stage": stage, "progress": progress,
        })
        assert response is not None
        return response

    def download_upload_source(self, job: ClaimedJob, destination: Path, max_bytes: int = 2_000_000_000) -> Path:
        if job.source_type != "upload":
            raise ValueError("only uploaded jobs use the private source endpoint")
        return self._download_source(job, destination, max_bytes=max_bytes,
            expected_size=job.source.get("size_bytes"), expected_sha256=job.source.get("sha256"))

    def download_checkpoint_source(self, job: ClaimedJob, destination: Path, asset: Mapping[str, Any]) -> Path:
        """Download only the private source bound to this checkpoint/attempt."""
        return self._download_source(job, destination, max_bytes=2_000_000_000,
            asset_id=str(asset["id"]), expected_size=asset["size_bytes"], expected_sha256=asset["sha256"])

    def _download_source(self, job: ClaimedJob, destination: Path, *, max_bytes: int,
                         asset_id: str | None = None, expected_size: Any = None,
                         expected_sha256: Any = None) -> Path:
        headers = {"Authorization": f"Bearer {self._token}", "X-Worker-Id": self.worker_id,
                   "Accept": "application/octet-stream"}
        if job.attempt_count > 0:
            headers["X-Worker-Attempt"] = str(job.attempt_count)
        query = "?" + urlencode({"assetId": asset_id}) if asset_id else ""
        request = urllib.request.Request(
            f"{self.base_url}/api/internal/analysis-jobs/{job.id}/source{query}",
            headers=headers,
            method="GET",
        )
        return self._download_verified_source(request, destination, max_bytes=max_bytes,
                                              expected_size=expected_size, expected_sha256=expected_sha256)

    @staticmethod
    def _download_verified_source(request: urllib.request.Request, destination: Path, *,
                                  max_bytes: int, expected_size: Any = None,
                                  expected_sha256: Any = None) -> Path:
        destination.parent.mkdir(parents=True, exist_ok=True); partial = destination.with_name(f"{destination.name}.part"); written = 0
        digest = hashlib.sha256()
        try:
            with urllib.request.urlopen(request, timeout=120) as response, partial.open("wb") as output:
                content_length = response.headers.get("Content-Length")
                declared = int(content_length) if content_length else None
                if declared is not None and (declared < 0 or declared > max_bytes):
                    raise AnalyzerApiError(413, "SOURCE_TOO_LARGE", "source exceeds worker limit")
                while chunk := response.read(1024 * 1024):
                    written += len(chunk)
                    if written > max_bytes:
                        raise AnalyzerApiError(413, "SOURCE_TOO_LARGE", "source exceeds worker limit")
                    output.write(chunk)
                    digest.update(chunk)
            if written == 0:
                raise AnalyzerApiError(502, "EMPTY_SOURCE", "source media is empty")
            if declared is not None and written != declared:
                raise AnalyzerApiError(502, "SOURCE_INCOMPLETE", "source byte count does not match Content-Length")
            if type(expected_size) is int and expected_size >= 0 and written != expected_size:
                raise AnalyzerApiError(502, "SOURCE_INTEGRITY_MISMATCH", "source size differs from the durable asset")
            if isinstance(expected_sha256, str) and expected_sha256 and digest.hexdigest() != expected_sha256.lower():
                raise AnalyzerApiError(502, "SOURCE_INTEGRITY_MISMATCH", "source hash differs from the durable asset")
            partial.replace(destination)
        except urllib.error.HTTPError as error:
            partial.unlink(missing_ok=True)
            payload = json.loads(error.read().decode("utf-8")) if error.fp else {}
            detail = payload.get("error", {}) if isinstance(payload, dict) else {}
            raise AnalyzerApiError(error.code, str(detail.get("code", "SOURCE_DOWNLOAD_FAILED")), str(detail.get("message", "source download failed"))) from error
        except Exception:
            partial.unlink(missing_ok=True)
            raise
        return destination

    def download_cookie_snapshot(self, job: ClaimedJob, destination: Path, max_bytes: int = 1024 * 1024) -> bool:
        if job.source_type != "url" or job.source.get("collection_mode") != "cookie":
            raise ValueError("only explicitly selected Cookie URL jobs use the cookie snapshot endpoint")
        request = urllib.request.Request(
            f"{self.base_url}/api/internal/analysis-jobs/{job.id}/cookies",
            headers={"Authorization": f"Bearer {self._token}", "X-Worker-Id": self.worker_id,
                     "X-Worker-Attempt": str(job.attempt_count), "X-Job-Version": str(job.version), "Accept": "text/plain"},
            method="GET",
        )
        destination = destination.expanduser().resolve(); destination.parent.mkdir(parents=True, exist_ok=True)
        partial = destination.with_name(f"{destination.name}.part"); written = 0
        expected_length = None
        try:
            with urllib.request.urlopen(request, timeout=30) as response, partial.open("xb") as output:
                partial.chmod(0o600)
                content_length = response.headers.get("Content-Length")
                if content_length:
                    try:
                        expected_length = int(content_length)
                    except ValueError:
                        raise AnalyzerApiError(502, "COOKIE_SNAPSHOT_INVALID", "Cookie 快照长度声明无效。") from None
                    if expected_length <= 0 or expected_length > max_bytes:
                        raise AnalyzerApiError(413, "COOKIE_SNAPSHOT_TOO_LARGE", "Cookie 快照为空或超过限制。")
                while chunk := response.read(64 * 1024):
                    written += len(chunk)
                    if written > max_bytes:
                        raise AnalyzerApiError(413, "COOKIE_SNAPSHOT_TOO_LARGE", "Cookie 快照超过限制。")
                    output.write(chunk)
        except urllib.error.HTTPError as error:
            partial.unlink(missing_ok=True)
            if error.code == 404:
                destination.unlink(missing_ok=True)
                return False
            raise AnalyzerApiError(error.code, "COOKIE_DOWNLOAD_FAILED", "当前公司的 Cookie 快照暂不可用，请确认任务权限和 Cookie 设置。") from None
        except Exception:
            partial.unlink(missing_ok=True)
            raise
        if written == 0:
            partial.unlink(missing_ok=True)
            raise AnalyzerApiError(502, "EMPTY_COOKIE_SNAPSHOT", "cookie snapshot is empty")
        if expected_length is not None and written != expected_length:
            partial.unlink(missing_ok=True)
            raise AnalyzerApiError(502, "COOKIE_SNAPSHOT_INCOMPLETE", "Cookie 快照传输不完整，请重试。")
        partial.replace(destination)
        destination.chmod(0o600)
        return True


Processor = Callable[[ClaimedJob, Callable[[str, int, str], ClaimedJob]], AnalysisResult]
