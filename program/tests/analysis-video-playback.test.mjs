import assert from "node:assert/strict";
import test from "node:test";
import { runtimeFixture } from "./helpers/runtime-fixture.mjs";

class Video extends EventTarget {
  sources = [];
  currentTime = 0;
  duration = 600;
  readyState = 0;
  paused = true;
  ended = false;
  error = null;
  rejectPlay = null;
  plays = 0;
  set src(value) {
    this.sources.push(value);
    this.currentTime = 0;
    this.readyState = 0;
    this.error = null;
    this.paused = true;
  }
  async play() {
    this.plays++;
    if (this.rejectPlay) throw this.rejectPlay;
    this.paused = false;
    this.dispatchEvent(new Event("play"));
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  loaded() {
    this.readyState = 1;
    this.dispatchEvent(new Event("loadedmetadata"));
  }
  fail() {
    this.error = { code: 2 };
    this.dispatchEvent(new Event("error"));
  }
}

function fixture(t, resolveOrigin, archiveUrl = "/archive.mp4") {
  const { createAnalysisVideoPlayback } = runtimeFixture(t).load("lib/analysis-video-playback.ts");
  const states = [], video = new Video();
  const control = createAnalysisVideoPlayback(video, { archiveUrl, resolveOrigin, onState: state => states.push(state) });
  t.after(control.dispose);
  return { video, control, states };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("resolves only after play, preserves a requested evidence seek and falls back once after an origin error", async t => {
  let queries = 0;
  const { control, states, video } = fixture(t, async () => { queries++; return "https://media.example/one"; });
  assert.equal(queries, 0);
  control.start(12);
  await flush();
  assert.equal(queries, 1);
  video.loaded();
  assert.equal(video.currentTime, 12);
  video.currentTime = 52;
  video.dispatchEvent(new Event("timeupdate"));
  video.fail();
  video.loaded();
  assert.equal(video.currentTime, 52);
  assert.equal(video.paused, false);
  video.fail();
  assert.deepEqual(video.sources, ["https://media.example/one", "/archive.mp4"]);
  assert.equal(states.at(-1), "failed");
});

test("a network stall switches source despite repeated stalled events and respects a later user pause", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { control, video } = fixture(t, async () => "https://media.example/one");
  control.start();
  await flush();
  video.loaded();
  video.dispatchEvent(new Event("playing"));
  video.currentTime = 40;
  video.dispatchEvent(new Event("waiting"));
  t.mock.timers.tick(3500);
  video.dispatchEvent(new Event("stalled"));
  t.mock.timers.tick(1500);
  assert.deepEqual(video.sources, ["https://media.example/one", "/archive.mp4"]);
  video.pause();
  video.loaded();
  assert.equal(video.currentTime, 40);
  assert.equal(video.paused, true);
});

test("a paused origin error never starts the archive and a pending lookup cannot override cancellation", async t => {
  let complete;
  const { control, video, states } = fixture(t, () => new Promise(resolve => { complete = resolve; }));
  control.start();
  control.pause();
  complete("https://media.example/late");
  await flush();
  assert.deepEqual(video.sources, []);
  assert.equal(states.at(-1), "idle");
  control.start();
  complete("https://media.example/one");
  await flush();
  video.loaded();
  video.currentTime = 93;
  video.pause();
  video.fail();
  video.loaded();
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 93);
  assert.equal(video.plays, 1);
});

test("a timed-out lookup starts archived playback and ignores a late successful result", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let complete, signal;
  const { control, video } = fixture(t, input => new Promise(resolve => { complete = resolve; signal = input; }));
  control.start();
  t.mock.timers.tick(2500);
  assert.equal(signal.aborted, true);
  assert.deepEqual(video.sources, ["/archive.mp4"]);
  complete("https://media.example/late");
  await flush();
  assert.deepEqual(video.sources, ["/archive.mp4"]);
});

test("Safari autoplay rejection leaves the chosen source available for a user gesture", async t => {
  const { control, video, states } = fixture(t, async () => "https://media.example/one");
  video.rejectPlay = new DOMException("Gesture required", "NotAllowedError");
  control.start();
  await flush();
  assert.equal(states.at(-1), "gesture");
  video.rejectPlay = null;
  control.start();
  assert.equal(video.paused, false);
  assert.deepEqual(video.sources, ["https://media.example/one"]);
});

test("unavailable lookup or archive-only playback streams the archive on first activation", async t => {
  for (const resolver of [async () => null, undefined]) {
    const { control, video } = fixture(t, resolver);
    assert.deepEqual(video.sources, []);
    control.start();
    await flush();
    assert.deepEqual(video.sources, ["/archive.mp4"]);
    assert.equal(video.paused, false);
  }
});

test("unmount aborts active resolution and removes media handlers", async t => {
  let complete, signal;
  const { control, video } = fixture(t, input => new Promise(resolve => { complete = resolve; signal = input; }));
  control.start();
  control.dispose();
  assert.equal(signal.aborted, true);
  complete("https://media.example/late");
  await flush();
  video.fail();
  assert.deepEqual(video.sources, []);
});
