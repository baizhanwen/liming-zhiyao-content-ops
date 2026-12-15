type MediaRow = { id: string; r2_key: string; filename: string; content_type: string; size_bytes: number };
// Only explicitly pinned correction jobs may use another run's source archive.
export function manualArchiveJobSql(job: "j" | "analysis_jobs") {
  return `(${job}.source_type='upload' AND ${job}.input_transcript_id IS NOT NULL AND ${job}.idempotency_key LIKE 'manual:archive:%')`;
}

export async function readScopedAnalysisMedia(db: D1Database, scope: { organizationId: string; projectId: string; videoId: string }, analysisId?: string | null) {
  let jobId: string | null = null;
  let boundArchiveId: string | null = null;
  if (analysisId) {
    const analysis = await db.prepare(`SELECT r.analysis_job_id, CASE WHEN ${manualArchiveJobSql("j")} THEN j.source_ref END AS archive_id
      FROM video_analyses r LEFT JOIN analysis_jobs j ON j.id=r.analysis_job_id AND j.organization_id=r.organization_id AND j.project_id=r.project_id AND j.video_id=r.video_id
      WHERE r.id=? AND r.organization_id=? AND r.project_id=? AND r.video_id=?`)
      .bind(analysisId, scope.organizationId, scope.projectId, scope.videoId).first<{ analysis_job_id: string | null; archive_id: string | null }>();
    if (!analysis) return { analysisFound: false, media: null, binding: null } as const;
    jobId = analysis.analysis_job_id;
    boundArchiveId = analysis.archive_id;
  }
  if (jobId) {
    const media = await db.prepare(`SELECT a.id,a.r2_key,a.filename,a.content_type,a.size_bytes FROM media_assets a
      INNER JOIN videos v ON v.id=a.video_id AND v.organization_id=a.organization_id AND v.project_id=a.project_id
      WHERE v.id=? AND v.organization_id=? AND v.project_id=? AND v.deleted_at IS NULL
        AND ${boundArchiveId ? "a.id=?" : "a.analysis_job_id=?"} AND a.kind IN ('source_video','source_audio') AND a.status='active'
      ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`).bind(scope.videoId, scope.organizationId, scope.projectId, boundArchiveId ?? jobId).first<MediaRow>();
    if (media) return { analysisFound: true, media, binding: "analysis" } as const;
    if (boundArchiveId) return { analysisFound: true, media: null, binding: null } as const;
  }
  const media = await db.prepare(`SELECT a.id,a.r2_key,a.filename,a.content_type,a.size_bytes FROM videos v
    INNER JOIN media_assets a ON a.id=v.media_asset_id AND a.organization_id=v.organization_id AND a.project_id=v.project_id
      AND (a.video_id IS NULL OR a.video_id=v.id) AND a.status='active' AND a.kind IN ('source_video','source_audio')
    WHERE v.id=? AND v.organization_id=? AND v.project_id=? AND v.deleted_at IS NULL`).bind(scope.videoId, scope.organizationId, scope.projectId).first<MediaRow>();
  return { analysisFound: true, media, binding: media ? "video" : null } as const;
}
