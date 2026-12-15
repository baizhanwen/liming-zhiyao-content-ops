import { z } from "zod";
import { canWriteProjectAccess, getD1, getProjectAccess } from "../../../../../db/runtime";
import { apiError, errorResponse } from "../../../../../lib/api-response";
import { readRequestIdentity } from "../../../../../lib/request-auth";
import { maxSubtitleTimeMs, subtitleInspectionArchiveJoin, subtitleInspectionId, subtitleInspectionMaxMediaBytes,
  subtitleInspectionResponse, subtitleInspectionWindowMs, type SubtitleInspectionRow } from "../../../../../lib/subtitle-inspection";

const scopeSchema = z.object({ organizationId: subtitleInspectionId, projectId: subtitleInspectionId });
const requestSchema = scopeSchema.extend({
  mediaAssetId: subtitleInspectionId,
  startMs: z.number().int().min(0).max(maxSubtitleTimeMs),
  endMs: z.number().int().min(1).max(maxSubtitleTimeMs),
}).refine(value => value.endMs > value.startMs && value.endMs - value.startMs <= subtitleInspectionWindowMs);
type Context = { params: Promise<{ videoId: string }> };
type Scope = z.infer<typeof scopeSchema>;

async function checkAccess(identity: NonNullable<Awaited<ReturnType<typeof readRequestIdentity>>>, scope: Scope) {
  const access = await getProjectAccess(identity.authSubject, scope.organizationId, scope.projectId);
  return access && canWriteProjectAccess(access);
}

async function readInspection(scope: Scope, videoId: string, id: string, now: string) {
  return getD1().prepare(`SELECT q.id,q.start_ms,q.end_ms,q.status,q.attempts,q.lease_expires_at,q.result_json,q.error_code
    FROM subtitle_inspections q ${subtitleInspectionArchiveJoin}
    WHERE q.id=? AND q.organization_id=? AND q.project_id=? AND q.video_id=? AND q.expires_at>?`)
    .bind(id, scope.organizationId, scope.projectId, videoId, now).first<SubtitleInspectionRow>();
}

export async function GET(request: Request, context: Context) {
  const identity = await readRequestIdentity(request);
  if (!identity) return apiError("AUTH_REQUIRED", "请登录后核对字幕。", 401);
  const query = new URL(request.url).searchParams;
  const parsed = scopeSchema.extend({ inspectionId: subtitleInspectionId }).safeParse(Object.fromEntries(query));
  if (!parsed.success) return apiError("INVALID_SUBTITLE_INSPECTION", "缺少字幕核对记录或所属空间。", 400);
  try {
    const scope = parsed.data;
    if (!await checkAccess(identity, scope)) return apiError("ACCESS_DENIED", "无权核对当前空间的视频字幕。", 403);
    const { videoId } = await context.params;
    const now = new Date().toISOString();
    const row = await readInspection(scope, videoId, scope.inspectionId, now);
    return row ? subtitleInspectionResponse(row, now) : apiError("SUBTITLE_INSPECTION_NOT_FOUND", "字幕核对记录已过期或不存在。", 404);
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request, context: Context) {
  const identity = await readRequestIdentity(request);
  if (!identity) return apiError("AUTH_REQUIRED", "请登录后核对字幕。", 401);
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return apiError("INVALID_SUBTITLE_INSPECTION", "请选择最长 30 秒的一个口播片段。", 400);
  try {
    const scope = parsed.data;
    if (!await checkAccess(identity, scope)) return apiError("ACCESS_DENIED", "无权核对当前空间的视频字幕。", 403);
    const { videoId } = await context.params;
    const db = getD1();
    const time = Date.now();
    const now = new Date(time).toISOString();
    const expires = new Date(time + 24 * 60 * 60 * 1000).toISOString();
    await db.prepare(`DELETE FROM subtitle_inspections WHERE id IN (
      SELECT id FROM subtitle_inspections WHERE project_id=? AND organization_id=? AND expires_at<=? LIMIT 32
    )`).bind(scope.projectId, scope.organizationId, now).run();
    const row = await db.prepare(`INSERT INTO subtitle_inspections
       (id,organization_id,project_id,video_id,media_asset_id,start_ms,end_ms,status,created_at,expires_at)
       SELECT ?,v.organization_id,v.project_id,v.id,m.id,?,?,'queued',?,?
       FROM videos v JOIN media_assets m ON m.id=? AND m.organization_id=v.organization_id AND m.project_id=v.project_id
         AND (m.video_id=v.id OR (m.video_id IS NULL AND m.id=v.media_asset_id))
         AND m.kind='source_video' AND m.status='active' AND m.content_type LIKE 'video/%' AND m.size_bytes BETWEEN 1 AND ?
       WHERE v.id=? AND v.organization_id=? AND v.project_id=? AND v.deleted_at IS NULL
       ON CONFLICT(organization_id,project_id,video_id,media_asset_id,start_ms,end_ms) DO UPDATE SET
         id=excluded.id, status='queued', attempts=0, lease_token=NULL, lease_expires_at=NULL,
         error_code=NULL, result_json=NULL, created_at=excluded.created_at, expires_at=excluded.expires_at
       WHERE subtitle_inspections.status='failed' OR subtitle_inspections.expires_at<=? OR
         (subtitle_inspections.status='running' AND subtitle_inspections.attempts>=2 AND subtitle_inspections.lease_expires_at<=?)
       RETURNING id,start_ms,end_ms,status,attempts,lease_expires_at,result_json,error_code`)
      .bind(crypto.randomUUID(), scope.startMs, scope.endMs, now, expires, scope.mediaAssetId, subtitleInspectionMaxMediaBytes,
        videoId, scope.organizationId, scope.projectId, now, now).first<SubtitleInspectionRow>();
    const existing = row ?? await db.prepare(`SELECT q.id,q.start_ms,q.end_ms,q.status,q.attempts,q.lease_expires_at,q.result_json,q.error_code
        FROM subtitle_inspections q ${subtitleInspectionArchiveJoin}
        WHERE q.organization_id=? AND q.project_id=? AND q.video_id=? AND q.media_asset_id=?
          AND q.start_ms=? AND q.end_ms=? AND q.expires_at>?`)
      .bind(scope.organizationId, scope.projectId, videoId, scope.mediaAssetId, scope.startMs, scope.endMs, now).first<SubtitleInspectionRow>();
    return existing ? subtitleInspectionResponse(existing, now)
      : apiError("SUBTITLE_ARCHIVE_NOT_FOUND", "当前视频没有可用于核对的原片存档。", 404);
  } catch (error) { return errorResponse(error); }
}
