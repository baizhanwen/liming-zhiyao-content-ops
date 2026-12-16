"""One dispatch loop. SQLite decides how many live leases the host can afford."""
from __future__ import annotations

import logging
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass, replace
from pathlib import Path

from .api_client import AnalyzerApiClient, AnalyzerApiError
from .bootstrap import AnalyzerSettings, build_client
from .platform_runtime import InstanceAlreadyRunning, InstanceLock
from .process_runtime import IsolatedProcessor
from .subtitle_inspection_worker import process_subtitle_inspection_once
from .worker import _is_transient_api_error, process_claimed

logger = logging.getLogger(__name__)
MAX_SLOTS = 8  # Protocol ceiling, not a target. Additional children start only on a successful claim.


@dataclass
class Slot:
    client: AnalyzerApiClient
    processor: IsolatedProcessor
    future: Future | None = None
    idle_since: float | None = None


def _slot(settings, root, index):
    # Keep the original owner and lock for the first slot. A child's workspace
    # scavenger may only visit its own slot, never another running processor.
    if index:
        settings = replace(settings, worker_id=f"{settings.worker_id[:118]}:slot-{index + 1}")
        root = root / ".local" / "analysis-slots" / str(index + 1)
    client = build_client(settings)
    return Slot(client, IsolatedProcessor(settings, client, root=root))


def _recoverable(error):
    if isinstance(error, AnalyzerApiError):
        return _is_transient_api_error(error) or error.code in {
            "JOB_SOURCE_UNAVAILABLE", "JOB_TRANSCRIPT_UNAVAILABLE", "JOB_TRANSCRIPT_INVALID",
        }
    return isinstance(error, OSError)


def dispatch(slots: list[Slot], *, idle_seconds=5.0, stop=lambda: False,
             inspect=process_subtitle_inspection_once, process=process_claimed):
    primary = slots[0]
    with ThreadPoolExecutor(max_workers=len(slots), thread_name_prefix="analysis-slot") as pool:
        while not stop():
            for slot in slots:
                if slot.future is not None and slot.future.done():
                    completed, slot.future = slot.future, None
                    try:
                        completed.result()
                    except (AnalyzerApiError, OSError) as error:
                        if not _recoverable(error):
                            raise
                        logger.warning("Analysis receipt interrupted (%s); retained lease fencing.", type(error).__name__)
                    slot.idle_since = time.monotonic()
                    if slot is not primary:
                        slot.processor.close()  # return burst memory to the OS
            busy = [s.future for s in slots if s.future is not None]
            if primary.idle_since is not None and (busy or time.monotonic() - primary.idle_since >= 45):
                primary.processor.close()
                primary.idle_since = None
            if not busy:
                try:
                    inspect(primary.client, release_processor=primary.processor.close)
                except (AnalyzerApiError, OSError) as error:
                    logger.warning("Subtitle inspection unavailable (%s).", type(error).__name__)
            free = next((s for s in slots if s.future is None), None)
            if free is not None:
                try:
                    job = free.client.claim()
                except (AnalyzerApiError, OSError) as error:
                    if not _recoverable(error):
                        raise
                    logger.warning("Claim unavailable (%s); retrying.", type(error).__name__)
                    job = None
                if job is not None:
                    free.idle_since = None
                    free.future = pool.submit(process, free.client, free.processor, job)
                    continue
            if busy:
                wait(busy, timeout=idle_seconds, return_when=FIRST_COMPLETED)
            else:
                time.sleep(idle_seconds)


def serve(settings: AnalyzerSettings, *, root: Path, idle_seconds: float):
    slots = [_slot(settings, root, i) for i in range(MAX_SLOTS)]
    try:
        for slot in slots:
            processor = slot.processor
            parent = processor.root / ".local" / "analyzer-work"
            if parent.is_dir():
                try:
                    with InstanceLock(processor.root, "processing"):
                        processor.clean_orphans(tuple(parent.glob("processor-*")))
                except InstanceAlreadyRunning:
                    continue
        dispatch(slots, idle_seconds=idle_seconds)
    finally:
        for slot in slots:
            slot.processor.close()
