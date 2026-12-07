import { douyinLookupTarget } from "./tikhub-metadata";

type Selection = { organizationId: string; projectId: string; videoId: string; mediaAssetId: string; analysisId: string };
type ArchiveRow = { source_url: string; platform_work_id: string; duration_ms: number | null; checkpoint_work: string | null };

export async function readPlaybackArchive(db: D1Database, selection: Selection) {
  const { organizationId, projectId, videoId, mediaAssetId, analysisId } = selection;
  const row = await db.prepare(`
    SELECT v.source_url, v.platform_work_id,
      CASE WHEN json_valid(j.checkpoint_json) THEN json_extract(j.checkpoint_json,'$.source_metadata.platform_work_id') END AS checkpoint_work,
      COALESCE(
        CASE WHEN json_valid(r.report_json) THEN json_extract(r.report_json,'$.content_analysis.metrics.media.duration_ms') END,
        CASE WHEN json_valid(j.checkpoint_json) THEN json_extract(j.checkpoint_json,'$.media.duration_ms') END
      ) AS duration_ms
    FROM videos v JOIN media_assets a ON a.video_id=v.id AND a.organization_id=v.organization_id AND a.project_id=v.project_id
    JOIN analysis_jobs j ON j.id=a.analysis_job_id AND j.video_id=v.id AND j.organization_id=v.organization_id AND j.project_id=v.project_id
    LEFT JOIN video_analyses r ON r.id=?1 AND r.analysis_job_id=j.id AND r.video_id=v.id AND r.organization_id=v.organization_id AND r.project_id=v.project_id
    WHERE v.id=?2 AND v.organization_id=?3 AND v.project_id=?4 AND a.id=?5
      AND v.deleted_at IS NULL AND v.platform='douyin' AND v.source_type='url' AND v.platform_work_id IS NOT NULL
      AND a.kind='source_video' AND a.status='active' AND a.content_type LIKE 'video/%'
      AND j.source_type='url' AND j.collection_mode='anonymous' AND j.source_ref=v.source_url
      AND ((?1='' AND v.media_asset_id=a.id) OR (r.id IS NOT NULL AND a.id=(
        SELECT a2.id FROM media_assets a2 WHERE a2.analysis_job_id=j.id AND a2.video_id=v.id
          AND a2.organization_id=v.organization_id AND a2.project_id=v.project_id AND a2.status='active'
          AND a2.kind IN ('source_video','source_audio') ORDER BY a2.created_at DESC,a2.rowid DESC LIMIT 1)))
  `).bind(analysisId, videoId, organizationId, projectId, mediaAssetId).first<ArchiveRow>();
  if (!row?.duration_ms || !Number.isSafeInteger(row.duration_ms) || row.duration_ms <= 0
      || (row.checkpoint_work != null && row.checkpoint_work !== row.platform_work_id)) return null;
  try {
    if (douyinLookupTarget({ sourceUrl: row.source_url, platformWorkId: row.platform_work_id }).id !== row.platform_work_id) return null;
  } catch { return null; }
  return { platformWorkId: row.platform_work_id, sourceUrl: row.source_url, durationMs: row.duration_ms };
}

const cache = new Map<string, { until: number; result: Promise<string | null> }>();

export function cachedPlaybackSource(key: string, resolve: () => Promise<string | null>) {
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const cached = cache.get(key);
  if (cached) return cached.result;
  // Avoid opening an unbounded number of provider requests in one isolate.
  if (cache.size >= 128) return Promise.resolve(null);
  const result = resolve().catch(() => null);
  cache.set(key, { until: now + 30_000, result });
  return result;
}
