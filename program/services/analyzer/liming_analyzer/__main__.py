from __future__ import annotations

import argparse
import logging
import os
import sys
import threading
from contextlib import contextmanager
from dataclasses import replace

from .api_client import AnalyzerApiClient, AnalyzerApiError, ClaimedJob, Processor
from .bootstrap import AnalyzerSettings, build_client, build_pipeline
from .platform_runtime import InstanceAlreadyRunning
from .task_progress import observe
from .visual_mode import job_visual_analysis_mode
from .worker import process_once, run_forever


@contextmanager
def _model_cache_access(stopped):
    if not os.environ.get("LIMING_ANALYZER_HOME"):
        yield
        return
    from .platform_runtime import InstanceLock, installation_root

    # Shared model downloads and cache repair must not race across children.
    # The existing warm-up heartbeat and owner timeout remain active while waiting.
    while not stopped.is_set():
        try:
            lock = InstanceLock(installation_root(), "model-cache", wait_ms=2000)
        except InstanceAlreadyRunning:
            continue
        with lock:
            yield
        return
    raise RuntimeError("Model initialization cancelled before cache acquisition")


def build_lazy_processor(settings: AnalyzerSettings, client: AnalyzerApiClient, monitor=None) -> Processor:
    pipeline = None
    pipeline_settings = None

    def process(job: ClaimedJob, heartbeat):
        nonlocal pipeline, pipeline_settings
        current_job = job
        fetch_configuration = getattr(client, "model_configuration", None)
        transcript_only = job.source.get("transcript_only") is True
        visual_mode = job_visual_analysis_mode(job)
        active_settings = settings
        if not transcript_only and callable(fetch_configuration):
            active_settings = replace(settings, **fetch_configuration(job))
        pipeline_key = (active_settings, transcript_only, visual_mode)
        if pipeline is None or pipeline_settings != pipeline_key:
            warm_status = "analyzing" if job.checkpoint_stage in {"evidence_ready", "segment_progress"} else "downloading"
            warm_message = "正在初始化本地分析模型（首次使用可能需要下载）"
            observe(heartbeat, "loading_models")
            current_job = heartbeat(warm_status, max(2, job.progress), warm_message)
            stop_heartbeat = threading.Event()
            heartbeat_error: list[Exception] = []

            def keep_warmup_alive() -> None:
                nonlocal current_job
                while not stop_heartbeat.wait(5):
                    try:
                        current_job = heartbeat(
                            warm_status,
                            max(2, current_job.progress),
                            warm_message,
                        )
                    except Exception as error:  # noqa: BLE001 - propagate after warmup
                        heartbeat_error.append(error)
                        stop_heartbeat.set()

            thread = threading.Thread(
                target=keep_warmup_alive,
                name="analyzer-model-warmup-heartbeat",
                daemon=True,
            )
            thread.start()
            try:
                options = {"visual_analysis_mode": visual_mode} if visual_mode != "hybrid" else {}
                with _model_cache_access(stop_heartbeat):
                    pipeline = (build_pipeline(active_settings, client, transcript_only=True, **options)
                                if transcript_only else build_pipeline(active_settings, client, **options))
                pipeline_settings = pipeline_key
                if monitor is not None:
                    pipeline.runtime_monitor = monitor
            except Exception as error:
                raise RuntimeError(f"Analyzer model initialization failed: {error}") from error
            finally:
                stop_heartbeat.set()
                thread.join(timeout=6)
            if heartbeat_error:
                raise heartbeat_error[0]
        return pipeline.process(current_job, heartbeat)

    return process


def configure_worker_logging() -> None:
    logging.basicConfig(level=logging.WARNING, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    logging.getLogger("liming_analyzer").setLevel(logging.INFO)


def main(*, server: bool = False) -> int:
    configure_worker_logging()
    logging.getLogger(__name__).info("Analyzer entrypoint: %s", __file__)
    parser = argparse.ArgumentParser(description="Liming Zhiyao video analyzer worker")
    parser.add_argument("--once", action="store_true", help="claim at most one job")
    parser.add_argument("--idle-seconds", type=float, default=5.0)
    args = parser.parse_args()
    try:
        settings = AnalyzerSettings.from_environment()
        from .platform_runtime import InstanceLock, installation_root, watch_supervisor
        from .process_runtime import IsolatedProcessor
        from .subtitle_inspection_worker import process_subtitle_inspection_once
        watch_supervisor()
        with InstanceLock(installation_root()):
            if server and not args.once:
                from .server_pool import serve
                serve(settings, root=installation_root(), idle_seconds=max(0.5, args.idle_seconds))
                return 0
            client = build_client(settings)
            with IsolatedProcessor(settings, client) as processor:
                if args.once:
                    return 0 if process_once(client, processor) else 2
                run_forever(
                    client, processor, idle_seconds=max(0.5, args.idle_seconds),
                    process_inspection=lambda: process_subtitle_inspection_once(
                        client, release_processor=processor.close
                    ),
                )
        return 0
    except InstanceAlreadyRunning:
        print("This installation already has an active analyzer; no second worker was started.")
        return 0
    except AnalyzerApiError as error:
        if error.status in {401, 403}:
            print(
                "Analyzer authentication failed. ANALYZER_SERVICE_TOKEN must match the web "
                "application configuration.",
                file=sys.stderr,
            )
            return 21
        print(f"Analyzer API stopped the worker: {error}", file=sys.stderr)
        return 22
    except RuntimeError as error:
        if str(error).startswith("missing analyzer settings:"):
            print(str(error), file=sys.stderr)
            return 20
        raise


if __name__ == "__main__":
    raise SystemExit(main())
