import assert from "node:assert/strict";
import test from "node:test";
import { VIDEO_LIST_REFRESH_MS, videoListParams, watchVisibleRefresh } from "../lib/video-list-refresh.ts";
import { initialTaskRefresh, taskProgressView } from "../lib/task-progress-view.ts";

test("only a regular tick may request a delta and the full page is reconciled each minute", () => {
  const state = { activeIds: ["a", "b"], lastFullAt: 1000, page: 3 };
  const query = (mode, now = 5000) => videoListParams("company", "project", state, mode, now);
  assert.deepEqual(query({ poll: true }).getAll("activeId"), state.activeIds);
  assert.equal(query({ poll: true }).get("page"), "3");
  assert.equal(query({ page: 4 }).get("page"), "4");
  assert.equal(query({ page: 4 }).has("activeId"), false);
  assert.equal(query().has("activeId"), false);
  assert.equal(query({ poll: true }, 61000).has("activeId"), false);
  assert.equal(3600000 / VIDEO_LIST_REFRESH_MS, 60);
});

test("visibility stops polling, resumes with a full page and removes listeners on scope changes", () => {
  const page = new EventTarget();
  const calls = [];
  let tick;
  const dispose = watchVisibleRefresh(page, run => {
    assert.equal(tick, undefined);
    tick = run;
    return () => { tick = undefined; };
  }, request => calls.push(request));
  const queuedCallback = tick;
  tick();
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(tick, undefined);
  queuedCallback();
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  tick();
  dispose();
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(tick, undefined);
  assert.deepEqual(calls, [{ poll: true }, undefined, { poll: true }]);
});

test("completed records do not display a stale warning while idle", () => {
  for (const status of ["completed", "partial", "failed", "cancelled"]) {
    assert.equal(taskProgressView({ id: "job", status }, initialTaskRefresh, 0, 59000).stale, false);
  }
});
