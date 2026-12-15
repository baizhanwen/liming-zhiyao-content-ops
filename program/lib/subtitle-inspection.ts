import { z } from "zod";

export const subtitleInspectionMaxMediaBytes = 1024 ** 3;
export const subtitleInspectionMaxResultBytes = 720 * 1024;
export const maxSubtitleTimeMs = 24 * 60 * 60 * 1000;
export const subtitleInspectionWindowMs = 30_000;

export const subtitleInspectionErrors = {
  OCR_UNAVAILABLE: "字幕识别服务暂不可用，仍可定位到原片核对。",
  SOURCE_UNAVAILABLE: "原片存档暂时无法读取。",
  INSPECTION_FAILED: "这一段字幕未能识别，可以重试。",
} as const;
export const subtitleInspectionId = z.string().trim().min(1).max(200);
const frame = z.object({
  timestampMs: z.number().int().min(0).max(maxSubtitleTimeMs),
  lines: z.array(z.string().trim().min(1).max(160)).max(6),
  imageBase64: z.string().min(8).max(128 * 1024).regex(/^\/9j\/[a-zA-Z0-9+/]*={0,2}$/),
});

export const subtitleInspectionResult = z.union([
  z.object({ frames: z.array(frame).min(1).max(5) }).strict(),
  z.object({ error: z.enum(["OCR_UNAVAILABLE", "SOURCE_UNAVAILABLE", "INSPECTION_FAILED"]) }).strict(),
]);

export type SubtitleInspectionRow = {
  id: string;
  start_ms: number;
  end_ms: number;
  status: "queued" | "running" | "completed" | "failed";
  attempts: number;
  lease_expires_at: string | null;
  result_json: string | null;
  error_code: keyof typeof subtitleInspectionErrors | null;
};

export function subtitleInspectionResponse(row: SubtitleInspectionRow, now: string) {
  const expiredLease = row.status === "running" && row.lease_expires_at !== null && row.lease_expires_at <= now;
  const frames = row.status === "completed" && row.result_json ? JSON.parse(row.result_json) as z.infer<typeof frame>[] : undefined;
  const status = expiredLease ? (row.attempts >= 2 ? "failed" : "queued") : row.status;
  return Response.json({
    id: row.id,
    status,
    startMs: row.start_ms,
    endMs: row.end_ms,
    ...(frames ? { frames } : {}),
    ...(status === "failed" ? { error: subtitleInspectionErrors[row.error_code ?? "INSPECTION_FAILED"] } : {}),
  }, { headers: { "Cache-Control": "private, no-store" } });
}

export const subtitleInspectionArchiveJoin = `
  JOIN videos v ON v.id=q.video_id AND v.organization_id=q.organization_id AND v.project_id=q.project_id
    AND v.deleted_at IS NULL
  JOIN media_assets m ON m.id=q.media_asset_id AND m.organization_id=v.organization_id AND m.project_id=v.project_id
    AND (m.video_id=v.id OR (m.video_id IS NULL AND m.id=v.media_asset_id))
    AND m.kind='source_video' AND m.status='active' AND m.content_type LIKE 'video/%'
`;
