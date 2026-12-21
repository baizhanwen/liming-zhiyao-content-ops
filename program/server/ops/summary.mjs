import { chmodSync, lstatSync, mkdirSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";

// Fixed aggregate projection. No company identifiers, job text, URLs, logs or model keys.
export function collectSummary(db, mediaPath, verifyDb, verifyMedia, now = Date.now()) {
  const sample = { at: now, database: false, media: false, disk: null, queue: null, heartbeat: null };
  try {
    const stats = statfsSync(mediaPath);
    sample.disk = { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
    verifyMedia();
    sample.media = true;
  } catch { /* The dashboard must still report a failed storage check. */ }
  try {
    verifyDb();
    const iso = new Date(now).toISOString();
    const recent = new Date(now - 86400000).toISOString();
    const stale = new Date(now - 600000).toISOString();
    const worker = db.prepare("SELECT MAX(last_seen_at) AS seen FROM analyzer_workers WHERE status='online'").get();
    sample.heartbeat = Date.parse(worker?.seen) || null;
    // Count slots as in 0049_analysis_queue_limits. Only claimable jobs can be waiting.
    const { oldest, ...queue } = db.prepare(`
      WITH active AS (
        SELECT j.status, j.last_heartbeat_at, j.updated_at,
          CASE WHEN j.status='cancelled' THEN 'stopping'
               WHEN j.status!='pending' AND j.lease_expires_at > :now THEN 'running'
               WHEN v.id IS NOT NULL AND j.status='pending' THEN 'pending'
               WHEN v.id IS NOT NULL AND j.lease_expires_at <= :now AND j.recovery_attempt_count < 3 THEN 'recovery'
          END AS phase,
          CASE WHEN j.status='pending' THEN COALESCE(j.enqueued_at,j.created_at)
               ELSE j.lease_expires_at END AS waiting_since
        FROM analysis_jobs j LEFT JOIN videos v ON v.id=j.video_id AND v.project_id=j.project_id
          AND v.organization_id=j.organization_id AND v.deleted_at IS NULL
        WHERE j.status IN ('pending','queued','downloading','processing','transcribing','extracting','analyzing')
           OR (j.status='cancelled' AND j.lease_expires_at > :now)
      )
      SELECT count(*) AS total,
        count(*) FILTER (WHERE phase IN ('pending','recovery')) AS waiting,
        count(*) FILTER (WHERE phase='recovery') AS recovering,
        min(waiting_since) FILTER (WHERE phase IN ('pending','recovery')) AS oldest,
        count(*) FILTER (WHERE phase='running') AS running,
        count(*) FILTER (WHERE phase='stopping') AS stopping,
        count(*) FILTER (WHERE status NOT IN ('pending','cancelled') AND
          (last_heartbeat_at IS NULL OR last_heartbeat_at < :stale) AND updated_at < :stale) AS stale,
        (SELECT count(*) FROM analysis_jobs WHERE status='failed' AND updated_at>=:recent) AS failed
      FROM active
    `).get({ now: iso, stale, recent });
    const since = Date.parse(oldest);
    queue.maxWaitSeconds = Number.isFinite(since) && since <= now ? Math.floor((now - since) / 1000) : null;
    sample.queue = queue;
    sample.database = true;
  } catch { /* Schema, storage or database failure. Never export raw diagnostics. */ }
  return sample;
}

// The production operator process only needs a group-readable aggregate file.
// A monitoring outage must not take down the customer-facing listener.
export function publishSummary(directory, read) {
  if (!directory) return () => {};
  if (!path.isAbsolute(directory)) throw new Error("LIMING_STATUS_DIR must be absolute");
  const target = path.join(directory, "summary.json");
  const pending = path.join(directory, ".summary-" + process.pid);
  let warned = false;
  function tick() {
    try {
      mkdirSync(directory, { mode: 0o750, recursive: true });
      const info = lstatSync(directory);
      if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o027))) throw new Error();
      writeFileSync(pending, JSON.stringify(read()), { mode: 0o600 });
      chmodSync(pending, 0o640);
      renameSync(pending, target);
      warned = false;
    } catch {
      if (!warned) console.warn("Operations summary unavailable. Check LIMING_STATUS_DIR permissions.");
      warned = true;
    }
  }
  tick();
  const timer = setInterval(tick, 15000);
  timer.unref();
  return () => clearInterval(timer);
}
