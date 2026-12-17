import assert from "node:assert/strict";
import test from "node:test";
import { createCapacity } from "../server/analysis-capacity.mjs";
import { projectStatus } from "../server/ops/monitor.mjs";

function host(max = 4, cores = 4, memory = 8192) {
  let now = 0, ticks = 100, idle = 80, free = memory;
  const governor = createCapacity({ max, now: () => now, sample: () => ({
    cores, total: memory * 1048576, free: free * 1048576, ticks, idle,
  }) });
  governor.update(0);
  return (active, cpu = 20, available = memory, elapsed = 5000) => {
    now += elapsed;
    ticks += 100;
    idle += 100 - cpu;
    free = available;
    return governor.update(active);
  };
}

test("fresh slots require sustained headroom, never a burst of simultaneous polls", () => {
  const tick = host();
  assert.equal(tick(0).limit, 1);
  assert.equal(tick(1).limit, 1);
  assert.equal(tick(1, 20, 8192, 20).limit, 1);
  assert.equal(tick(1).limit, 2);
  assert.equal(tick(1).limit, 2);
  assert.equal(tick(2).limit, 2);
  assert.equal(tick(2).limit, 3);
  assert.equal(tick(3).limit, 3);
  assert.equal(tick(3).limit, 4);
  assert.equal(tick(4).limit, 4);
  assert.deepEqual(tick(4, 90), { max: 4, limit: 1, reason: "cpu" });
  for (let i = 0; i < 5; i++) assert.equal(tick(1).reason, "cooldown");
  assert.equal(tick(1).limit, 1);
  assert.equal(tick(1).limit, 2);
  assert.deepEqual(tick(2, 20, 600), { max: 4, limit: 1, reason: "memory" });
  assert.equal(tick(2, 20, NaN).reason, "unknown");
});

test("memory, CPU count and explicit ceiling all constrain concurrency", () => {
  for (const [max, cores, memory, expected] of [[4, 2, 1774, 1], [4, 2, 1792, 2], [8, 2, 2048, 2], [8, 1, 8192, 1], [1, 8, 8192, 1], [8, 8, 1500, 1]]) {
    const tick = host(max, cores, memory);
    for (let i = 0; i < 8; i++) tick(2);
    assert.equal(tick(2).limit, expected);
    assert.equal(tick(0).limit, 1);
  }
  const tick = host();
  for (let i = 0; i < 4; i++) assert.equal(tick(1, 20, 1000).limit, 1);
  for (const max of [0, 1.5, 9, NaN]) assert.throws(() => host(max));
});

test("operator capacity reporting is aggregate, bounded and expires with the sample", () => {
  const raw = { at: 1, capacity: { limit: 2, max: 4, reason: "ready", private: "ignored" } };
  assert.deepEqual(projectStatus(raw, 1).capacity, { limit: 2, max: 4, reason: "ready" });
  assert.equal(projectStatus(raw, 46000).capacity, null);
  raw.capacity.reason = "private title";
  assert.equal(projectStatus(raw, 1).capacity, null);
});
