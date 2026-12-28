import { env } from "cloudflare:workers";
import { getD1, getOrganizationAccess } from "../../../db/runtime";
import { apiError, errorResponse } from "../../../lib/api-response";
import { canViewPlatformOperations } from "../../../lib/authorization";
import { readRequestIdentity } from "../../../lib/request-auth";

export const dynamic = "force-dynamic";

const hostQueueLimit = 50;

type QueueRow = {
  total: number;
  waiting: number;
  recovering: number;
  oldest: string | null;
  running: number;
  stopping: number;
  stale: number;
  failed: number;
};

async function collectLocalOverview(runtime: { MEDIA?: unknown }) {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const recent = new Date(now - 86400000).toISOString();
  const stale = new Date(now - 600000).toISOString();
  const mediaState = runtime.MEDIA ? "ok" : "unknown";

  let databaseState: "ok" | "error" = "error";
  let analyzerState: "ok" | "offline" | "unknown" = "unknown";
  let heartbeat: number | null = null;
  let queue: {
    waiting: number;
    running: number;
    stopping: number;
    recovering: number;
    unclassified: number;
    total: number;
    limit: number;
    failed: number;
    stale: number;
    maxWaitSeconds: number | null;
  } | null = null;

  try {
    const db = getD1();
    const [worker, row] = await Promise.all([
      db.prepare("SELECT MAX(last_seen_at) AS seen FROM analyzer_workers WHERE status = 'online'").first<{ seen: string | null }>(),
      db.prepare(`
        WITH active AS (
          SELECT j.status, j.last_heartbeat_at, j.updated_at,
            CASE WHEN j.status = 'cancelled' THEN 'stopping'
                 WHEN j.status != 'pending' AND j.lease_expires_at > ? THEN 'running'
                 WHEN v.id IS NOT NULL AND j.status = 'pending' THEN 'pending'
                 WHEN v.id IS NOT NULL AND j.lease_expires_at <= ? AND j.recovery_attempt_count < 3 THEN 'recovery'
            END AS phase,
            CASE WHEN j.status = 'pending' THEN COALESCE(j.enqueued_at, j.created_at)
                 ELSE j.lease_expires_at END AS waiting_since
          FROM analysis_jobs j LEFT JOIN videos v ON v.id = j.video_id AND v.project_id = j.project_id
            AND v.organization_id = j.organization_id AND v.deleted_at IS NULL
          WHERE j.status IN ('pending','queued','downloading','processing','transcribing','extracting','analyzing')
             OR (j.status = 'cancelled' AND j.lease_expires_at > ?)
        )
        SELECT COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN phase IN ('pending','recovery') THEN 1 ELSE 0 END), 0) AS waiting,
          COALESCE(SUM(CASE WHEN phase = 'recovery' THEN 1 ELSE 0 END), 0) AS recovering,
          MIN(CASE WHEN phase IN ('pending','recovery') THEN waiting_since ELSE NULL END) AS oldest,
          COALESCE(SUM(CASE WHEN phase = 'running' THEN 1 ELSE 0 END), 0) AS running,
          COALESCE(SUM(CASE WHEN phase = 'stopping' THEN 1 ELSE 0 END), 0) AS stopping,
          COALESCE(SUM(CASE WHEN status NOT IN ('pending','cancelled') AND
            (last_heartbeat_at IS NULL OR last_heartbeat_at < ?) AND updated_at < ? THEN 1 ELSE 0 END), 0) AS stale,
          (SELECT COUNT(*) FROM analysis_jobs WHERE status = 'failed' AND updated_at >= ?) AS failed
        FROM active
      `).bind(iso, iso, iso, stale, stale, recent).first<QueueRow>(),
    ]);
    databaseState = "ok";
    const parsedHeartbeat = worker?.seen ? Date.parse(worker.seen) : NaN;
    heartbeat = Number.isFinite(parsedHeartbeat) ? parsedHeartbeat : null;
    analyzerState = heartbeat && now - heartbeat <= 45000 && heartbeat <= now + 5000 ? "ok" : "offline";
    if (row) {
      const waiting = Number(row.waiting ?? 0);
      const running = Number(row.running ?? 0);
      const stopping = Number(row.stopping ?? 0);
      const recovering = Number(row.recovering ?? 0);
      const total = Number(row.total ?? 0);
      const classified = waiting + running + stopping;
      const since = row.oldest ? Date.parse(row.oldest) : NaN;
      queue = {
        waiting,
        running,
        stopping,
        recovering,
        unclassified: Math.max(0, total - classified),
        total,
        limit: hostQueueLimit,
        failed: Number(row.failed ?? 0),
        stale: Number(row.stale ?? 0),
        maxWaitSeconds: waiting && Number.isFinite(since) && since <= now ? Math.floor((now - since) / 1000) : null,
      };
    }
  } catch {
    databaseState = "error";
    queue = null;
    heartbeat = null;
    analyzerState = "unknown";
  }

  return {
    at: now,
    sampleAt: now,
    heartbeat,
    cores: null,
    cpu: null,
    uptime: null,
    memory: null,
    disk: null,
    database: databaseState,
    media: mediaState,
    analyzer: analyzerState,
    queue,
    capacity: null,
    states: {
      web: "ok" as const,
      database: databaseState,
      media: mediaState,
      analyzer: analyzerState,
      cpu: "unknown" as const,
      memory: "unknown" as const,
      disk: "unknown" as const,
      queue: !queue ? "unknown" as const : queue.stale || queue.failed || queue.unclassified || queue.total >= queue.limit ? "warning" as const : "ok" as const,
    },
    history: [],
  };
}

export async function GET(request: Request) {
  try {
    const identity = await readRequestIdentity(request);
    if (!identity) return apiError("AUTH_REQUIRED", "请先登录工作台。", 401);
    const organizationId = new URL(request.url).searchParams.get("organizationId")?.trim();
    if (!organizationId) return apiError("ORGANIZATION_REQUIRED", "请先选择公司。", 400);
    const access = await getOrganizationAccess(identity.authSubject, organizationId);
    if (!canViewPlatformOperations(access?.organizationRole)) return apiError("TECHNICIAN_REQUIRED", "仅技术人员可查看平台运维。", 403);

    const headers = { "cache-control": "private, no-store", vary: "Cookie" };
    // On the self-hosted server, return the shared metrics sample only. No operator session or proxy is involved.
    const runtime = env as typeof env & { SERVER_OPERATIONS_OVERVIEW?: () => unknown; MEDIA?: unknown };
    if (runtime.SERVER_OPERATIONS_OVERVIEW) {
      const overview = runtime.SERVER_OPERATIONS_OVERVIEW();
      if (!overview) return apiError("STATUS_UNAVAILABLE", "暂时无法读取运维数据。", 503);
      return Response.json(overview, { headers });
    }
    return Response.json(await collectLocalOverview(runtime), { headers });
  } catch (error) { return errorResponse(error); }
}
