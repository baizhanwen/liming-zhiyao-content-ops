import { cpus, freemem, totalmem, uptime } from "node:os";
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";

function cpu() {
  let idle = 0, ticks = 0;
  for (const core of cpus()) {
    idle += core.times.idle;
    ticks += Object.values(core.times).reduce((sum, n) => sum + n, 0);
  }
  return { idle, ticks };
}

const count = n => Number.isSafeInteger(n) && n >= 0;
const hostQueueLimit = 50; // Both admission triggers in 0049_analysis_queue_limits.sql.
const percent = (used, total) => total ? Math.max(0, Math.min(100, Math.round(used * 100 / total))) : null;

export function readSummary(directory) {
  const file = path.join(directory, "summary.json");
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 4096) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

export function projectStatus(raw, now) {
  // Never forward extra properties from another process. Stale samples must not look healthy.
  const recent = count(raw?.at) && now - raw.at <= 45000 && now >= raw.at - 2000;
  const disk = recent && count(raw?.disk?.free) && count(raw?.disk?.total) && raw.disk.total > 0
    ? { free: raw.disk.free, total: raw.disk.total, used: percent(raw.disk.total - raw.disk.free, raw.disk.total) } : null;
  const keys = ["waiting", "running", "stopping", "stale", "failed"];
  const queue = recent && raw.database === true && keys.every(k => count(raw.queue?.[k]))
    ? Object.fromEntries(keys.map(k => [k, raw.queue[k]])) : null;
  if (queue) {
    // Older workbench versions only report the individual counts.
    const { total, recovering, maxWaitSeconds } = raw.queue;
    const classified = queue.waiting + queue.running + queue.stopping;
    if (count(total) && total >= classified) {
      queue.total = total;
      queue.limit = hostQueueLimit;
      queue.unclassified = total - classified;
    }
    if (count(recovering) && recovering <= queue.waiting) queue.recovering = recovering;
    if (queue.waiting && count(maxWaitSeconds)) queue.maxWaitSeconds = maxWaitSeconds;
  }
  const heartbeat = queue && count(raw.heartbeat) ? raw.heartbeat : null;
  const cap = recent && raw.capacity;
  const capacity = count(cap?.max) && cap.max <= 8 && count(cap.limit) && cap.limit > 0 && cap.limit <= cap.max &&
    ["warming", "cooldown", "ready", "memory", "cpu", "ceiling", "unknown"].includes(cap.reason)
    ? { limit: cap.limit, max: cap.max, reason: cap.reason } : null;
  return {
    sampleAt: recent ? raw.at : null, disk, queue, heartbeat, capacity,
    database: !recent ? "unknown" : raw.database === true ? "ok" : "error",
    media: !recent ? "unknown" : raw.media === true ? "ok" : "error",
    analyzer: !queue ? "unknown" : heartbeat && now - heartbeat <= 45000 && heartbeat <= now + 5000 ? "ok" : "offline",
  };
}

async function probe(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/live", {
      redirect: "error", signal: AbortSignal.timeout(3000),
    });
    const body = await response.json();
    return response.ok && body.service === "liming-zhiyao" && body.status === "alive";
  } catch { return false; }
}

// Both surfaces share the same aggregate projection. Only the operator service records events.
export function createStatusSampler() {
  let last = cpu();
  const history = [];
  return (raw, web) => {
    const now = Date.now();
    const summary = projectStatus(raw, now);
    const next = cpu();
    const cpuUsage = percent(next.ticks - last.ticks - (next.idle - last.idle), next.ticks - last.ticks);
    last = next;
    const memory = { total: totalmem(), free: freemem() };
    memory.used = percent(memory.total - memory.free, memory.total);
    const states = {
      web: web ? "ok" : "offline", database: summary.database, media: summary.media, analyzer: summary.analyzer,
      disk: !summary.disk ? "unknown" : summary.disk.used >= 90 || summary.disk.free < 1073741824 ? "warning" : "ok",
      memory: memory.used >= 90 ? "warning" : "ok",
      cpu: cpuUsage == null ? "unknown" : cpuUsage >= 90 ? "warning" : "ok",
      queue: !summary.queue ? "unknown" : summary.queue.stale || summary.queue.failed ||
        summary.queue.unclassified || summary.queue.total >= summary.queue.limit ? "warning" : "ok",
    };
    history.push({ at: now, cpu: cpuUsage, memory: memory.used });
    if (history.length > 60) history.shift();
    return { at: now, uptime: Math.floor(uptime()), cores: cpus().length, cpu: cpuUsage, memory, states,
      ...summary, history: history.slice() };
  };
}

export function createMonitor({ accounts, source, port, local }) {
  const measure = createStatusSampler();
  let latest, pending, stopped = false;
  async function sample() {
    const web = await probe(port());
    if (stopped) return;
    let raw;
    try { raw = source(); } catch { /* missing or stale handoff */ }
    latest = { ...measure(raw, web), local };
    for (const [label, state] of Object.entries(latest.states)) accounts.record(label, state);
    return latest;
  }
  function refresh() {
    pending ??= sample().finally(() => { pending = null; });
    return pending;
  }
  const timer = setInterval(() => refresh().catch(() => console.error("Operations sampling failed")), 10000);
  timer.unref();
  return {
    refresh,
    status: () => latest && Date.now() - latest.at < 15000 ? latest : refresh(),
    async stop() { stopped = true; clearInterval(timer); await pending?.catch(() => {}); },
  };
}
