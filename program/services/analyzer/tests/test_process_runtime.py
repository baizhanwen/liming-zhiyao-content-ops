import os
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from liming_analyzer.api_client import AnalysisResult, AnalyzerApiError, ClaimedJob
from liming_analyzer.process_runtime import (
    IsolatedProcessor,
    ProcessingFailure,
    ProcessingLimits,
    _processing_source_stamp,
)
from liming_analyzer.processing_health import request_processor_retirement


def fake_factory(_settings, _client, monitor):
    completed = 0
    def processor(job, heartbeat):
        nonlocal completed
        heartbeat("transcribing", 40, "synthetic evidence")
        if job.id == "crash":
            os._exit(17)
        if job.id in {"hang", "cancel"}:
            while True:
                time.sleep(1)
        if job.id == "long":
            monitor("duration", 610)
            time.sleep(0.3)
        if job.id == "cleanup-warning":
            request_processor_retirement("capture_cleanup_unconfirmed")
        completed += 1
        return AnalysisResult("analysis.v7", {"pid": os.getpid(), "completed": completed})
    return processor


def phase_factory(_settings, _client, monitor):
    completed = 0
    def processor(job, heartbeat):
        nonlocal completed
        if job.id == "split-phases":
            for phase in ("speech", "subtitle", "visual"):
                monitor("phase", phase)
                heartbeat("transcribing", 40, "synthetic " + phase)
                time.sleep(.10)
        elif job.id == "revisit-speech":
            for phase, delay in (("speech", .10), ("visual", .02), ("speech", .10)):
                monitor("phase", phase)
                heartbeat("transcribing", 40, "synthetic " + phase)
                time.sleep(delay)
        elif job.id in {"visual-timeout", "artifact-transcribing", "artifact-processing"}:
            phase = "visual" if job.id == "visual-timeout" else "artifacts"
            monitor("phase", phase)
            heartbeat("processing" if job.id == "artifact-processing" else "transcribing", 40, "synthetic save boundary")
            while True:
                time.sleep(.02)
        completed += 1
        return AnalysisResult("analysis.v7", {"pid": os.getpid(), "completed": completed})
    return processor


def parallel_phase_factory(_settings, _client, monitor):
    def processor(job, heartbeat):
        monitor("phase", "speech")
        heartbeat("transcribing", 40, "synthetic parallel evidence")
        if job.id == "parallel-hang":
            monitor("branch_start", "visual")
            index = 0
            while True:
                # Neither an owner-phase change nor a duplicate start may
                # reset the original visual branch's clock.
                monitor("branch_start", "visual")
                monitor("phase", "speech" if index % 2 else "artifacts")
                heartbeat("transcribing", 40, "synthetic parallel save")
                time.sleep(.03)
                index += 1
        if job.id == "parallel-revisit":
            for _ in range(2):
                monitor("branch_start", "visual")
                time.sleep(.10)
                monitor("branch_end", "visual")
                time.sleep(.02)
        elif job.id in {"parallel-unfinished", "parallel-unfinished-retire"}:
            monitor("branch_start", "visual")
            if job.id == "parallel-unfinished-retire":
                request_processor_retirement("capture_cleanup_unconfirmed")
        else:
            monitor("branch_start", "visual")
            time.sleep(.03)
            monitor("branch_end", "visual")
            # Speech legitimately outlives the completed visual branch.
            time.sleep(.20)
        return AnalysisResult("analysis.v7", {"pid": os.getpid()})
    return processor


class ControlClient:
    def __init__(self):
        self.cancel_at = None

    def check_control(self, job):
        if job.id == "cancel" and self.cancel_at and time.monotonic() >= self.cancel_at:
            raise AnalyzerApiError(409, "JOB_EXECUTION_REVOKED", "cancelled")
        return {"version": job.version}


@unittest.skipUnless(os.name == "nt", "Windows process isolation")
class ProcessRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.client = ControlClient()
        self.limits = ProcessingLimits(initialization=5, evidence=0.2, poll=0.02)
        self.processor = IsolatedProcessor(None, self.client, root=Path(self.temporary.name), limits=self.limits, factory=fake_factory)
        self.addCleanup(self.processor.close)
        self.job = ClaimedJob("ok", "org", "project", "video", "url", "queued", 1, 1, {})

    def run_job(self, name):
        job = replace(self.job, id=name)
        return self.processor(job, lambda status, progress, _stage: replace(job, status=status, progress=progress))

    def test_healthy_process_and_loaded_models_are_reused(self):
        first = self.run_job("ok")
        second = self.run_job("ok-2")
        self.assertEqual(first.report["pid"], second.report["pid"])
        self.assertEqual(second.report["completed"], 2)

    def test_cleanup_warning_keeps_current_result_and_retires_child_before_next_job(self):
        first = self.run_job("ok")
        warning = self.run_job("cleanup-warning")
        self.assertEqual(warning.report["pid"], first.report["pid"])
        self.assertEqual(warning.report["completed"], 2)
        self.assertIsNone(self.processor.process)
        self.assertTrue(self.processor.resources_released)
        recovered = self.run_job("next")
        self.assertNotEqual(recovered.report["pid"], warning.report["pid"])
        self.assertEqual(recovered.report["completed"], 1)
        healthy_again = self.run_job("ok")
        self.assertEqual(healthy_again.report["pid"], recovered.report["pid"])
        self.assertEqual(healthy_again.report["completed"], 2)

    def test_changed_source_restarts_only_at_next_task_boundary_and_cleans_old_workspace(self):
        with patch("liming_analyzer.process_runtime._processing_source_stamp", return_value="old") as stamp:
            first = self.run_job("ok")
            old_workspace = self.processor.workspace
            second_job = replace(self.job, id="updated-during-task")

            def heartbeat(status, progress, _stage):
                stamp.return_value = "new"
                self.assertTrue(old_workspace.is_dir())
                return replace(second_job, status=status, progress=progress)

            second = self.processor(second_job, heartbeat)
            self.assertEqual(second.report["pid"], first.report["pid"])
            self.assertEqual(second.report["completed"], 2)
            third = self.run_job("after-update")
            self.assertNotEqual(third.report["pid"], first.report["pid"])
            self.assertEqual(third.report["completed"], 1)
            self.assertFalse(old_workspace.exists())
            new_workspace = self.processor.workspace
            fourth = self.run_job("same-version")
            self.assertEqual(fourth.report["pid"], third.report["pid"])
            self.assertEqual(self.processor.workspace, new_workspace)
            self.assertEqual(stamp.call_count, 4)

    def test_shared_contract_change_restarts_idle_child_then_reuses_new_version(self):
        root = Path(self.temporary.name)
        source = root / "process_runtime.py"
        source.write_text("source", encoding="utf-8")
        resources = root / "resources"
        resources.mkdir()
        contract = resources / "content-report-contract.v1.json"
        contract.write_text('{"limit":1}', encoding="utf-8")
        with patch("liming_analyzer.process_runtime.__file__", str(source)):
            first = self.run_job("old-contract")
            old_workspace = self.processor.workspace
            contract.write_text('{"limit":2}', encoding="utf-8")
            second = self.run_job("new-contract")
            self.assertNotEqual(first.report["pid"], second.report["pid"])
            self.assertFalse(old_workspace.exists())
            third = self.run_job("same-contract")
            self.assertEqual(second.report["pid"], third.report["pid"])
            self.assertEqual(third.report["completed"], 2)

    def test_uninterruptible_stage_times_out_then_next_job_runs(self):
        self.run_job("ok")
        started = time.monotonic()
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("hang")
        self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.run_job("next").report["completed"], 1)

    def test_cancel_releases_processing_resources_then_next_job_runs(self):
        self.run_job("ok")
        self.processor.limits = replace(self.limits, evidence=10)
        self.client.cancel_at = time.monotonic() + 0.15
        started = time.monotonic()
        with self.assertRaises(AnalyzerApiError) as caught:
            self.run_job("cancel")
        self.assertEqual(caught.exception.code, "JOB_EXECUTION_REVOKED")
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.run_job("next").report["completed"], 1)

    def test_native_process_crash_does_not_poison_next_job(self):
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("crash")
        self.assertEqual(caught.exception.code, "ANALYZER_PROCESS_CRASHED")
        self.assertEqual(self.run_job("next").report["completed"], 1)

    def test_broken_pipe_on_task_send_releases_resources_and_recovers(self):
        self.run_job("ok")
        with patch.object(self.processor.connection, "send", side_effect=OSError(109, "pipe ended")):
            with self.assertRaises(ProcessingFailure) as caught:
                self.run_job("next")
        self.assertEqual(caught.exception.code, "ANALYZER_PROCESS_CRASHED")
        self.assertTrue(self.processor.resources_released)
        self.assertEqual(self.run_job("recovered").report["completed"], 1)

    def test_broken_pipe_during_poll_releases_resources_and_recovers(self):
        self.run_job("ok")
        with patch.object(self.processor.connection, "poll", side_effect=OSError(109, "pipe ended")):
            with self.assertRaises(ProcessingFailure) as caught:
                self.run_job("next")
        self.assertEqual(caught.exception.code, "ANALYZER_PROCESS_CRASHED")
        self.assertTrue(self.processor.resources_released)
        self.assertEqual(self.run_job("recovered").report["completed"], 1)

    def test_broken_pipe_on_heartbeat_ack_is_classified_as_process_crash(self):
        self.run_job("ok")
        send = self.processor.connection.send
        def injected_send(value):
            if isinstance(value, tuple) and value[0] == "ok":
                raise OSError(109, "pipe ended")
            return send(value)
        with patch.object(self.processor.connection, "send", side_effect=injected_send):
            with self.assertRaises(ProcessingFailure) as caught:
                self.run_job("next")
        self.assertEqual(caught.exception.code, "ANALYZER_PROCESS_CRASHED")
        self.assertTrue(self.processor.resources_released)
        self.assertEqual(self.run_job("recovered").report["completed"], 1)

    def test_long_media_gets_finite_additional_budget(self):
        self.assertEqual(self.run_job("long").report["completed"], 1)
        self.assertLess(self.limits.stage_seconds("evidence", 86400, "max"), 20000)

    def test_task_deadline_remains_bounded_across_stages(self):
        self.run_job("ok")
        self.processor.limits = replace(self.limits, task=0.1, evidence=10)
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("hang")
        self.assertEqual(caught.exception.code, "ANALYZER_TASK_TIMEOUT")

    def test_restart_cleans_only_marked_orphan_workspaces(self):
        work = Path(self.temporary.name) / ".local" / "analyzer-work"
        orphan = work / "processor-old"
        unmarked = work / "processor-user-files"
        orphan.mkdir(parents=True)
        unmarked.mkdir()
        (orphan / ".analyzer-owned").write_text("v1", encoding="ascii")
        (orphan / "media.bin").write_bytes(b"temporary media")
        (unmarked / "keep.txt").write_text("keep", encoding="ascii")
        self.run_job("ok")
        deadline = time.monotonic() + 3
        while orphan.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertFalse(orphan.exists())
        self.assertTrue((unmarked / "keep.txt").is_file())
        self.assertTrue(self.processor.workspace.is_dir())


class ProcessingSourceStampTests(unittest.TestCase):
    def test_actual_source_contents_and_membership_change_the_stamp(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            module = root / "process_runtime.py"
            module.write_text("old", encoding="utf-8")
            with patch("liming_analyzer.process_runtime.__file__", str(module)):
                first = _processing_source_stamp()
                before = module.stat()
                module.write_text("new", encoding="utf-8")
                os.utime(module, ns=(before.st_atime_ns, before.st_mtime_ns))
                changed = _processing_source_stamp()
                self.assertNotEqual(changed, first)
                (root / "helper.py").write_text("helper", encoding="utf-8")
                added = _processing_source_stamp()
                self.assertNotEqual(added, changed)
                (root / "helper.py").unlink()
                self.assertEqual(_processing_source_stamp(), changed)
                (root / "model.bin").write_bytes(b"unrelated cached model")
                self.assertEqual(_processing_source_stamp(), changed)
                resources = root / "resources"
                resources.mkdir()
                contract = resources / "content-report-contract.v1.json"
                contract.write_text('{"limit":1}', encoding="utf-8")
                with_resource = _processing_source_stamp()
                self.assertNotEqual(with_resource, changed)
                previous = contract.stat()
                contract.write_text('{"limit":2}', encoding="utf-8")
                os.utime(contract, ns=(previous.st_atime_ns, previous.st_mtime_ns))
                self.assertNotEqual(_processing_source_stamp(), with_resource)
                contract.unlink()
                self.assertEqual(_processing_source_stamp(), changed)


@unittest.skipUnless(os.name in {"nt", "posix"}, "native process isolation")
class PrecisePhaseRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.limits = ProcessingLimits(initialization=5, evidence=.16, speech=.16,
            subtitle=.16, visual=.16, artifacts=.16, task=3, poll=.01)
        self.processor = IsolatedProcessor(None, ControlClient(), root=Path(self.temporary.name),
            limits=self.limits, factory=phase_factory)
        self.addCleanup(self.processor.close)

    def run_job(self, name):
        job = ClaimedJob(name, "org", "project", "video", "url", "queued", 1, 1, {})
        return self.processor(job, lambda status, progress, _stage: replace(job, status=status, progress=progress))

    def test_each_precise_evidence_phase_gets_its_own_budget(self):
        result = self.run_job("split-phases")
        self.assertEqual(result.report["completed"], 1)

    def test_transcribing_heartbeat_does_not_erase_visual_budget_and_next_job_recovers(self):
        self.processor.limits = replace(self.limits, evidence=2)
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("visual-timeout")
        self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
        self.assertIn("visual", str(caught.exception))
        self.assertTrue(self.processor.resources_released)
        self.assertEqual(self.run_job("next").report["completed"], 1)

    def test_raw_checkpoint_artifact_budget_survives_legacy_public_status(self):
        self.processor.limits = replace(self.limits, evidence=2, media=2)
        for name in ("artifact-transcribing", "artifact-processing"):
            with self.subTest(name=name), self.assertRaises(ProcessingFailure) as caught:
                self.run_job(name)
            self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
            self.assertIn("artifacts", str(caught.exception))

    def test_revisiting_a_phase_cannot_reset_its_total_time_budget(self):
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("revisit-speech")
        self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
        self.assertIn("speech", str(caught.exception))


@unittest.skipUnless(os.name in {"nt", "posix"}, "native process isolation")
class ParallelBranchRuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.limits = ProcessingLimits(initialization=5, evidence=2, speech=2,
            visual=.16, artifacts=2, task=3, poll=.01)
        self.processor = IsolatedProcessor(None, ControlClient(), root=Path(self.temporary.name),
            limits=self.limits, factory=parallel_phase_factory)
        self.addCleanup(self.processor.close)

    def run_job(self, name):
        job = ClaimedJob(name, "org", "project", "video", "url", "queued", 1, 1, {})
        return self.processor(job, lambda status, progress, _stage: replace(job, status=status, progress=progress))

    def test_visual_branch_budget_survives_owner_phases_and_duplicate_starts(self):
        first = self.run_job("healthy")
        began = time.monotonic()
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("parallel-hang")
        self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
        self.assertIn("visual", str(caught.exception))
        self.assertLess(time.monotonic() - began, 1.2)
        self.assertTrue(self.processor.resources_released)
        recovered = self.run_job("healthy-after-timeout")
        self.assertNotEqual(recovered.report["pid"], first.report["pid"])

    def test_completed_branch_does_not_time_out_during_later_speech_or_next_job(self):
        first = self.run_job("healthy")
        second = self.run_job("healthy-again")
        self.assertEqual(first.report["pid"], second.report["pid"])

    def test_restarting_branch_preserves_cumulative_time_budget(self):
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("parallel-revisit")
        self.assertEqual(caught.exception.code, "ANALYZER_STAGE_TIMEOUT")
        self.assertIn("visual", str(caught.exception))

    def test_task_deadline_still_applies_during_parallel_work(self):
        self.run_job("healthy")
        self.processor.limits = replace(self.limits, task=.10, visual=2)
        with self.assertRaises(ProcessingFailure) as caught:
            self.run_job("parallel-hang")
        self.assertEqual(caught.exception.code, "ANALYZER_TASK_TIMEOUT")

    def test_result_cannot_reuse_child_with_unfinished_branch(self):
        for name in ("parallel-unfinished", "parallel-unfinished-retire"):
            with self.subTest(name=name), self.assertRaises(ProcessingFailure) as caught:
                self.run_job(name)
            self.assertEqual(caught.exception.code, "ANALYZER_PROCESS_CRASHED")
            self.assertIsNone(self.processor.process)
            self.assertTrue(self.processor.resources_released)
        first = self.run_job("healthy-after-unfinished")
        second = self.run_job("healthy-after-recovery")
        self.assertEqual(first.report["pid"], second.report["pid"])


if __name__ == "__main__":
    unittest.main()
