"""Read subtitle evidence from an archived video without changing its transcript."""
from __future__ import annotations

import base64
import math
import tempfile
from pathlib import Path
from typing import TypedDict

from .subtitle_evidence import caption_strip, read_frame_at
from .visual import OcrEngine

MAX_INSPECTION_DURATION_MS = 30_000
MAX_INSPECTION_FRAMES = 5
MAX_INSPECTION_FRAME_BYTES = 96 * 1024
_MAX_OCR_LINES = 6
_MAX_OCR_LINE_LENGTH = 160
_MAX_INSPECTION_TIME_MS = 24 * 60 * 60 * 1000


class SubtitleInspectionFrame(TypedDict):
    timestampMs: int
    lines: list[str]
    imageBase64: str


class SubtitleInspection(TypedDict):
    startMs: int
    endMs: int
    frames: list[SubtitleInspectionFrame]


class SubtitleSourceUnavailable(RuntimeError):
    """The requested source video or decoded frames cannot be read."""


def _bounded_ocr_lines(text: str) -> list[str]:
    lines: dict[str, None] = {}
    for raw_line in text.splitlines():
        # The browser and API enforce this length in UTF-16 code units.
        data = raw_line.encode("utf-16-le", errors="ignore")[:2 * _MAX_OCR_LINE_LENGTH]
        line = data.decode("utf-16-le", errors="ignore").strip()
        if line:
            lines[line] = None
        if len(lines) == _MAX_OCR_LINES:
            break
    return list(lines)


def _inspect_frame_lines(frame, crop_path: Path, ocr: OcrEngine) -> list[str]:
    import cv2

    # Portrait subtitles often sit below centre but above the narrow lane
    # scanned by the automatic transcript correction pipeline.
    for top_fraction in (.50, .0):
        strip, _, _ = caption_strip(frame, top_fraction=top_fraction)
        if not cv2.imwrite(str(crop_path), strip):
            raise RuntimeError("原片画面无法写入临时图像。")
        text, _ = ocr.recognize(crop_path)
        lines = _bounded_ocr_lines(text)
        if lines:
            return lines
    return []


def _preview_jpeg(frame) -> str:
    import cv2

    height, width = frame.shape[:2]
    for size, quality in ((640, 78), (480, 60)):
        scale = min(1, size / max(height, width))
        preview = cv2.resize(
            frame,
            (max(1, round(width * scale)), max(1, round(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
        success, encoded = cv2.imencode(".jpg", preview, [cv2.IMWRITE_JPEG_QUALITY, quality])
        if success and encoded.nbytes <= MAX_INSPECTION_FRAME_BYTES:
            return base64.b64encode(encoded.tobytes()).decode("ascii")
    raise RuntimeError("原片帧无法编码为预览图。")


def inspect_burned_subtitles(
    video_path: Path, start_ms: int, end_ms: int, *, ocr: OcrEngine
) -> SubtitleInspection:
    """Return bounded, time-labelled frames and OCR lines from the subtitle region."""
    if (
        type(start_ms) is not int
        or type(end_ms) is not int
        or start_ms < 0
        or end_ms > _MAX_INSPECTION_TIME_MS
        or not 0 < end_ms - start_ms <= MAX_INSPECTION_DURATION_MS
    ):
        raise ValueError("请选择 30 秒内的有效视频时间段。")

    import cv2

    if not video_path.is_file():
        raise SubtitleSourceUnavailable("原片不存在，无法查看烧录字幕。")
    capture = cv2.VideoCapture(str(video_path))
    frames: list[SubtitleInspectionFrame] = []
    duration = end_ms - start_ms
    count = min(MAX_INSPECTION_FRAMES, max(3, math.ceil(duration / 1500)))
    samples = {start_ms + (2 * index + 1) * duration // (2 * count) for index in range(count)}
    seen_timestamps: set[int] = set()
    try:
        if not capture.isOpened():
            raise SubtitleSourceUnavailable("原片无法打开，不能读取烧录字幕。")
        with tempfile.TemporaryDirectory(prefix="liming-caption-inspect-") as directory:
            crop_path = Path(directory) / "subtitle-strip.png"
            for requested_ms in sorted(samples):
                frame = read_frame_at(capture, requested_ms)
                if frame is None:
                    continue
                decoded_ms = capture.get(cv2.CAP_PROP_POS_MSEC)
                timestamp_ms = round(decoded_ms) if math.isfinite(decoded_ms) else -1
                if not start_ms <= timestamp_ms < end_ms or (timestamp_ms == 0 and requested_ms > 0):
                    timestamp_ms = requested_ms
                if timestamp_ms in seen_timestamps:
                    continue
                seen_timestamps.add(timestamp_ms)
                frames.append({
                    "timestampMs": timestamp_ms,
                    "lines": _inspect_frame_lines(frame, crop_path, ocr),
                    "imageBase64": _preview_jpeg(frame),
                })
    finally:
        capture.release()
    if not frames:
        raise SubtitleSourceUnavailable("所选时段未能读取原片帧。")
    frames.sort(key=lambda frame: frame["timestampMs"])
    return {"startMs": start_ms, "endMs": end_ms, "frames": frames}
