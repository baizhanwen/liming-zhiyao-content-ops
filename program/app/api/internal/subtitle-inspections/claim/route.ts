import { getD1 } from "../../../../../db/runtime";
import { apiError, errorResponse } from "../../../../../lib/api-response";
import { normalizeWorkerId, requireAnalyzerService } from "../../../../../lib/service-auth";
import { subtitleInspectionArchiveJoin } from "../../../../../lib/subtitle-inspection";

export async function POST(request: Request) {
  const service = await requireAnalyzerService(request);
  if ("error" in service) return service.error;
  const payload = await request.json().catch(() => null) as { workerId?: unknown } | null;
  if (!normalizeWorkerId(payload?.workerId)) return apiError("INVALID_WORKER_ID", "workerId 格式无效。", 400);
  try {
    const time = Date.now();
    const now = new Date(time).toISOString();
    const expires = new Date(time + 180_000).toISOString();
    const leaseToken = crypto.randomUUID();
    const row = await getD1().prepare(`UPDATE subtitle_inspections SET status='running', lease_token=?, lease_expires_at=?, attempts=attempts+1
      WHERE id=(
        SELECT q.id FROM subtitle_inspections q ${subtitleInspectionArchiveJoin}
        WHERE q.expires_at>? AND q.attempts<2 AND (q.status='queued' OR (q.status='running' AND q.lease_expires_at<=?))
          AND NOT EXISTS (SELECT 1 FROM subtitle_inspections active WHERE active.status='running' AND active.lease_expires_at>?)
          AND NOT EXISTS (SELECT 1 FROM analysis_jobs running WHERE running.lease_owner IS NOT NULL AND running.lease_expires_at>?)
        ORDER BY q.created_at,q.id LIMIT 1
      )
      RETURNING id, start_ms AS startMs, end_ms AS endMs,
        (SELECT size_bytes FROM media_assets WHERE id=subtitle_inspections.media_asset_id) AS sizeBytes,
        (SELECT sha256 FROM media_assets WHERE id=subtitle_inspections.media_asset_id) AS sha256`)
      .bind(leaseToken, expires, now, now, now, now)
      .first<{ id: string; startMs: number; endMs: number; sizeBytes: number; sha256: string }>();
    const headers = { "Cache-Control": "no-store" };
    return row ? Response.json({ inspection: { ...row, leaseToken } }, { headers }) : new Response(null, { status: 204, headers });
  } catch (error) { return errorResponse(error); }
}
