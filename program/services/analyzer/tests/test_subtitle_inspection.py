from __future__ import annotations

import base64

import pytest

from liming_analyzer.subtitle_inspection import (
    MAX_INSPECTION_FRAME_BYTES,
    _bounded_ocr_lines,
    inspect_burned_subtitles,
)


@pytest.mark.parametrize("window", [(-1, 3), (0, 0), (0, 30_001), (True, 2), (0, 1.5)])
def test_inspection_validates_window_before_opening_video(tmp_path, window):
    with pytest.raises(ValueError, match="有效视频时间段"):
        inspect_burned_subtitles(tmp_path / "missing.mp4", *window, ocr=None)


def test_missing_source_is_distinct_from_an_empty_recognition(tmp_path):
    pytest.importorskip("cv2")
    with pytest.raises(RuntimeError, match="原片不存在"):
        inspect_burned_subtitles(tmp_path / "missing.mp4", 100, 500, ocr=None)


def test_ocr_line_limits_follow_utf16_without_splitting_astral_characters():
    text = "\n".join(["台" + "🙂" * 80, "英文", "英文", "", "1", "2", "3", "4", "5"])
    assert _bounded_ocr_lines(text) == ["台" + "🙂" * 79, "英文", "1", "2", "3", "4"]


def test_inspection_returns_actual_preview_frames_and_unjudged_ocr(tmp_path):
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    video = tmp_path / "source.mp4"
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*"mp4v"), 10, (320, 240))
    if not writer.isOpened():
        pytest.skip("local OpenCV cannot encode synthetic MP4")
    try:
        for index in range(40):
            writer.write(np.full((240, 320, 3), index * 5, dtype=np.uint8))
    finally:
        writer.release()
    archived_source = video.with_suffix("")
    video.rename(archived_source)

    crops = []

    class SubtitleOcr:
        def recognize(self, path):
            crops.append(cv2.imread(str(path)))
            if len(crops) in {1, 2, 4}:
                return "", None
            if len(crops) == 5:
                return "全畫面文字", 8
            return "這是 OCR 可能讀錯的文字 123\n這是 OCR 可能讀錯的文字 123\nEnglish", 11

    result = inspect_burned_subtitles(archived_source, 100, 3_600, ocr=SubtitleOcr())
    frames = result["frames"]
    assert (result["startMs"], result["endMs"]) == (100, 3_600)
    assert len(frames) == 3
    times = [frame["timestampMs"] for frame in frames]
    assert 100 <= times[0] < times[1] < times[2] < 3_600
    assert frames[0]["lines"] == []
    assert frames[1]["lines"] == ["這是 OCR 可能讀錯的文字 123", "English"]
    assert frames[2]["lines"] == ["全畫面文字"]
    assert [crop.shape[:2] for crop in crops] == [(120, 320), (240, 320), (120, 320),
                                                (120, 320), (240, 320)]
    for frame in frames:
        data = base64.b64decode(frame["imageBase64"], validate=True)
        assert data.startswith(b"\xff\xd8")
        assert len(data) <= MAX_INSPECTION_FRAME_BYTES
        preview = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
        assert preview.shape[:2] == (240, 320)
