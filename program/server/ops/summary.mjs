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
    sample.queue = db.prepare(`
      SELECT count(*) FILTER (WHERE j.status='pending' OR (j.status!='cancelled' AND j.lease_expires_at <= ?)) AS waiting,
        count(*) FILTER (WHERE j.status NOT IN ('pending','cancelled') AND j.lease_expires_at > ?) AS running,
        count(*) FILTER (WHERE j.status='cancelled' AND j.lease_expires_at > ?) AS stopping,
        count(*) FILTER (WHERE j.status NOT IN ('pending','cancelled') AND
          (j.last_heartbeat_at IS NULL OR j.last_heartbeat_at < ?) AND j.updated_at < ?) AS stale,
        (SELECT count(*) FROM analysis_jobs WHERE status='failed' AND updated_at>=?) AS failed
      FROM analysis_jobs j JOIN videos v ON v.id=j.video_id AND v.project_id=j.project_id
        AND v.organization_id=j.organization_id AND v.deleted_at IS NULL
      WHERE j.status IN ('pending','queued','downloading','processing','transcribing','extracting','analyzing')
         OR (j.status='cancelled' AND j.lease_expires_at > ?)
    `).get(iso, iso, iso, stale, stale, recent, iso);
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
