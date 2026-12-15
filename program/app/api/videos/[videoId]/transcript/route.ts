import { normalizeAnalysisCollectionMode } from "../../../../../lib/analysis-collection-mode";
import { normalizeNewAnalysisExecutionMode } from "../../../../../lib/analysis-execution-mode";
import { analyzerReadinessError, readAnalyzerReadiness } from "../../../../../lib/analyzer-readiness";
import { activeAnalysisStatuses as activeStatuses } from "../../../../../lib/analysis-jobs";
import { z } from "zod";
import { canWriteProjectAccess, ensureUser, getD1, getLegacyMediaBucket, getMediaBucket, getProjectAccess } from "../../../../../db/runtime";
import { apiError, errorResponse } from "../../../../../lib/api-response";
import { checkOrganizationQuota } from "../../../../../lib/operations";
import { readRequestIdentity } from "../../../../../lib/request-auth";
import { normalizeVisualSamplingLevel } from "../../../../../lib/visual-sampling-level";
import { normalizeNewVisualAnalysisMode } from "../../../../../lib/visual-analysis-mode";
import { normalizeAnalysisProfile } from "../../../../../lib/analysis-profile";
import { assertProjectWriteAccess, projectWriteAccessBindings, projectWriteAccessCondition, ProjectWriteAccessChangedError } from "../../../../../lib/project-write-access";

const segmentSchema = z.object({
  startMs: z.number().int().min(0).max(86_400_000),
  endMs: z.number().int().min(0).max(86_400_000),
  text: z.string().trim().min(1).max(2_000),
});

const correctionSchema = z.object({
  organizationId: z.string().uuid(), projectId: z.string().uuid(), language: z.string().trim().min(2).max(32).default("zh-CN"),
  expectedTranscriptVersion: z.number().int().min(0).optional(), mediaAssetId: z.string().trim().min(1).max(100).optional(),
  segments: z.array(segmentSchema).min(1).max(5_000), reanalyze: z.boolean().default(false), analysisProfile: z.unknown().optional(), transcriptReviewEnabled: z.boolean().optional(), visualAnalysisMode: z.enum(["hybrid", "vision_only"]).optional(), visualSamplingLevel: z.enum(["quick", "balanced", "detailed"]).optional(), executionMode: z.enum(["serial", "controlled_parallel"]).optional(), collectionMode: z.enum(["anonymous", "cookie"]).optional(),
});


export async function POST(request: Request, context: { params: Promise<{ videoId: string }> }) {
  const identity = await readRequestIdentity(request);
  if (!identity) return apiError("AUTH_REQUIRED", "请登录后再校正转写。", 401);
  try {
    const parsed = correctionSchema.safeParse(await request.json());
    if (!parsed.success) return apiError("INVALID_TRANSCRIPT", "转写片段格式无效，单段不能超过 2000 字。", 400);
    const { organizationId, projectId, language, segments, reanalyze, analysisProfile: requestedAnalysisProfile, transcriptReviewEnabled: requestedTranscriptReview, visualAnalysisMode: requestedVisualMode, visualSamplingLevel: requestedSamplingLevel, executionMode: requestedExecutionMode, collectionMode: requestedCollectionMode } = parsed.data;
    for (let index = 0; index < segments.length; index += 1) {
      const current = segments[index]; const previous = segments[index - 1];
      if (current.endMs < current.startMs || (previous && current.startMs < previous.startMs)) return apiError("INVALID_TIMELINE", "转写时间轴必须按开始时间排列，结束时间不能早于开始时间。", 400);
    }
    const fullText = segments.map((segment) => segment.text).join("\n"); const segmentsJson = JSON.stringify(segments.map((segment) => ({ start_ms: segment.startMs, end_ms: segment.endMs, text: segment.text, confidence: null })));
    if (fullText.length > 1_000_000 || segmentsJson.length > 1_000_000) return apiError("TRANSCRIPT_TOO_LARGE", "校正后的转写内容体积过大。", 413);
    const { videoId } = await context.params; const access = await getProjectAccess(identity.authSubject, organizationId, projectId);
    if (!access || !canWriteProjectAccess(access)) return apiError("WRITE_ACCESS_REQUIRED", "当前角色不能修改视频转写。", 403);
    const user = await ensureUser(identity); const db = getD1(); const video = await db.prepare("SELECT id, source_type, source_url, media_asset_id FROM videos WHERE id = ? AND organization_id = ? AND project_id = ? AND deleted_at IS NULL").bind(videoId, organizationId, projectId).first<{ id: string; source_type: "url" | "upload"; source_url: string | null; media_asset_id: string | null }>();
    if (!video) return apiError("VIDEO_NOT_FOUND", "视频不存在或不属于当前项目。", 404);
    const selectedArchiveId = reanalyze ? parsed.data.mediaAssetId : undefined;
    const scope = { organizationId, projectId, userId: user.id };
    const activeJobSql = `SELECT id FROM analysis_jobs WHERE organization_id = ? AND project_id = ? AND video_id = ? AND status IN (${activeStatuses.map(() => "?").join(",")})`;
    const activeBindings = [organizationId, projectId, videoId, ...activeStatuses];
    const archiveSql = `SELECT r2_key,size_bytes FROM media_assets WHERE id=? AND organization_id=? AND project_id=? AND video_id=?
      AND kind IN ('source_video','source_audio') AND status='active'`;
    if (reanalyze) {
      const quota = await checkOrganizationQuota(organizationId, user.id, "analyses");
      if (!quota.allowed) return apiError("ANALYSIS_QUOTA_EXCEEDED", `本月分析任务额度已用完（${quota.current}/${quota.limit}）。`, 429);
      const active = await db.prepare(activeJobSql).bind(...activeBindings).first();
      if (active) return apiError("ANALYSIS_ALREADY_RUNNING", "当前视频已有分析任务正在运行，请等待完成后再重新分析。", 409);
    }
    const now = new Date().toISOString(); const transcriptId = crypto.randomUUID(); const latest = await db.prepare("SELECT COALESCE(MAX(version), 0) AS value FROM video_transcripts WHERE organization_id = ? AND project_id = ? AND video_id = ?").bind(organizationId, projectId, videoId).first<{ value: number }>(); const version = (latest?.value ?? 0) + 1;
    const versionConflict = () => apiError("TRANSCRIPT_VERSION_CHANGED", "口播稿已有新版本。请保留本次编辑，刷新后核对最新稿。", 409);
    if (parsed.data.expectedTranscriptVersion !== undefined && parsed.data.expectedTranscriptVersion !== version - 1) return versionConflict();
    const archiveBindings = selectedArchiveId ? [selectedArchiveId, organizationId, projectId, videoId] : [];
    if (selectedArchiveId) {
      const asset = await db.prepare(archiveSql).bind(...archiveBindings).first<{ r2_key: string; size_bytes: number }>();
      const object = asset && (await getMediaBucket().head(asset.r2_key) ?? await getLegacyMediaBucket()?.head(asset.r2_key));
      if (!asset || !object || object.size <= 0 || object.size !== asset.size_bytes) return apiError("SOURCE_UNAVAILABLE", "所选版本的原片已不可用，请重新核对素材。", 409);
    }
    // Every dependent write in the batch is gated by this exact correction.
    const saved = "EXISTS (SELECT 1 FROM video_transcripts WHERE id=?)";
    const statements = [
      db.prepare(`INSERT INTO video_transcripts (id, organization_id, project_id, video_id, version, language, source, full_text, segments_json, confidence, created_by, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, 'manual', ?, ?, NULL, ?, ?, ? FROM videos v
        WHERE v.id=? AND v.organization_id=? AND v.project_id=? AND v.deleted_at IS NULL
          AND ${projectWriteAccessCondition}
          AND (SELECT COALESCE(MAX(t.version),0) FROM video_transcripts t WHERE t.video_id=v.id AND t.organization_id=v.organization_id AND t.project_id=v.project_id)=?
          ${selectedArchiveId ? `AND EXISTS (${archiveSql})` : ""}
          ${reanalyze ? `AND NOT EXISTS (${activeJobSql})` : ""}`)
        .bind(transcriptId, organizationId, projectId, videoId, version, language, fullText, segmentsJson, user.id, now, now, videoId, organizationId, projectId, ...projectWriteAccessBindings(scope), version - 1, ...archiveBindings, ...(reanalyze ? activeBindings : [])),
      db.prepare(`INSERT INTO audit_logs (id, organization_id, project_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) SELECT ?, ?, ?, ?, 'video.transcript_corrected', 'video_transcript', ?, ?, ? WHERE ${saved}`).bind(crypto.randomUUID(), organizationId, projectId, user.id, transcriptId, JSON.stringify({ videoId, version, segmentCount: segments.length, reanalyze }), now, transcriptId),
    ];
    let job: Record<string, unknown> | null = null;
    if (reanalyze) {
      const sourceType = selectedArchiveId ? "upload" : video.source_type;
      const sourceRef = selectedArchiveId ?? (sourceType === "upload" ? video.media_asset_id : video.source_url);
      if (!sourceRef) return apiError("SOURCE_UNAVAILABLE", "原始媒体来源不存在，无法重新分析。", 409);
      const previousJob = await db.prepare("SELECT analysis_profile, transcript_review_enabled, visual_analysis_mode, visual_sampling_level, execution_mode, collection_mode FROM analysis_jobs WHERE organization_id = ? AND project_id = ? AND video_id = ? AND idempotency_key NOT LIKE 'transcript:%' ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(organizationId, projectId, videoId).first<{ analysis_profile: string; transcript_review_enabled: number; visual_analysis_mode: string; visual_sampling_level: string | null; execution_mode: string; collection_mode: string }>();
      const analysisProfile = normalizeAnalysisProfile(requestedAnalysisProfile ?? previousJob?.analysis_profile);
      const transcriptReviewEnabled = requestedTranscriptReview ?? (previousJob?.transcript_review_enabled !== 0);
      const collectionMode = sourceType === "url" ? normalizeAnalysisCollectionMode(requestedCollectionMode ?? previousJob?.collection_mode) : "anonymous";
      const executionMode = normalizeNewAnalysisExecutionMode(requestedExecutionMode ?? previousJob?.execution_mode);
      const visualSamplingLevel = normalizeVisualSamplingLevel(requestedSamplingLevel ?? previousJob?.visual_sampling_level);
      const visualAnalysisMode = normalizeNewVisualAnalysisMode(requestedVisualMode ?? previousJob?.visual_analysis_mode);
      if (visualAnalysisMode === "vision_only" || collectionMode === "cookie") {
        const readiness = analyzerReadinessError(await readAnalyzerReadiness(organizationId, false, collectionMode === "cookie"), collectionMode === "cookie", false, visualAnalysisMode);
        if (readiness) return apiError(readiness.code, readiness.message, 503);
      }
      const jobId = crypto.randomUUID();
      statements.push(
        db.prepare(`INSERT INTO analysis_jobs (id, organization_id, project_id, video_id, input_transcript_id, source_type, source_ref, idempotency_key, status, analysis_profile, transcript_review_enabled, visual_analysis_mode, visual_sampling_level, execution_mode, collection_mode, progress, current_stage, retry_count, created_by, updated_by, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, 0, '等待使用人工校正版重新分析', 0, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ${saved}`)
          .bind(jobId, organizationId, projectId, videoId, transcriptId, sourceType, sourceRef, selectedArchiveId ? `manual:archive:${transcriptId}` : `manual:${transcriptId}`, analysisProfile, transcriptReviewEnabled ? 1 : 0, visualAnalysisMode, visualSamplingLevel, executionMode, collectionMode, user.id, user.id, transcriptId),
        db.prepare(`INSERT INTO audit_logs (id, organization_id, project_id, actor_user_id, action, target_type, target_id, metadata_json, created_at) SELECT ?, ?, ?, ?, 'analysis_job.manual_reanalysis_created', 'analysis_job', ?, ?, ? WHERE ${saved}`).bind(crypto.randomUUID(), organizationId, projectId, user.id, jobId, JSON.stringify({ videoId, transcriptId, transcriptVersion: version, analysisProfile, visualAnalysisMode, visualSamplingLevel, executionMode, collectionMode }), now, transcriptId),
      );
      job = { id: jobId, video_id: videoId, status: "pending", analysis_profile: analysisProfile, visual_analysis_mode: visualAnalysisMode, visual_sampling_level: visualSamplingLevel, execution_mode: executionMode, collection_mode: collectionMode, transcript_review_enabled: transcriptReviewEnabled, progress: 0, current_stage: "等待使用人工校正版重新分析", retry_count: 0, created_at: now, updated_at: now };
    }
    if ((await readRequestIdentity(request))?.authSubject !== identity.authSubject) throw new ProjectWriteAccessChangedError();
    const result = await db.batch(statements);
    if (!result[0].meta.changes) {
      await assertProjectWriteAccess(db, scope);
      if (reanalyze && await db.prepare(activeJobSql).bind(...activeBindings).first()) return apiError("ANALYSIS_ALREADY_RUNNING", "当前视频已有分析任务正在运行。", 409);
      if (selectedArchiveId && !await db.prepare(archiveSql).bind(...archiveBindings).first()) return apiError("SOURCE_UNAVAILABLE", "所选版本的原片已不可用。", 409);
      return versionConflict();
    }
    return Response.json({ transcript: { id: transcriptId, version, language, source: "manual", full_text: fullText, segments, confidence: null, created_at: now, updated_at: now }, job }, { status: 201 });
  } catch (error) { return error instanceof ProjectWriteAccessChangedError ? apiError(error.code, "当前登录或项目权限已改变，校正未保存。", 403) : errorResponse(error); }
}
