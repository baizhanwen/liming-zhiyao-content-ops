import { publicationCreditSql } from "./publication-credit";
import { analysisWorkKindSql } from "./analysis-work-kind";
import { publicPlatformWorkSql } from "./performance-visibility.ts";
import { z } from "zod";
import { metricUtcSql, metricOrderSql } from "./metric-time";

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

export const createEmployeeWorkReportSchema = z.object({
  organizationId: z.string().min(1),
  projectId: z.string().min(1),
  employeeUserId: z.string().min(1),
  reportType: z.enum(["weekly", "monthly", "custom"]),
  periodStart: z.string().regex(isoDate, "开始日期无效。"),
  periodEnd: z.string().regex(isoDate, "结束日期无效。"),
  title: z.string().trim().max(200).optional(),
}).refine((value) => value.periodStart <= value.periodEnd, { path: ["periodEnd"], message: "结束日期不能早于开始日期。" });

type AnalysisRow = { job_id: string; video_id: string | null; title: string | null; source_ref: string; status: string; created_at: string; completed_at: string | null };
type ContentRow = { content_item_id: string; title: string; status: string; created_at: string; version_count: number; last_version_at: string | null };
type CountRow = { count: number };
type WorkRow = { work_id: string; content_item_id: string | null; owner_user_id: string | null; title: string; published_at: string; video_id: string | null; views: number; likes: number; shares: number; comments: number; saves: number; follower_delta: number; time_aliases?: number };

export type EmployeeWorkReportSnapshot = {
  details?: { analyses: { shown: number; total: number }; content: { shown: number; total: number } };
  employee: { id: string; name: string };
  period: { start: string; end: string };
  summary: {
    analysesStarted: number; analysesCompleted: number; analysesFailed: number;
    analysesPartial?: number; transcriptsCompleted?: number; reanalysesCompleted?: number;
    contentOwned: number; versionsCreated: number; reviewsCompleted: number; publishingActions: number;
    attributedPublishedWorks: number; highPerformingWorks: number; viralWorks: number;
  };
  summaryText: string;
  analyses: Array<{ jobId: string; videoId: string | null; title: string; status: string; startedAt: string; completedAt: string | null }>;
  content: Array<{ contentItemId: string; title: string; status: string; createdAt: string; versionsCreated: number; lastVersionAt: string | null }>;
  outcomes: Array<{ workId: string; contentItemId: string; title: string; publishedAt: string; videoId: string | null; views: number; interactions: number; engagementRate: number; followerDelta: number; label: "viral" | "high" | "regular" | "insufficient"; reason: string }>;
  benchmark: { cohortSize: number; minimumHighSample: number; minimumViralSample: number; p80Views: number | null; p90Views: number | null; medianEngagementRate: number | null; p75EngagementRate: number | null; rule: string };
  attribution: { unmatchedPublishedWorks: number; note: string };
};

function percentile(values: number[], ratio: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * ratio;
  const lower = Math.floor(position); const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function numberValue(value: unknown) { const parsed = Number(value ?? 0); return Number.isFinite(parsed) ? parsed : 0; }

export async function loadEmployeeWorkReport(db: D1Database, input: { organizationId: string; projectId: string; employeeUserId: string; employeeName: string; periodStart: string; periodEnd: string }): Promise<EmployeeWorkReportSnapshot> {
  const { organizationId, projectId, employeeUserId, employeeName, periodStart, periodEnd } = input;
  const analysesResult = await db.prepare(`
    SELECT aj.id AS job_id, aj.video_id, v.title, aj.source_ref, aj.status, aj.created_at, aj.completed_at
    FROM analysis_jobs aj LEFT JOIN videos v ON v.id = aj.video_id AND v.organization_id=aj.organization_id AND v.project_id=aj.project_id
    WHERE aj.organization_id = ? AND aj.project_id = ? AND aj.created_by = ?
      AND (substr(aj.created_at, 1, 10) BETWEEN ? AND ? OR substr(aj.completed_at, 1, 10) BETWEEN ? AND ?)
      AND ${analysisWorkKindSql("aj")} = 'analysis'
    ORDER BY COALESCE(aj.completed_at, aj.created_at) DESC, aj.id LIMIT 100
  `).bind(organizationId, projectId, employeeUserId, periodStart, periodEnd, periodStart, periodEnd).all<AnalysisRow>();

  const contentResult = await db.prepare(`
    SELECT ci.id AS content_item_id, ci.title, ci.status, ci.created_at,
      COUNT(ev.id) AS version_count, MAX(ev.created_at) AS last_version_at
    FROM content_items ci
    LEFT JOIN content_versions ev ON ev.content_item_id = ci.id AND ev.organization_id=ci.organization_id AND ev.project_id=ci.project_id AND ev.created_by = ? AND substr(ev.created_at, 1, 10) BETWEEN ? AND ?
    WHERE ci.organization_id = ? AND ci.project_id = ? AND ci.deleted_at IS NULL
      AND COALESCE(ci.assignee_user_id, ci.created_by) = ?
      AND (substr(ci.created_at, 1, 10) BETWEEN ? AND ? OR ev.id IS NOT NULL)
    GROUP BY ci.id ORDER BY COALESCE(MAX(ev.created_at), ci.created_at) DESC LIMIT 100
  `).bind(employeeUserId, periodStart, periodEnd, organizationId, projectId, employeeUserId, periodStart, periodEnd).all<ContentRow>();

  const [analysisTotals, contentTotals] = await Promise.all([
    db.prepare(`WITH jobs AS (
        SELECT aj.status, ${analysisWorkKindSql("aj")} AS kind,
          substr(aj.created_at,1,10) BETWEEN ? AND ? AS started,
          substr(COALESCE(aj.completed_at,aj.created_at),1,10) BETWEEN ? AND ? AS finished
        FROM analysis_jobs aj WHERE aj.organization_id=? AND aj.project_id=? AND aj.created_by=?
      ) SELECT COUNT(*) FILTER (WHERE kind='analysis' AND started) AS count,
        COUNT(*) FILTER (WHERE kind='analysis' AND (started OR finished)) AS detailCount,
        COUNT(*) FILTER (WHERE kind='analysis' AND finished AND status='completed') AS completed,
        COUNT(*) FILTER (WHERE kind='analysis' AND finished AND status='partial') AS partial,
        COUNT(*) FILTER (WHERE kind='analysis' AND finished AND status IN ('failed','cancelled')) AS failed,
        COUNT(*) FILTER (WHERE kind='transcript' AND finished AND status='completed') AS transcripts,
        COUNT(*) FILTER (WHERE kind='reanalysis' AND finished AND status='completed') AS reanalyses
      FROM jobs`)
      .bind(periodStart, periodEnd, periodStart, periodEnd, organizationId, projectId, employeeUserId)
      .first<{ count: number; detailCount: number; completed: number; partial: number; failed: number; transcripts: number; reanalyses: number }>(),
    db.prepare(`SELECT COUNT(*) AS count FROM content_items ci WHERE ci.organization_id=? AND ci.project_id=? AND ci.deleted_at IS NULL
      AND COALESCE(ci.assignee_user_id,ci.created_by)=? AND (substr(ci.created_at,1,10) BETWEEN ? AND ? OR EXISTS(
        SELECT 1 FROM content_versions ev WHERE ev.content_item_id=ci.id AND ev.organization_id=ci.organization_id AND ev.project_id=ci.project_id
          AND ev.created_by=? AND substr(ev.created_at,1,10) BETWEEN ? AND ?))`)
      .bind(organizationId,projectId,employeeUserId,periodStart,periodEnd,employeeUserId,periodStart,periodEnd).first<CountRow>(),
  ]);

  const versions = await db.prepare("SELECT COUNT(*) AS count FROM content_versions WHERE organization_id = ? AND project_id = ? AND created_by = ? AND substr(created_at, 1, 10) BETWEEN ? AND ?").bind(organizationId, projectId, employeeUserId, periodStart, periodEnd).first<CountRow>();
  const reviews = await db.prepare("SELECT COUNT(*) AS count FROM content_reviews WHERE organization_id = ? AND project_id = ? AND decided_by = ? AND decision IN ('approved', 'changes_requested') AND decided_at IS NOT NULL AND substr(decided_at, 1, 10) BETWEEN ? AND ?").bind(organizationId, projectId, employeeUserId, periodStart, periodEnd).first<CountRow>();
  const publications = await db.prepare(`SELECT COUNT(*) AS count FROM (${publicationCreditSql})
    WHERE organization_id = ? AND project_id = ? AND publisher = ? AND substr(credited_at, 1, 10) BETWEEN ? AND ?`)
    .bind(organizationId, projectId, employeeUserId, periodStart, periodEnd).first<CountRow>();

  const worksResult = await db.prepare(`
    WITH stamps AS (
      SELECT pms.*, ${metricOrderSql("pms.as_of_at")} AS instant
      FROM platform_metric_snapshots pms
      INNER JOIN platform_metric_import_batches batch ON batch.id=pms.import_batch_id AND batch.organization_id=pms.organization_id AND batch.project_id=pms.project_id AND batch.status='completed'
      WHERE pms.organization_id = ? AND pms.project_id = ? AND substr(${metricUtcSql("pms.as_of_at")},1,10)<=?
    ), latest AS (
      SELECT stamps.*, ROW_NUMBER() OVER(PARTITION BY work_id ORDER BY instant DESC,created_at,id) AS rank,
        COUNT(*) OVER(PARTITION BY work_id,instant) AS time_aliases FROM stamps WHERE instant IS NOT NULL
    )
    SELECT pw.id AS work_id, ci.id AS content_item_id, COALESCE(ci.assignee_user_id, ci.created_by) AS owner_user_id, pw.title, ${metricUtcSql("pw.published_at")} AS published_at, pw.video_id,
      pms.views, pms.likes, pms.shares, pms.comments, pms.saves, pms.follower_delta, pms.time_aliases
    FROM platform_works pw
    INNER JOIN latest pms ON pms.work_id=pw.id AND pms.rank=1
    LEFT JOIN content_items ci ON ci.id = pw.content_item_id AND ci.organization_id=pw.organization_id AND ci.project_id=pw.project_id AND ci.deleted_at IS NULL
    WHERE pw.organization_id = ? AND pw.project_id = ? AND substr(${metricUtcSql("pw.published_at")}, 1, 10) BETWEEN ? AND ? AND ${publicPlatformWorkSql("pw")}
    ORDER BY pms.views DESC
  `).bind(organizationId, projectId, periodEnd, organizationId, projectId, periodStart, periodEnd).all<WorkRow>();

  const allWorks = worksResult.results.map((row) => {
    const interactions = numberValue(row.likes) + numberValue(row.shares) + numberValue(row.comments) + numberValue(row.saves);
    const views = numberValue(row.views);
    return { ...row, views, interactions, engagementRate: views > 0 ? interactions / views : 0 };
  });
  // SQL returns descending views. A tie that crosses the last qualifying
  // position must not promote the entire tied group or award an arbitrary ID.
  const works = allWorks.filter(work => work.views > 0);
  const outsideTopTen = works[Math.ceil(works.length / 10)]?.views ?? 0;
  const outsideTopTwenty = works[Math.ceil(works.length / 5)]?.views ?? 0;
  const p80Views = percentile(works.map((work) => work.views), .8);
  const p90Views = percentile(works.map((work) => work.views), .9);
  const medianEngagementRate = percentile(works.map((work) => work.engagementRate), .5);
  const p75EngagementRate = percentile(works.map((work) => work.engagementRate), .75);
  const ownedWorks = allWorks.filter((work) => work.content_item_id && work.owner_user_id === employeeUserId);
  const outcomes = ownedWorks.map((work) => {
    let label: "viral" | "high" | "regular" | "insufficient" = works.length < 5 || work.views <= 0 ? "insufficient" : "regular";
    if (work.interactions > 0 && works.length >= 10 && work.views > outsideTopTen &&
        p90Views !== null && p75EngagementRate !== null && work.views >= p90Views && work.engagementRate >= p75EngagementRate) label = "viral";
    else if (work.interactions > 0 && works.length >= 5 && work.views > outsideTopTwenty &&
        p80Views !== null && medianEngagementRate !== null && work.views >= p80Views && work.engagementRate >= medianEngagementRate) label = "high";
    const reason = label === "viral" ? "播放进入本期前10%，且互动率不低于前25%门槛。"
      : label === "high" ? "播放进入本期前20%，且互动率不低于中位数。"
      : work.views <= 0 ? "暂无有效播放，暂不做高表现判定。"
      : label === "insufficient" ? `本期仅 ${works.length} 条可比作品，暂不做高表现判定。`
      : "未同时达到播放排名与互动门槛，跨越排名边界的并列作品不计入该档。";
    return { workId: work.work_id, contentItemId: work.content_item_id!, title: work.title, publishedAt: work.published_at, videoId: work.video_id, views: work.views, interactions: work.interactions, engagementRate: work.engagementRate, followerDelta: numberValue(work.follower_delta), label, reason };
  });
  const analyses = analysesResult.results;
  const highCount = outcomes.filter((item) => item.label === "high").length;
  const viralCount = outcomes.filter((item) => item.label === "viral").length;
  const summary = {
    analysesStarted: numberValue(analysisTotals?.count),
    analysesCompleted: numberValue(analysisTotals?.completed),
    analysesFailed: numberValue(analysisTotals?.failed),
    analysesPartial: numberValue(analysisTotals?.partial),
    transcriptsCompleted: numberValue(analysisTotals?.transcripts),
    reanalysesCompleted: numberValue(analysisTotals?.reanalyses),
    contentOwned: numberValue(contentTotals?.count),
    versionsCreated: numberValue(versions?.count),
    reviewsCompleted: numberValue(reviews?.count),
    publishingActions: numberValue(publications?.count),
    attributedPublishedWorks: outcomes.length,
    highPerformingWorks: highCount,
    viralWorks: viralCount,
  };
  return {
    details: { analyses: { shown: analyses.length, total: numberValue(analysisTotals?.detailCount) }, content: { shown: contentResult.results.length, total: summary.contentOwned } },
    employee: { id: employeeUserId, name: employeeName }, period: { start: periodStart, end: periodEnd }, summary,
    summaryText: `${employeeName}本期发起 ${summary.analysesStarted} 个首次分析任务，本期完成 ${summary.analysesCompleted} 个，${summary.analysesPartial} 个仅部分完成。另完成 ${summary.transcriptsCompleted} 次口播提取和 ${summary.reanalysesCompleted} 次重新分析。主创或负责 ${summary.contentOwned} 个内容任务，产出 ${summary.versionsCreated} 个内容版本。${outcomes.length ? `已归因 ${outcomes.length} 条发布作品，其中 ${highCount} 条达到高表现标准${viralCount ? `、${viralCount} 条达到爆款标准` : ""}。` : "当前还没有可回溯到本人内容任务的发布作品。"}`,
    analyses: analyses.map((item) => ({ jobId: item.job_id, videoId: item.video_id, title: item.title?.trim() || item.source_ref, status: item.status, startedAt: item.created_at, completedAt: item.completed_at })),
    content: contentResult.results.map((item) => ({ contentItemId: item.content_item_id, title: item.title, status: item.status, createdAt: item.created_at, versionsCreated: numberValue(item.version_count), lastVersionAt: item.last_version_at })),
    outcomes,
    benchmark: { cohortSize: works.length, minimumHighSample: 5, minimumViralSample: 10, p80Views, p90Views, medianEngagementRate, p75EngagementRate, rule: "同空间同期仅播放量大于零的作品参与比较，获评作品须有互动。高表现要求至少 5 条样本、播放前 20% 且互动率不低于中位数。爆款要求至少 10 条样本、播放前 10% 且互动率达到前 25% 门槛。播放量并列跨越排名边界时不计入该档。" },
    attribution: { unmatchedPublishedWorks: allWorks.filter((work) => !work.content_item_id).length, note: "分析归发起人，发起量按创建日、完成量按完成日统计。缺少完成时间的历史记录沿用创建日。发布量归首次确认发布的人，缺少发布快照时归最后更新人。口播提取、重新分析和部分完成单列，导入的历史分析不计入。内容归属负责人，未指定时归属创建人。仅已匹配内容任务的作品参与结果归因。" + (works.some(work => (work.time_aliases || 0)>1) ? "历史最新时刻含重复快照，使用首个已保存值，原记录未改，请人工核对。" : "") },
  };
}
