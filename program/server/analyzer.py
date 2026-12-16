"""Start the server's single scheduler and isolated CPU analysis slots."""
import json
import os
import re
import sys
from pathlib import Path


def run() -> int:
    os.umask(0o077)
    home = Path(os.environ.get("LIMING_HOME", ""))
    if not home.is_absolute():
        raise RuntimeError("Set LIMING_HOME to the Web service's absolute data directory")
    home = home.resolve(strict=True)
    config = home / "runtime.json"
    if not config.is_file() or config.is_symlink() or (os.name == "posix" and config.stat().st_mode & 0o077):
        raise RuntimeError("Expected a private runtime.json")
    token = json.loads(config.read_text(encoding="utf-8")).get("ANALYZER_SERVICE_TOKEN")
    if not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        raise RuntimeError("Invalid analyzer configuration")
    port = int(os.environ.get("PORT", "3000"))
    if not 1 <= port <= 65535:
        raise RuntimeError("Invalid Web port")

    # Only the worker credential is needed. Keep it out of service files and process arguments.
    bypass = os.environ.get("no_proxy", os.environ.get("NO_PROXY", ""))
    bypass = ",".join(filter(None, [bypass, "localhost", "127.0.0.1"]))
    os.environ.update(
        ANALYZER_BASE_URL=f"http://127.0.0.1:{port}",
        ANALYZER_SERVICE_TOKEN=token,
        LIMING_ANALYZER_HOME=str(home),
        ANALYZER_MODEL_CACHE=str(home / "model-cache"),
        PLAYWRIGHT_BROWSERS_PATH=str(home / "chromium"),
        ANALYZER_YTDLP_COOKIES_FROM_BROWSER="",
        ANALYZER_YTDLP_COOKIE_FILE="",
        NO_PROXY=bypass,
        no_proxy=bypass,
    )
    for name, value in {
        "ANALYZER_WORKER_ID": "linux-media",
        "ANALYZER_ASR_ENGINE": "faster-whisper",
        "ANALYZER_ASR_DEVICE": "cpu",
        "ANALYZER_ASR_MODEL": "small",
        "ANALYZER_VISION_CONCURRENCY": "1",
        "ANALYZER_CPU_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "OPENBLAS_NUM_THREADS": "1",
        "MKL_NUM_THREADS": "1",
        "OPENCV_FOR_THREADS_NUM": "1",
    }.items():
        os.environ.setdefault(name, value)
    package = str(Path(__file__).resolve().parents[1] / "services" / "analyzer")
    # The subtitle helper is launched with python -m in a release without an
    # editable install. It must import this same version as the parent.
    os.environ["PYTHONPATH"] = package
    sys.path.insert(0, package)
    from liming_analyzer.__main__ import main
    return main(server=True)


if __name__ == "__main__":
    raise SystemExit(run())
