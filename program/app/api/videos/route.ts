import { libraryCoverFields, videoCoverColumns, videoCoverJoin } from "../../../lib/video-cover";
import { taskProgressSnapshot } from "../../../lib/analysis-task-progress";
import { materialAnalysisProjection } from "../../../lib/material-analysis-state";
import { ACTIVE_ANALYSIS_STATUSES_SQL } from "../../../lib/analysis-jobs";
import { canWriteProjectAccess, getD1, getProjectAccess } from "../../../db/runtime";
import { readAnalyzerReadiness } from "../../../lib/analyzer-readiness";
import { apiError, errorResponse } from "../../../lib/api-response";
import { summarizeSegmentProgress } from "../../../lib/analysis-segment-progress";
import { readRequestIdentity } from "../../../lib/request-auth";
import { moduleHasMissingResult } from "../../../lib/analysis-report-availability";
import { reportModuleNames } from "../../../lib/analysis-report-view";
import { VIDEO_PAGE_SIZE } from "../../../lib/video-list-refresh";
import { unifiedModuleKeys } from "../../../lib/unified-report";

const jobColumns = ["id","video_id","status","analysis_profile","visual_analysis_mode","visual_sampling_level","execution_mode","collection_mode","progress","current_stage","error_code","error_message","retry_count","lease_expires_at","checkpoint_stage","checkpoint_updated_at","resume_count","attempt_count","started_at","stage_started_at","last_progress_at","progress_json","last_heartbeat_at","lease_owner","completed_at","created_at","updated_at"].map(name => `analysis_jobs.${name}`).join(",");

// Keep transcripts, frame evidence and per-segment reports inside SQLite.
// The summary parser still validates each retry key and timestamp.
const segmentColumns = `CASE WHEN json_valid(analysis_jobs.checkpoint_json) THEN
  CASE WHEN json_type(analysis_jobs.checkpoint_json,'$.segment_progress.segments')='array' THEN
    json_object('segment_progress', json_object(
      'window_keys', json_extract(analysis_jobs.checkpoint_json,'$.segment_progress.window_keys'),
      'segments', json((SELECT json_group_array(json_object(
        'window_key',json_extract(seg.value,'$.window_key'), 'index',json_extract(seg.value,'$.index'),
        'start_ms',json_extract(seg.value,'$.start_ms'), 'end_ms',json_extract(seg.value,'$.end_ms'),
        'status',json_extract(seg.value,'$.status'), 'attempts',json_extract(seg.value,'$.attempts')
      )) FROM json_each(analysis_jobs.checkpoint_json,'$.segment_progress.segments') seg WHERE seg.type='object'))
    ))
  END END AS segment_json`;

const liveColumns = `${jobColumns}, ${segmentColumns}, analysis_jobs.enqueued_at AS progress_enqueued_at,
  COALESCE(analysis_jobs.enqueued_at,analysis_jobs.created_at) AS enqueued_at`;

const jobScope = `analysis_jobs.organization_id = ? AND (analysis_jobs.project_id = ? OR analysis_jobs.video_id IN (
  SELECT library.source_video_id FROM project_video_references refs
  INNER JOIN video_library_entries library ON library.id = refs.library_entry_id AND library.organization_id = refs.organization_id
  WHERE refs.organization_id = ? AND refs.project_id = ? AND refs.purpose = 'analysis' AND refs.status = 'active'
))`;

function listJob(row: Record<string, unknown>, now: string) {
  const { segment_json, progress_json, lease_owner, progress_enqueued_at, report_modules_json, ...job } = row;
  const task = { ...job, progress_json, lease_owner, enqueued_at: progress_enqueued_at };
  return {
    ...job,
    current_stage: job.status === "cancelled" && (!job.lease_expires_at || String(job.lease_expires_at) <= now) ? "任务已取消" : job.current_stage,
    ...(report_modules_json !== undefined && { missing_report_modules: missingReportModules(report_modules_json) }),
    taskProgress: taskProgressSnapshot(task as Parameters<typeof taskProgressSnapshot>[0], now),
    segment_progress: summarizeSegmentProgress(segment_json),
  };
}

function missingReportModules(projection: unknown) {
  if (typeof projection !== "string") return null;
  const rows: Array<{ key: string; status: string; findingCount: number | null }> = JSON.parse(projection);
  if (rows.length !== unifiedModuleKeys.length) return null;
  const missing: string[] = [];
  for (const key of unifiedModuleKeys) {
    const section = rows.find(row => row.key === key);
    if (!section || !["completed", "failed", "not_acquired", "not_applicable"].includes(section.status)
      || section.findingCount === null) return null;
    if (moduleHasMissingResult(section.status, section.findingCount)) missing.push(reportModuleNames[key]);
  }
  return missing;
}

export async function GET(request: Request) {
  const identity = await readRequestIdentity(request);
  if (!identity) return apiError("AUTH_REQUIRED", "请先登录后再访问视频数据。", 401);
  const url = new URL(request.url);
  const organizationId = url.searchParams.get("organizationId")?.trim() ?? "";
  const projectId = url.searchParams.get("projectId")?.trim() ?? "";
  if (!organizationId || !projectId) return apiError("PROJECT_SCOPE_REQUIRED", "缺少公司或项目范围。", 400);
  try {
    const access = await getProjectAccess(identity.authSubject, organizationId, projectId);
    if (!access) return apiError("ACCESS_DENIED", "无权访问该项目的视频。", 403);
    const db = getD1();
    const queueNow = new Date().toISOString();
    const scope = [organizationId, projectId, organizationId, projectId];
    // Older clients still use the original unpaged list and job history.
    const paged = url.searchParams.has("page");
    const page = paged ? Number(url.searchParams.get("page")) : 1;
    const activeIds = url.searchParams.getAll("activeId");
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * VIDEO_PAGE_SIZE)
      || activeIds.length > VIDEO_PAGE_SIZE || activeIds.some(id => !id || id.length > 128)) {
      return apiError("INVALID_VIDEO_PAGE", "请检查分析记录页码或任务范围。", 400);
    }
    // The worker consumes one host-wide queue. Return aggregate counts only;
    // task details above still obey the caller's project access.
    const readSharedQueue = () => db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN j.status != 'cancelled' AND (j.status = 'pending' OR j.lease_expires_at <= ?) THEN 1 ELSE 0 END), 0) AS waiting_count,
          COALESCE(SUM(CASE WHEN j.status NOT IN ('pending','cancelled') AND j.lease_expires_at > ? THEN 1 ELSE 0 END), 0) AS running_count,
          COALESCE(SUM(CASE WHEN j.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS stopping_count,
          COALESCE(SUM(CASE WHEN COALESCE(j.queue_user_id,j.created_by) = ? THEN 1 ELSE 0 END), 0) AS own_count,
          COUNT(*) AS outstanding_count
        FROM analysis_jobs j
        INNER JOIN videos v ON v.id = j.video_id AND v.organization_id = j.organization_id AND v.project_id = j.project_id AND v.deleted_at IS NULL
        WHERE j.status IN (${ACTIVE_ANALYSIS_STATUSES_SQL}) OR (j.status = 'cancelled' AND j.lease_expires_at > ?)
      `).bind(queueNow, queueNow, access.userId, queueNow).first<{ waiting_count: number; running_count: number; stopping_count: number; own_count: number; outstanding_count: number }>();

    if (paged && activeIds.length) {
      const live = await db.prepare(`
        SELECT ${liveColumns} FROM analysis_jobs
        INNER JOIN videos v ON v.id = analysis_jobs.video_id AND v.organization_id = analysis_jobs.organization_id
          AND v.project_id = analysis_jobs.project_id AND v.deleted_at IS NULL
        WHERE ${jobScope} AND analysis_jobs.status IN (${ACTIVE_ANALYSIS_STATUSES_SQL})
          AND analysis_jobs.id IN (SELECT value FROM json_each(?))
      `).bind(...scope, JSON.stringify(activeIds)).all();
      // On completion, deletion or reference revocation return an authoritative
      // page in this same request. Never trust IDs as proof of project access.
      if (live.results.length === activeIds.length) {
        const queue = await readSharedQueue();
        return Response.json({
          progressOnly: true, checkedAt: queueNow, canWrite: canWriteProjectAccess(access),
          jobs: live.results.map(row => listJob(row, queueNow)),
          queue: { waitingCount: queue?.waiting_count ?? 0, runningCount: queue?.running_count ?? 0,
            stoppingCount: queue?.stopping_count ?? 0, ownCount: queue?.own_count ?? 0, outstandingCount: queue?.outstanding_count ?? 0 },
        }, { headers: { "Cache-Control": "private, no-store" } });
      }
    }

    const limit = paged ? VIDEO_PAGE_SIZE : 100;
    // Sort and limit narrow keys before looking up covers, reports and filenames.
    const videos = await db.prepare(`
      WITH visible AS (
        SELECT v.id, v.created_at, 0 AS is_reference, NULL AS library_entry_id
        FROM videos v WHERE v.organization_id = ? AND v.project_id = ? AND v.deleted_at IS NULL
        UNION ALL
        SELECT v.id, refs.created_at, 1 AS is_reference, library.id AS library_entry_id
        FROM project_video_references refs
        INNER JOIN video_library_entries library ON library.id = refs.library_entry_id AND library.organization_id = refs.organization_id
        INNER JOIN videos v ON v.id = library.source_video_id AND v.organization_id = library.organization_id
        WHERE refs.organization_id = ? AND refs.project_id = ? AND refs.purpose = 'analysis' AND refs.status = 'active'
          AND v.deleted_at IS NULL AND v.project_id <> refs.project_id
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
      )
      SELECT v.id, v.platform, v.source_type, v.source_url, v.title, v.platform_title, v.platform_description,
        v.published_at_source, v.metadata_collected_at, v.published_at, v.duration_sec, v.author_name, v.status,
        v.error_message, visible.created_at, a.filename, a.size_bytes, visible.is_reference, ${videoCoverColumns},
        (SELECT id FROM video_analyses WHERE organization_id=v.organization_id AND video_id=v.id ORDER BY created_at DESC,rowid DESC LIMIT 1) AS analysis_id,
        COALESCE(visible.library_entry_id, (SELECT library.id FROM video_library_entries library
          WHERE library.organization_id = v.organization_id AND library.source_video_id = v.id LIMIT 1)) AS library_entry_id
      FROM visible INNER JOIN videos v ON v.id = visible.id
      LEFT JOIN media_assets a ON a.id = v.media_asset_id
      ${videoCoverJoin}
      ORDER BY visible.created_at DESC, visible.id DESC
    `).bind(...scope, limit + 1, (page - 1) * limit).all();
    const items = videos.results.slice(0, limit);
    const jobFilter = paged ? `SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY video_id ORDER BY created_at DESC, rowid DESC) AS rank
      FROM analysis_jobs WHERE ${jobScope} AND video_id IN (SELECT value FROM json_each(?))
    ) WHERE rank = 1` : `SELECT id FROM analysis_jobs WHERE ${jobScope} ORDER BY created_at DESC, rowid DESC LIMIT 150`;
    const bindings = paged ? [...scope, JSON.stringify(items.map(row => row.id))] : scope;
    const [jobs, readiness, queueStats, sharedQueue] = await Promise.all([
      db.prepare(`
        SELECT ${liveColumns}, ${materialAnalysisProjection("analysis_jobs")},
          (SELECT COUNT(*) FROM analysis_model_calls calls WHERE calls.job_id = analysis_jobs.id) AS model_call_count,
          (SELECT COUNT(*) FROM analysis_model_calls calls WHERE calls.job_id = analysis_jobs.id AND calls.total_tokens IS NULL) AS model_unknown_usage_count,
          CASE WHEN analysis_jobs.status = 'partial' AND latest_analysis.analysis_job_id = analysis_jobs.id
            AND latest_analysis.schema_version IN ('analysis.v11','analysis.v12') AND json_valid(latest_analysis.report_json) THEN (
            SELECT json_group_array(json_object(
              'key', json_extract(section.value,'$.key'), 'status', json_extract(section.value,'$.status'),
              'findingCount', CASE WHEN json_type(section.value,'$.findings') = 'array' THEN json_array_length(section.value,'$.findings') END
            ))
            FROM json_each(latest_analysis.report_json,'$.unified_report.sections') section WHERE section.type = 'object'
          ) END AS report_modules_json
        FROM analysis_jobs
        LEFT JOIN video_analyses latest_analysis ON latest_analysis.id=(SELECT id FROM video_analyses WHERE organization_id=analysis_jobs.organization_id AND video_id=analysis_jobs.video_id ORDER BY created_at DESC,rowid DESC LIMIT 1)
        WHERE analysis_jobs.id IN (${jobFilter}) ORDER BY analysis_jobs.created_at DESC, analysis_jobs.rowid DESC
      `).bind(...bindings).all(),
      readAnalyzerReadiness(organizationId),
      db.prepare(`
        SELECT COUNT(*) AS sample_count,
          CAST(AVG((julianday(completed_at) - julianday(started_at)) * 86400) AS INTEGER) AS average_seconds
        FROM (
          SELECT j.completed_at, (SELECT MIN(e.created_at) FROM analysis_job_events e WHERE e.job_id = j.id AND e.event_type = 'claimed') AS started_at
          FROM analysis_jobs j
          WHERE j.organization_id = ? AND j.project_id = ? AND j.status = 'completed' AND j.completed_at IS NOT NULL
            AND j.attempt_count = 1 AND j.retry_count = 0
          ORDER BY j.completed_at DESC LIMIT 20
        )
        WHERE started_at IS NOT NULL
      `).bind(organizationId, projectId).first<{ sample_count: number; average_seconds: number | null }>(),
      readSharedQueue(),
    ]);
    return Response.json({
      page, hasMore: videos.results.length > limit,
      videos: items.map(row => ({ ...row, ...libraryCoverFields(row, row.library_entry_id, organizationId, projectId) })),
      jobs: jobs.results.map(row => listJob(row, queueNow)), canWrite: canWriteProjectAccess(access),
      queue: { sampleCount: queueStats?.sample_count ?? 0, averageSeconds: queueStats?.average_seconds ?? null, waitingCount: sharedQueue?.waiting_count ?? 0, runningCount: sharedQueue?.running_count ?? 0,
        stoppingCount: sharedQueue?.stopping_count ?? 0, ownCount: sharedQueue?.own_count ?? 0, outstandingCount: sharedQueue?.outstanding_count ?? 0, userLimit: 10, hostLimit: 50, concurrency: 1 },
      service: {
        credentialConfigured: readiness.credentialConfigured,
        modelConfigured: readiness.modelConfigured,
        publicLinkCookieConfigured: readiness.publicLinkCookieConfigured,
        uploadedCookieConfigured: readiness.uploadedCookieConfigured,
        publicLinkAuthenticationMode: readiness.publicLinkAuthenticationMode,
        browserLoginStatus: readiness.browserLoginStatus,
        browserLoginDetected: readiness.browserLoginDetected,
        browserLoginBrowser: readiness.browserLoginBrowser,
        browserLoginCheckedAt: readiness.browserLoginCheckedAt,
        browserLoginMessage: readiness.browserLoginMessage,
        cookieUpdatedAt: readiness.cookieUpdatedAt,
        analyzerOnline: readiness.analyzerOnline,
        lastWorkerHeartbeat: readiness.lastWorkerHeartbeat,
        checkedAt: readiness.checkedAt,
        canManageCookies: canWriteProjectAccess(access),
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return errorResponse(error); }
}
