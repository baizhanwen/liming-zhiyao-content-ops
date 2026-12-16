import { availableParallelism, cpus, freemem, totalmem } from "node:os";
import { readFileSync } from "node:fs";

const MiB = 1024 * 1024;
const interval = 5000;

function resources() {
  const cores = cpus();
  let idle = 0, ticks = 0;
  for (const core of cores) {
    idle += core.times.idle;
    ticks += Object.values(core.times).reduce((sum, n) => sum + n, 0);
  }
  let free = freemem();
  if (process.platform === "linux") {
    // Include reclaimable cache, but never exceed the process's memory allowance.
    const available = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
    if (available) free = Number(available[1]) * 1024;
  }
  return { idle, ticks, cores: availableParallelism(), free: Math.min(free, process.availableMemory()),
    total: Math.min(totalmem(), process.constrainedMemory() || Infinity) };
}

// A slot is permission to take a NEW lease. Never cancel existing work to meet a lower target.
export function createCapacity({ max = 4, sample = resources, now = Date.now } = {}) {
  if (!Number.isInteger(max) || max < 1 || max > 8) throw new Error("LIMING_ANALYSIS_MAX_JOBS must be 1..8");
  let limit = 1, previous, last = -Infinity, quiet = 0, cooldown = 0, reason = "warming";
  const report = () => ({ limit, max, reason });
  function update(active) {
    const at = now();
    if (at >= last && at - last < interval) return report();
    last = at;
    try {
      const next = sample();
      const prior = previous;
      previous = next;
      const { free, total, cores } = next;
      if (![free, total, cores, active, next.idle, next.ticks].every(n => Number.isFinite(n) && n >= 0) ||
          !cores || !total) throw new Error();
      if (!prior) return report();
      const ticks = next.ticks - prior.ticks;
      const idle = next.idle - prior.idle;
      if (ticks <= 0 || idle < 0 || idle > ticks) throw new Error();
      const cpu = 1 - idle / ticks;
      // Allow 1 GiB for the first processor and Web app together. Each extra
      // slot requires another 768 MiB and the live headroom check below.
      const ceiling = Math.max(1, Math.min(max, cores, 1 + Math.floor((total / MiB - 1024) / 768)));
      if (cpu >= .80 || free < 768 * MiB) {
        limit = 1;
        reason = free < 768 * MiB ? "memory" : "cpu";
        cooldown = at + 30000;
        quiet = 0;
      } else {
        limit = Math.max(1, Math.min(limit, ceiling, active + 1));
        reason = limit >= ceiling ? "ceiling" : at < cooldown ? "cooldown" :
          cpu > .60 ? "cpu" : free < 1280 * MiB ? "memory" : "ready";
        if (reason !== "ready" || active < limit) quiet = 0;
        else if (++quiet >= 2) {
          limit++;
          quiet = 0;
        }
        if (!active) limit = 1;
      }
    } catch {
      previous = undefined;
      limit = 1;
      quiet = 0;
      reason = "unknown";
    }
    return report();
  }
  return { update, report };
}

export function watchCapacity(db, max) {
  const governor = createCapacity({ max });
  const count = db.prepare("SELECT count(*) AS active FROM analysis_jobs WHERE lease_owner IS NOT NULL AND lease_expires_at > ?");
  const tick = () => {
    try { return governor.update(count.get(new Date().toISOString()).active); }
    catch { return governor.update(NaN); }
  };
  tick();
  const timer = setInterval(tick, interval);
  timer.unref();
  return { report: governor.report, stop: () => clearInterval(timer) };
}
