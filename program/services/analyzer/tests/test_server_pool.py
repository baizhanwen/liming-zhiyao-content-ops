"""Exercise simultaneous leases with real, isolated processing children and no models."""
import threading
import time
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_process_runtime import ControlClient, fake_factory

from liming_analyzer.api_client import AnalyzerApiError, ClaimedJob
from liming_analyzer.process_runtime import IsolatedProcessor, ProcessingLimits
from liming_analyzer.server_pool import Slot, _slot, dispatch


def test_two_children_overlap_with_independent_workers_locks_and_workspaces(tmp_path):
    from liming_analyzer.bootstrap import AnalyzerSettings

    settings = AnalyzerSettings("http://127.0.0.1:3000", "fixture", "fixture-worker", "", "", "", "")
    slots = [_slot(settings, tmp_path, i) for i in range(2)]
    assert len({s.client.worker_id for s in slots}) == 2
    assert len({s.processor.root for s in slots}) == 2
    barrier = threading.Barrier(2, timeout=15)
    results = {}
    stop = threading.Event()
    started = time.monotonic()
    for i, slot in enumerate(slots):
        job = ClaimedJob(str(i), "org", "project", f"video{i}", "url", "queued", 1, 1, {})
        slot.client.claim = Mock(side_effect=lambda jobs=[job]: jobs.pop() if jobs else None)
        slot.processor.settings = None
        slot.processor.factory = fake_factory
        slot.processor.client = ControlClient()

    def process(client, processor, job):
        def heartbeat(status, progress, stage):
            barrier.wait()
            assert all((s.processor.workspace / ".analyzer-owned").is_file() for s in slots)
            barrier.wait()
            return replace(job, status=status, progress=progress)

        result = processor(job, heartbeat)
        results[client.worker_id] = result.report["pid"]
        if len(results) == 2:
            stop.set()

    try:
        dispatch(slots, idle_seconds=.02, stop=lambda: stop.is_set() or time.monotonic() - started > 25,
                 inspect=lambda *_a, **_k: None, process=process)
        assert len(set(results.values())) == 2
    finally:
        for slot in slots:
            slot.processor.close()
    assert not list(tmp_path.rglob(".analyzer-owned"))


def test_idle_burst_slot_reclaims_memory_before_reuse_and_never_uses_primary_workspace():
    first_done, extra_done = threading.Event(), threading.Event()
    extra_processor = Mock()
    first = Slot(SimpleNamespace(claim=Mock(side_effect=iter(["a", None, None]))), Mock())
    second = Slot(SimpleNamespace(claim=Mock(side_effect=iter(["b", "c"]))), extra_processor)

    def process(client, processor, job):
        if job == "a":
            assert extra_done.wait(5)
            first_done.set()
        elif job == "c":
            assert extra_processor.close.call_count >= 1
            extra_done.set()
            assert first_done.wait(5)

    dispatch([first, second], idle_seconds=.01, stop=extra_done.is_set,
             inspect=lambda *_a, **_k: None, process=process)
    assert first_done.is_set()


def test_no_capacity_means_no_processor_or_background_work():
    poll = Mock(return_value=None)
    slots = [Slot(SimpleNamespace(claim=poll), Mock()) for _ in range(4)]
    callback = Mock()
    dispatch(slots, idle_seconds=.001, stop=lambda: poll.call_count >= 2, process=callback,
             inspect=lambda *_a, **_k: None)
    assert poll.call_count == 2
    callback.assert_not_called()


@pytest.mark.parametrize("job_id", ["fast", "cleanup-warning"])
def test_completion_rechecks_ownership_even_before_next_periodic_poll(tmp_path, job_id):
    client = ControlClient()
    revoked = AnalyzerApiError(409, "JOB_EXECUTION_REVOKED", "already reassigned")
    client.check_control = Mock(side_effect=[{"version": 1}, revoked])
    job = ClaimedJob(job_id, "org", "project", "video", "url", "queued", 1, 1, {}, attempt_count=1)
    with IsolatedProcessor(None, client, root=tmp_path, factory=fake_factory,
                           limits=ProcessingLimits(poll=60)) as processor:
        with pytest.raises(AnalyzerApiError) as caught:
            processor(job, lambda *_args: job)
        assert caught.value is revoked
        assert client.check_control.call_count == 2
        assert processor.resources_released and processor.process is None


def test_orphan_cleanup_rejects_arbitrary_directories_and_malformed_markers(tmp_path):
    processor = IsolatedProcessor(None, ControlClient(), root=tmp_path, factory=fake_factory)
    parent = tmp_path / ".local" / "analyzer-work"
    stale, unrelated, untrusted = (parent / name for name in ["processor-stale", "personal", "processor-unknown"])
    for folder in [stale, unrelated, untrusted]:
        folder.mkdir(parents=True)
        (folder / ".analyzer-owned").write_bytes(b"v1" if folder != untrusted else b"\x00\xff")
    processor.clean_orphans([stale, unrelated, untrusted])
    assert not stale.exists() and unrelated.is_dir() and untrusted.is_dir()
