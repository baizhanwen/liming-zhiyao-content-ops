"""Exercise the actual analyzer client on loopback. No external media or AI calls."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

from liming_analyzer import AnalyzerApiClient, AnalysisResult, TranscriptResult


def check(home: Path, origin: str, mode: str) -> None:
    assert origin.startswith("http://127.0.0.1:")
    token = json.loads((home / "runtime.json").read_text(encoding="utf-8"))["ANALYZER_SERVICE_TOKEN"]
    client = AnalyzerApiClient(origin, token, "media-check")
    sample = home / "sample.mp4"
    job = client.claim()
    if mode == "start":
        assert job is None
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=12",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000",
            "-t", "2", "-c:v", "mpeg4", "-q:v", "3", "-c:a", "aac", "-movflags", "+faststart", str(sample)
        ], check=True)
        return

    assert job and job.source_type == mode
    assert client.model_configuration(job)["llm_model"] == "fixture"
    expected = hashlib.sha256(sample.read_bytes()).hexdigest()
    if mode == "upload":
        source = client.download_upload_source(job, home / "copy.mp4")
        assert hashlib.sha256(source.read_bytes()).hexdigest() == expected
    else:
        # Simulate collection with the same local clip, then use the real streaming upload.
        source = sample
        asset = client.upload_artifact(job, kind="source_video", path=source, content_type="video/mp4")
        assert asset["sha256"] == expected
        assert client.upload_artifact(job, kind="source_video", path=source, content_type="video/mp4")["id"] == asset["id"]

    frame = home / (mode + ".jpg")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(source), "-frames:v", "1", str(frame)], check=True)
    client.upload_artifact(job, kind="keyframe", path=frame, content_type="image/jpeg", timestamp_ms=0)
    subtitle = home / "transcript.vtt"
    subtitle.write_text("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n隔离测试\n", encoding="utf-8")
    client.upload_artifact(job, kind="subtitle", path=subtitle, content_type="text/vtt")
    job = client.heartbeat(job, "analyzing", 90, "offline fixture")
    client.complete(job, "media-" + job.id, AnalysisResult(
        schema_version="analysis.v7", confidence=90, model_provider="fixture", model_name="fixture",
        report={"fixture": True, "analysis_meta": {
            "visual_analysis_mode": job.source.get("visual_analysis_mode"),
            "visual_sampling_level": job.source.get("visual_sampling_level"),
            "quality_audit": {"status": "passed", "acceptance_passed": True, "completion_status": "complete"},
        }},
        transcript=TranscriptResult(language="zh", full_text="隔离测试", segments=[], confidence=90),
    ))


if __name__ == "__main__":
    check(Path(sys.argv[1]), sys.argv[2], sys.argv[3])
