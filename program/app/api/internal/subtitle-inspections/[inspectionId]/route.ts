import { getD1, getMediaObject } from "../../../../../db/runtime";
import { apiError, errorResponse } from "../../../../../lib/api-response";
import { readBoundedResponseBytes } from "../../../../../lib/bounded-response";
import { privateR2Response } from "../../../../../lib/r2-response";
import { requireAnalyzerService } from "../../../../../lib/service-auth";
import { subtitleInspectionArchiveJoin, subtitleInspectionMaxResultBytes, subtitleInspectionResult } from "../../../../../lib/subtitle-inspection";

type Context = { params: Promise<{ inspectionId: string }> };
const currentLease = "q.id=? AND q.lease_token=? AND q.status='running' AND q.lease_expires_at>?";

function missingLease() {
  return apiError("SUBTITLE_INSPECTION_LEASE_LOST", "字幕核对任务的处理租约已失效。", 409);
}

export async function GET(request: Request, context: Context) {
  const service = await requireAnalyzerService(request);
  if ("error" in service) return service.error;
  const token = request.headers.get("x-inspection-lease");
  if (!token || token.length !== 36) return missingLease();
  try {
    const { inspectionId } = await context.params;
    const source = await getD1().prepare(`SELECT m.r2_key FROM subtitle_inspections q ${subtitleInspectionArchiveJoin} WHERE ${currentLease}`)
      .bind(inspectionId, token, new Date().toISOString()).first<{ r2_key: string }>();
    if (!source) return missingLease();
    const located = await getMediaObject(source.r2_key, { range: request.headers });
    return located ? privateR2Response(located.object, request) : apiError("SOURCE_UNAVAILABLE", "原片存档暂时无法读取。", 404);
  } catch (error) { return errorResponse(error); }
}

export async function POST(request: Request, context: Context) {
  const service = await requireAnalyzerService(request);
  if ("error" in service) return service.error;
  const token = request.headers.get("x-inspection-lease");
  if (!token || token.length !== 36) return missingLease();
  let payload: unknown;
  try {
    const body = new Response(request.body, { headers: request.headers });
    const bytes = await readBoundedResponseBytes(body, subtitleInspectionMaxResultBytes, "结果过大");
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return apiError("INVALID_SUBTITLE_INSPECTION_RESULT", "字幕核对结果过大或格式无效。", 400);
  }
  const parsed = subtitleInspectionResult.safeParse(payload);
  if (!parsed.success) return apiError("INVALID_SUBTITLE_INSPECTION_RESULT", "字幕核对结果格式无效。", 400);
  try {
    const { inspectionId } = await context.params;
    const db = getD1();
    const row = await db.prepare(`SELECT q.start_ms,q.end_ms FROM subtitle_inspections q ${subtitleInspectionArchiveJoin} WHERE ${currentLease}`)
      .bind(inspectionId, token, new Date().toISOString()).first<{ start_ms: number; end_ms: number }>();
    if (!row) return missingLease();
    const frames = "frames" in parsed.data ? parsed.data.frames : null;
    if (frames?.some((frame, index) => frame.timestampMs < row.start_ms || frame.timestampMs > row.end_ms ||
      (index > 0 && frame.timestampMs <= frames[index - 1].timestampMs))) {
      return apiError("INVALID_SUBTITLE_INSPECTION_RESULT", "字幕帧的时间必须在选中的片段内并按顺序排列。", 400);
    }
    const updated = await db.prepare(`UPDATE subtitle_inspections SET status=?,result_json=?,error_code=?,lease_token=NULL,lease_expires_at=NULL
      WHERE id=(SELECT q.id FROM subtitle_inspections q ${subtitleInspectionArchiveJoin} WHERE ${currentLease})
      RETURNING id`)
      .bind(frames ? "completed" : "failed", frames ? JSON.stringify(frames) : null, "error" in parsed.data ? parsed.data.error : null,
        inspectionId, token, new Date().toISOString()).first<{ id: string }>();
    return updated ? Response.json({ id: updated.id }, { headers: { "Cache-Control": "no-store" } }) : missingLease();
  } catch (error) { return errorResponse(error); }
}
