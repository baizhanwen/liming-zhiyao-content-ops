"use client";
import { readApiError as readError } from "../lib/client-format";
import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { WorkbenchLink as Link } from "./WorkbenchLink";
import { ArrowRight, ChevronDown, CloudUpload, FileVideo, Link2, SlidersHorizontal } from "lucide-react";
import { materialCardState } from "../lib/material-analysis-state";
import { loadClientProjects, rememberCurrentScope, runScopedAction, scopedFetch } from "../lib/client-scope";
import { estimateAnalysisMaximumTokens, estimateUnifiedAnalysisBudget, estimateUnifiedSourceTokens, type AnalysisProfile } from "../lib/analysis-profile";
import { VideoLibraryWorkspace } from "./VideoLibraryWorkspace";
import { useAnalysisProfile } from "./useAnalysisProfile";
import type { VisualAnalysisMode } from "../lib/visual-analysis-mode";
import { VisualAnalysisModeSelect, visualAnalysisModeLabels } from "./VisualAnalysisModeSelect";
import { readVisualSamplingLevel, visualSamplingLevelLabels, type VisualSamplingLevel } from "../lib/visual-sampling-level";
import { VisualSamplingLevelSelect } from "./VisualSamplingLevelSelect";
import { analysisExecutionModeLabels, normalizeAnalysisExecutionMode, type AnalysisExecutionMode } from "../lib/analysis-execution-mode";
import { AnalysisExecutionModeSelect } from "./AnalysisExecutionModeSelect";
import { AnalysisCollectionModeSelect } from "./AnalysisCollectionModeSelect";
import { ANALYSIS_COLLECTION_MODE_LABELS, normalizeAnalysisCollectionMode, type AnalysisCollectionMode } from "../lib/analysis-collection-mode";
import TaskProgress, { initialTaskRefresh, type TaskRefreshState } from "./TaskProgress";
import type { TaskProgressSnapshot } from "../lib/task-progress-view";
import { VIDEO_LIST_REFRESH_MS, videoListParams, watchVisibleRefresh, type VideoListQuery } from "../lib/video-list-refresh";
import { createTaskSnapshotReader } from "../lib/task-snapshot-reader";
import { mediaErrorPresentation } from "../lib/media-error-view";
import { useWorkspaceInitialization } from "./useWorkspaceInitialization";
import { VideoListCover, type VideoPlatformInfo } from "./VideoPlatformMetadata";
import "./analysis-cleanup.css";

type Organization = { id: string; name: string };
type Project = { id: string; name: string };
type UploadEstimate = { name: string; durationSeconds: number | null };
type Video = VideoPlatformInfo & { analysis_id?: string | null; id: string; platform: string; source_type: string; source_url: string | null; title: string | null; status: string; error_message: string | null; created_at: string; filename?: string | null; size_bytes?: number | null; is_reference?: number | boolean };
type Job = Partial<Parameters<typeof materialCardState>[0]> & { missing_report_modules?: string[] | null; model_call_count?: number; model_unknown_usage_count?: number; enqueued_at?: string; id: string; video_id: string; status: string; analysis_profile: string; visual_analysis_mode?: VisualAnalysisMode; visual_sampling_level?: VisualSamplingLevel | null; execution_mode?: AnalysisExecutionMode; collection_mode?: AnalysisCollectionMode; progress: number; current_stage: string | null; error_code: string | null; error_message: string | null; retry_count: number; lease_expires_at: string | null; checkpoint_stage: string | null; checkpoint_updated_at: string | null; resume_count: number; taskProgress?: TaskProgressSnapshot; segment_progress?: { total: number; completed: number; failed: number; inProgress: number; remaining: number; segments: Array<{ windowKey: string; index: number; startMs: number; endMs: number; status: "pending" | "in_progress" | "completed" | "failed"; attempts: number; error: string | null }> } | null; created_at: string; updated_at: string };
type ServiceStatus = { checkedAt: string; credentialConfigured: boolean; modelConfigured: boolean; publicLinkCookieConfigured: boolean; uploadedCookieConfigured: boolean; publicLinkAuthenticationMode: "anonymous" | "browser" | "cookie_file" | "none"; browserLoginStatus: "logged_in" | "not_logged_in" | "unavailable" | "disabled" | "checking" | "unknown"; browserLoginDetected: boolean; browserLoginBrowser: string | null; browserLoginCheckedAt: string | null; browserLoginMessage: string | null; cookieUpdatedAt: string | null; canManageCookies: boolean; analyzerOnline: boolean; lastWorkerHeartbeat: string | null };
type QueueStatus = { sampleCount: number; averageSeconds: number | null; waitingCount: number; runningCount: number; stoppingCount: number; ownCount: number; outstandingCount: number; userLimit: number; hostLimit: number };
type VideoListResponse = { progressOnly?: false; page: number; hasMore: boolean; videos: Video[]; jobs: Job[]; canWrite: boolean; service: ServiceStatus; queue: QueueStatus }
  | { progressOnly: true; checkedAt: string; jobs: Job[]; canWrite: boolean; queue: Partial<QueueStatus> };

const stages = ["媒体入库", "音频处理", "语音转写", "字幕与关键帧", "结构化分析", "生成报告"];
const statusLabels: Record<string, string> = { pending: "等待中", queued: "已排队", downloading: "获取媒体", processing: "处理媒体", transcribing: "语音转写", extracting: "提取画面", analyzing: "结构分析", completed: "已完成", partial: "部分完成", failed: "失败", cancelled: "已取消" };
const resumableCheckpointStages = new Set(["transcript_ready", "evidence_ready", "segment_progress"]);
const activeJobStatuses = new Set(["pending", "queued", "downloading", "processing", "transcribing", "extracting", "analyzing"]);
const profileLabels: Record<string, string> = { standard: "标准模式", max: "最高能力", economy: "历史经济", deep: "历史深度" };
const errorGuidance: Record<string, string> = {
  ANALYZER_CONTROL_UNAVAILABLE: "分析服务暂时无法确认任务执行权，已停止处理。请检查主机服务和网络，再从已有检查点重试。",
  ANALYZER_HEARTBEAT_UNAVAILABLE: "分析服务心跳请求没有取得回执，请检查主机服务后重试。",
  CONTROL_CHECK_TIMEOUT: "分析服务执行权检查请求超时，请检查主机服务后重试。",
  SOURCE_PERSISTENCE_FAILED: "原片已经取得，但保存未完成。请检查主机服务、磁盘和网络后重试。",
  ANALYZER_STAGE_TIMEOUT: "当前阶段超过时限，处理进程已回收。检查主机资源和视频时长后，可从已有检查点重试。",
  ANALYZER_TASK_TIMEOUT: "本条分析超过总时限，后续任务会继续。请检查长视频的处理预算后再重试。",
  ANALYZER_PROCESS_CRASHED: "处理进程异常退出，后续任务会继续。请查看主机内存、磁盘和分析日志。",
  ANALYZER_PROCESS_START_FAILED: "处理进程未能启动，请检查主机分析日志和 Python 依赖。",
  ANALYZER_RECOVERY_EXHAUSTED: "连续三次执行中断，已停止自动恢复。请检查主机和网络后手动重试，已有检查点会保留。",
  ANALYSIS_PARTIAL: "已完成内容会保留。打开报告查看待补部分，可从有效检查点继续。",
  ANALYZER_COOKIE_REQUIRED: "请在视频分析页上传当前公司的抖音 Cookie，再选择 Cookie 采集重试。",
  DOUYIN_COOKIE_EXPIRED: "Cookie 登录状态可能已失效，请重新导出并更新当前公司的 Cookie 后重试。",
  DOUYIN_ACCESS_REJECTED: "请稍后重试。若公开视频仍无法匿名访问，可上传原视频；需要登录或验证码的页面无法自动采集。",
  DOUYIN_BROWSER_UNAVAILABLE: "请运行 tools\\setup-analyzer.bat 安装或修复独立 Chromium 采集环境，然后重启分析服务。",
  DOUYIN_COOKIE_INVALID: "Cookie 文件不可用，请重新导出 Netscape 格式的 cookies.txt 并上传。",
  SOURCE_NETWORK_FAILED: "请检查分析主机网络，稍后重试；无法访问时可直接上传原视频。",
  SOURCE_RATE_LIMITED: "请暂停密集重试，稍后再试；持续出现时联系管理员检查抖音访问状态。",
  SOURCE_UNAVAILABLE: "请确认原链接在浏览器能正常播放，视频可能已删除或被设为不可访问。",
  SOURCE_DOWNLOAD_FAILED: "请确认原视频为可公开访问的单条抖音视频；稍后重试，或直接上传原文件。",
  SOURCE_PUBLISH_FAILED: "采集文件保存失败，请先检查分析主机的磁盘空间、目录权限和本机分析日志；修复后再试，或上传原文件继续。",
  SOURCE_INTERNAL_ERROR: "采集服务出现内部异常，请联系管理员查看本机分析日志；可先上传原文件继续，不必反复更换视频链接。",
  SOURCE_RUNTIME_UNAVAILABLE: "请运行 tools\\setup-analyzer.bat 安装或修复独立 Chromium、Node 和 FFmpeg，然后重启分析服务。",
  MEDIA_PROCESSING_FAILED: "媒体格式处理失败，可重新上传 MP4、MP3 或 WAV 后再试。",
  TRANSCRIPTION_FAILED: "语音转写没有完成，可重试；持续失败时建议先转为清晰音频。",
  VISUAL_EXTRACTION_FAILED: "关键画面提取失败，可重试；纯音频建议直接使用音频上传。",
  MODEL_CONTEXT_LIMIT: "模型上下文仍然不足，建议拆分长视频后分别分析。",
  MODEL_OUTPUT_LIMIT: "报告压缩输出已经启用，请点击“从检查点继续”；不会重新下载或转写。",
  MODEL_OUTPUT_INVALID: "JSON 自动恢复已经启用，请点击“从检查点继续”；不会重新下载或转写。",
  MODEL_RATE_LIMITED: "模型服务正在限流，稍等几分钟后重试即可。",
  MODEL_EVIDENCE_MISMATCH: "引用自动校正已经启用，请点击“从检查点继续”；无需重新下载或转写。",
  MODEL_EVIDENCE_UNAVAILABLE: "没有可追溯的字幕或画面文字，建议上传带清晰语音的视频或音频。",
  MODEL_REQUEST_FAILED: "检查系统设置中的模型名称、地址和密钥后重试。",
  WORKER_PROCESSING_FAILED: "后台处理遇到未知错误，可先重试；再次失败时保留此错误信息。",
};

function visibleJobError(job: Job) {
  if (job.status === "partial" && job.error_code === "ANALYSIS_PARTIAL") return "报告部分完成，打开报告可查看已完成内容和待补模块。";
  if (job.error_code && ["DOUYIN_ACCESS_REJECTED", "DOUYIN_BROWSER_UNAVAILABLE", "DOUYIN_COOKIE_INVALID", "SOURCE_NETWORK_FAILED", "SOURCE_RATE_LIMITED", "SOURCE_UNAVAILABLE"].includes(job.error_code)) return job.error_message;
  if (job.progress === 18 && (job.error_message?.includes("[WinError 2]") || job.error_message?.includes("executable was not found"))) {
    return "分析主机没有找到 FFmpeg/ffprobe 媒体运行时。";
  }
  const mediaFailure = mediaErrorPresentation(job);
  if (mediaFailure) return mediaFailure.message;
  if (job.error_message?.includes("本地浏览器登录态") || job.error_message?.includes("分析主机浏览器登录态")) {
    return "该历史任务使用的主机浏览器登录态不可用，请使用当前匿名采集重试，或上传原视频。";
  }
  if (job.error_message?.includes("Invalid JSON") || job.error_message?.includes("json_invalid") || job.error_message?.includes("validation error for Report")) {
    return "模型返回的报告 JSON 格式不完整。";
  }
  if (job.error_message?.includes("max_tokens") || job.error_message?.includes("output is incomplete")) {
    return "模型报告超过了当前模式的输出长度。";
  }
  if (job.error_message?.includes("model report did not preserve exact source evidence")) {
    return "模型返回的引用格式未通过追溯校验。";
  }
  return job.error_message;
}

function guidanceForJob(job: Job) {
  if (job.progress === 18 && (job.error_message?.includes("[WinError 2]") || job.error_message?.includes("executable was not found"))) {
    return "请在运行局域网服务的主机上双击 tools\\setup-analyzer.bat 修复媒体运行时，重启局域网服务后再点重试。";
  }
  const mediaFailure = mediaErrorPresentation(job);
  if (mediaFailure) return mediaFailure.guidance;
  if (job.error_message?.includes("Invalid JSON") || job.error_message?.includes("json_invalid") || job.error_message?.includes("validation error for Report")) {
    return "JSON 自动恢复已经启用，请点击“从检查点继续”；不会重新下载或转写。";
  }
  if (job.error_message?.includes("max_tokens") || job.error_message?.includes("output is incomplete")) {
    return "报告压缩输出已经启用，请点击“从检查点继续”；不会重新下载或转写。";
  }
  if (job.error_message?.includes("model report did not preserve exact source evidence")) {
    return "引用自动校正已经启用，请点击“从检查点继续”；无需重新下载或转写。";
  }
  return job.error_code ? errorGuidance[job.error_code] || "" : "";
}

function durationLabel(seconds: number) {
  if (seconds < 60) return "不到 1 分钟";
  if (seconds < 3600) return `约 ${Math.max(1, Math.round(seconds / 60))} 分钟`;
  const hours = Math.floor(seconds / 3600); const minutes = Math.round(seconds % 3600 / 60);
  return minutes ? `约 ${hours} 小时 ${minutes} 分钟` : `约 ${hours} 小时`;
}

function queueLabel(job: Job, _jobs: Job[], queue: QueueStatus | null) {
  if (!activeJobStatuses.has(job.status)) return "";
  const expired = Boolean(job.lease_expires_at && job.lease_expires_at <= new Date().toISOString());
  if (job.status === "pending" || expired) {
    const counts = queue ? `：${queue.waitingCount} 个等待，${queue.runningCount} 个处理中` : "";
    const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(job.enqueued_at || job.created_at)) / 60_000));
    return `${expired ? "等待服务恢复 · " : ""}主机共享队列${counts}（包含其他项目） · 入队至今 ${minutes < 1 ? "不足 1" : minutes} 分钟`;
  }
  if (!queue?.averageSeconds || queue.sampleCount < 1) return "主机正在处理此任务";
  return `同项目近期单条处理耗时${durationLabel(queue.averageSeconds)}，排队时间另计`;
}



function readMediaDuration(file: File) {
  return new Promise<number | null>((resolve) => {
    const element = document.createElement(file.type.startsWith("audio/") ? "audio" : "video");
    const objectUrl = URL.createObjectURL(file);
    let settled = false;
    const finish = (duration: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      element.removeAttribute("src");
      element.load();
      URL.revokeObjectURL(objectUrl);
      resolve(duration);
    };
    const timeout = window.setTimeout(() => finish(null), 8_000);
    element.preload = "metadata";
    element.onloadedmetadata = () => finish(Number.isFinite(element.duration) ? element.duration : null);
    element.onerror = () => finish(null);
    element.src = objectUrl;
  });
}

function AnalysisModeControls({ visualAnalysisMode, onVisualMode, visualSamplingLevel, onSamplingLevel, executionMode, onExecutionMode, disabled }: {
  visualAnalysisMode: VisualAnalysisMode; onVisualMode: (value: VisualAnalysisMode) => void;
  visualSamplingLevel: VisualSamplingLevel; onSamplingLevel: (value: VisualSamplingLevel) => void;
  executionMode: AnalysisExecutionMode; onExecutionMode: (value: AnalysisExecutionMode) => void;
  disabled: boolean;
}) {
  return <div className="analysis-mode-controls">
    <VisualAnalysisModeSelect compact value={visualAnalysisMode} onChange={onVisualMode} disabled={disabled} />
    <VisualSamplingLevelSelect compact value={visualSamplingLevel} onChange={onSamplingLevel} disabled={disabled} />
    <AnalysisExecutionModeSelect compact value={executionMode} onChange={onExecutionMode} disabled={disabled} />
  </div>;
}

type InitialScope = { initialOrganizationId?: string; initialProjectId?: string };
function VideoAnalysisWorkspace({ initialOrganizationId = "", initialProjectId = "" }: InitialScope) {
  const [organizations, setOrganizations] = useState<Organization[]>([]); const [organizationId, setOrganizationId] = useState("");
  const [projects, setProjects] = useState<Project[]>([]); const [projectId, setProjectId] = useState("");
  const [videos, setVideos] = useState<Video[]>([]); const [jobs, setJobs] = useState<Job[]>([]); const [canWrite, setCanWrite] = useState(false);
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [submissionKind, setSubmissionKind] = useState<"link" | "upload" | null>(null);
  const submitting = submissionKind !== null;
  const [service, setService] = useState<ServiceStatus | null>(null); const [uploadProgress, setUploadProgress] = useState(""); const [submitMessage, setSubmitMessage] = useState("");
  const [queue, setQueue] = useState<QueueStatus | null>(null);
  const [cookieUpdating, setCookieUpdating] = useState(false); const [cookieDeleting, setCookieDeleting] = useState(false); const [cookieMessage, setCookieMessage] = useState(""); const cookieFileRef = useRef<HTMLInputElement>(null);
  const [jobActionId, setJobActionId] = useState("");
  const [jobFeedback, setJobFeedback] = useState<Record<string, { tone: "pending" | "error"; message: string }>>({});
  const pendingJobActions = useRef(new Set<string>());
  const [analysisProfile, updateAnalysisProfile] = useAnalysisProfile();
  const [visualAnalysisMode, setVisualAnalysisMode] = useState<VisualAnalysisMode>("vision_only");
  const [visualSamplingLevel, setVisualSamplingLevel] = useState<VisualSamplingLevel>("quick");
  const [executionMode, setExecutionMode] = useState<AnalysisExecutionMode>("controlled_parallel");
  const [collectionMode, setCollectionMode] = useState<AnalysisCollectionMode>("anonymous");
  const [retryCollectionModes, setRetryCollectionModes] = useState<Record<string, AnalysisCollectionMode>>({});
  const [transcriptReviewEnabled, setTranscriptReviewEnabled] = useState(false);
  const [uploadEstimates, setUploadEstimates] = useState<UploadEstimate[]>([]);
  const [inspectingFiles, setInspectingFiles] = useState(false);
  const uploadSelectionVersion = useRef(0);
  const [taskConnection, setTaskConnection] = useState<TaskRefreshState>({ ...initialTaskRefresh });
  const [taskSnapshotTimes, setTaskSnapshotTimes] = useState<Record<string, number>>({});
  const [pagination, setPagination] = useState({ page: 1, hasMore: false });
  const taskReader = useRef<{ key: string; state: { page: number; lastFullAt: number; activeIds: string[] };
    reader: ReturnType<typeof createTaskSnapshotReader<VideoListResponse, VideoListQuery>> } | null>(null);
  const projectLoadSequence = useRef(0);
  const requestedTaskScope = useRef({ organizationId: "", projectId: "" });

  const clearTaskScope = useCallback(() => {
    taskReader.current?.reader.dispose(); taskReader.current = null;
    uploadSelectionVersion.current += 1;
    setUploadEstimates([]); setInspectingFiles(false); setUploadProgress(""); setSubmitMessage("");
    setPagination({ page: 1, hasMore: false });
    setVideos([]); setJobs([]); setService(null); setQueue(null); setCanWrite(false);
    setJobFeedback({}); setRetryCollectionModes({}); setCookieMessage(""); setCookieUpdating(false); setCookieDeleting(false);
    setTaskConnection({ ...initialTaskRefresh }); setTaskSnapshotTimes({});
  }, []);

  const loadVideos = useCallback(async (orgId: string, projId: string, query?: VideoListQuery) => {
    if (requestedTaskScope.current.organizationId !== orgId || requestedTaskScope.current.projectId !== projId) return;
    if (!orgId || !projId) { clearTaskScope(); return; }
    const key = `${orgId}:${projId}`;
    if (taskReader.current?.key !== key) {
      clearTaskScope();
      const state = { page: 1, lastFullAt: 0, activeIds: [] as string[] };
      const reader = createTaskSnapshotReader<VideoListResponse, VideoListQuery>({
        read: async (signal, options) => {
          const params = videoListParams(orgId, projId, state, options);
          const response = await scopedFetch(`/api/videos?${params}`, { signal, cache: "no-store" }, { organizationId: orgId, projectId: projId });
          if (!response.ok) throw new Error(await readError(response));
          return await response.json() as VideoListResponse;
        },
        onData: (body, receivedAt) => {
          setCanWrite(body.canWrite);
          const times = Object.fromEntries(body.jobs.map(job => [job.id, receivedAt]));
          if (body.progressOnly) {
            const updates = new Map(body.jobs.map(job => [job.id, job]));
            setJobs(current => current.map(job => updates.has(job.id) ? { ...job, ...updates.get(job.id) } : job));
            setTaskSnapshotTimes(current => ({ ...current, ...times }));
            setQueue(current => current && { ...current, ...body.queue });
            setService(current => current && { ...current, canManageCookies: body.canWrite });
            return;
          }
          state.page = body.page ?? 1;
          state.lastFullAt = receivedAt;
          state.activeIds = body.jobs.filter(job => activeJobStatuses.has(job.status)).map(job => job.id);
          setPagination({ page: state.page, hasMore: Boolean(body.hasMore) });
          setVideos(body.videos); setJobs(body.jobs); setService(body.service); setQueue(body.queue);
          setTaskSnapshotTimes(times);
        },
        onConnection: setTaskConnection,
      });
      taskReader.current = { key, state, reader };
    }
    await taskReader.current.reader.refresh(query);
  }, [clearTaskScope]);

  const loadProjects = useCallback(async (orgId: string, preferred = "") => {
    const sequence = ++projectLoadSequence.current;
    requestedTaskScope.current = { organizationId: orgId, projectId: "" };
    clearTaskScope(); setProjectId("");
    const body = await loadClientProjects<Project>(orgId, preferred);
    if (sequence !== projectLoadSequence.current) return;
    setProjects(body.projects); const first = body.selected; setProjectId(first); requestedTaskScope.current = { organizationId: orgId, projectId: first }; rememberCurrentScope(orgId, first); await loadVideos(orgId, first);
  }, [loadVideos, clearTaskScope]);

  useWorkspaceInitialization({ initialOrganizationId, initialProjectId, setOrganizations, setOrganizationId, loadProjects, setError, setLoading });
  const liveUpdates = jobs.some(job => activeJobStatuses.has(job.status)) || Boolean(taskConnection.error);
  useEffect(() => {
    if (!organizationId || !projectId) return;
    return watchVisibleRefresh(document, tick => {
      const timer = window.setInterval(tick, liveUpdates ? 4_000 : VIDEO_LIST_REFRESH_MS);
      return () => window.clearInterval(timer);
    }, query => { void loadVideos(organizationId, projectId, query).catch(() => undefined); });
  }, [loadVideos, organizationId, projectId, liveUpdates]);
  useEffect(() => () => { projectLoadSequence.current += 1; taskReader.current?.reader.dispose(); taskReader.current = null; }, []);

  function appendCreated(body: { video: Video; job: Job }) {
    if (taskReader.current) {
      taskReader.current.state.page = 1;
      taskReader.current.state.lastFullAt = 0;
    }
    setVideos((current) => [body.video, ...current.filter((video) => video.id !== body.video.id)]);
    setJobs((current) => [body.job, ...current.filter((job) => job.video_id !== body.video.id)]);
    setTaskSnapshotTimes((current) => ({ ...current, [body.job.id]: Date.now() }));
  }

  async function submitUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmissionKind("link"); setError(""); setSubmitMessage(""); const formElement = event.currentTarget; const form = new FormData(formElement);
    const requestedScope = taskReader.current;
    try {
      const response = await scopedFetch("/api/videos/from-url", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ organizationId, projectId, url: form.get("url"), title: form.get("title"), analysisProfile, transcriptReviewEnabled, visualAnalysisMode, visualSamplingLevel, executionMode, collectionMode }) });
      if (taskReader.current !== requestedScope) return;
      if (!response.ok) { setError(await readError(response)); return; }
      const body = await response.json() as { video: Video; job: Job; reused?: boolean };
      if (taskReader.current !== requestedScope) return;
      requestedScope?.reader.invalidate(); appendCreated(body); formElement.reset(); setTranscriptReviewEnabled(false);
      void loadVideos(organizationId, projectId).catch(() => undefined);
      setSubmitMessage(body.reused ? "该视频已有分析记录，已直接复用到当前项目。" : "已加入主机共享队列，将逐条处理。页面会自动更新进度，完成后可直接查看结果。");
    } catch (reason) { if (taskReader.current === requestedScope) setError(reason instanceof Error ? reason.message : "链接入库失败，请稍后重试。"); }
    finally { setSubmissionKind(null); }
  }

  async function updateDouyinCookies(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget; const file = input.files?.[0]; if (!file) return;
    const requestedScope = taskReader.current;
    setCookieUpdating(true); setCookieMessage(""); setError("");
    try {
      if (file.size > 1024 * 1024) throw new Error("Cookie 文件不能超过 1 MB。");
      const form = new FormData(); form.set("file", file);
      const response = await scopedFetch("/api/analyzer/cookies", { method: "POST", headers: { "x-organization-id": organizationId, "x-project-id": projectId }, body: form });
      if (taskReader.current !== requestedScope) return;
      if (!response.ok) throw new Error(await readError(response));
      const body = await response.json() as { configured: boolean; updatedAt: string; cookieCount: number };
      if (taskReader.current !== requestedScope) return;
      setService((current) => current ? { ...current, uploadedCookieConfigured: true, cookieUpdatedAt: body.updatedAt } : current);
      setCookieMessage(`Cookie 已更新，共导入 ${body.cookieCount} 条抖音记录。请删除下载目录中的原始 cookies.txt。`);
    } catch (reason) { if (taskReader.current === requestedScope) setError(reason instanceof Error ? reason.message : "Cookie 更新失败，请重新导出后再试。"); }
    finally { input.value = ""; if (taskReader.current === requestedScope) setCookieUpdating(false); }
  }

  async function inspectUploadFiles(event: ChangeEvent<HTMLInputElement>) {
    const version = ++uploadSelectionVersion.current;
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    setUploadProgress("");
    if (files.length > 10) {
      input.value = "";
      setError("每批最多选择 10 个文件，请分批提交。主机会逐条处理。");
      setUploadEstimates([]);
      setInspectingFiles(false);
      return;
    }
    setError("");
    setUploadEstimates(files.map(file => ({ name: file.name, durationSeconds: null })));
    setInspectingFiles(files.length > 0);
    if (!files.length) return;
    const estimates = await Promise.all(files.map(async file => ({
      name: file.name,
      durationSeconds: await readMediaDuration(file).catch(() => null),
    })));
    if (version !== uploadSelectionVersion.current) return;
    setUploadEstimates(estimates);
    setInspectingFiles(false);
  }

  async function deleteDouyinCookies() {
    if (!window.confirm("确定清除当前公司的抖音 Cookie 吗？Cookie 采集需要重新上传后使用，匿名采集仍可使用。")) return;
    const requestedScope = taskReader.current;
    setCookieDeleting(true); setCookieMessage(""); setError("");
    try {
      const response = await scopedFetch("/api/analyzer/cookies", { method: "DELETE", headers: { "x-organization-id": organizationId, "x-project-id": projectId } });
      if (!response.ok) throw new Error(await readError(response));
      if (taskReader.current !== requestedScope) return;
      setService((current) => current ? { ...current, uploadedCookieConfigured: false, cookieUpdatedAt: null } : current);
      setCookieMessage("系统中保存的抖音 Cookie 已清除。浏览器下载目录中的原始 cookies.txt 受系统保护，请手动删除。");
    } catch (reason) { if (taskReader.current === requestedScope) setError(reason instanceof Error ? reason.message : "Cookie 清除失败，请稍后再试。"); }
    finally { if (taskReader.current === requestedScope) setCookieDeleting(false); }
  }

  async function uploadFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setError(""); setUploadProgress(""); const formElement = event.currentTarget; const fileInput = formElement.elements.namedItem("file") as HTMLInputElement | null; const files = Array.from(fileInput?.files ?? []);
    if (!files.length) { setError("请选择至少一个视频或音频文件。"); return; }
    if (files.length > 10) { setError("每批最多提交 10 个文件，请重新选择。"); return; }
    setSubmissionKind("upload");
    let completed = 0, uncertain = 0, notAttempted = 0, rejected = 0; const failures: string[] = [];
    const requestedScope = taskReader.current;
    for (const [index, file] of files.entries()) {
      if (taskReader.current !== requestedScope) break;
      setUploadProgress(`正在上传 ${index + 1} / ${files.length}：${file.name}`);
      try {
        const form = new FormData(); form.set("file", file); form.set("analysisProfile", analysisProfile); form.set("visualAnalysisMode", visualAnalysisMode); form.set("visualSamplingLevel", visualSamplingLevel); form.set("executionMode", executionMode);
        const response = await scopedFetch("/api/videos/upload", { method: "POST", headers: { "x-organization-id": organizationId, "x-project-id": projectId }, body: form });
        if (taskReader.current !== requestedScope) break;
        if (!response.ok) {
          const payload = await response.clone().json().catch(() => null) as { error?: { code?: unknown } } | null;
          const code = payload?.error?.code;
          failures.push(`${file.name}：${await readError(response)}`);
          if (code === "MEDIA_UPLOAD_STATUS_UNKNOWN") uncertain += 1; else rejected += 1;
          if ([401, 403, 429].includes(response.status) || code === "MEDIA_UPLOAD_STATUS_UNKNOWN" || code === "MEDIA_UPLOAD_CLEANUP_PENDING") { notAttempted = files.length - index - 1; break; }
        } else {
          const body = await response.json() as { video: Video; job: Job };
          if (taskReader.current !== requestedScope) break;
          requestedScope?.reader.invalidate(); appendCreated(body); completed += 1;
          void loadVideos(organizationId, projectId).catch(() => undefined);
        }
      } catch (reason) {
        uncertain += 1; notAttempted = files.length - index - 1;
        failures.push(`${file.name}：提交结果待核对。请刷新列表确认后再重试，避免重复提交。${reason instanceof Error ? reason.message : "网络请求失败"}`);
        break;
      }
    }
    if (taskReader.current !== requestedScope) { setSubmissionKind(null); return; }
    if (completed === files.length) {
      formElement.reset();
      uploadSelectionVersion.current += 1;
      setUploadEstimates([]);
      setInspectingFiles(false);
    }
    setUploadProgress(`批量上传结束：已提交 ${completed} 个，未提交 ${rejected} 个，待核对 ${uncertain} 个，未尝试 ${notAttempted} 个。`);
    if (failures.length) setError(failures.join("；"));
    setSubmissionKind(null);
  }

  async function retry(jobId: string, segmentKey?: string, collectionMode?: AnalysisCollectionMode) {
    if (pendingJobActions.current.has(jobId)) return;
    pendingJobActions.current.add(jobId);
    setError(""); setJobActionId(jobId);
    const requestedScope = taskReader.current;
    setJobFeedback(current => ({ ...current, [jobId]: { tone: "pending", message: "正在提交恢复请求…" } }));
    try {
      const payload = { ...(segmentKey ? { segmentKey } : {}), ...(collectionMode ? { collectionMode } : {}) };
      const response = await scopedFetch(`/api/analysis-jobs/${jobId}/retry`, { method: "POST", ...(segmentKey || collectionMode ? { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : {}) });
      if (taskReader.current !== requestedScope) return;
      if (!response.ok) {
        const message = await readError(response);
        setError(message); setJobFeedback(current => ({ ...current, [jobId]: { tone: "error", message } })); return;
      }
      const body = await response.json() as { job: Job };
      if (taskReader.current !== requestedScope) return;
      requestedScope?.reader.invalidate();
      setJobs((current) => current.map((job) => job.id === jobId ? { ...job, ...body.job, taskProgress: body.job.taskProgress } : job));
      setTaskSnapshotTimes((current) => ({ ...current, [jobId]: Date.now() }));
      setJobFeedback(current => { const next = { ...current }; delete next[jobId]; return next; });
      try { await loadVideos(organizationId, projectId); }
      catch {
        if (taskReader.current === requestedScope) setJobFeedback(current => ({ ...current, [jobId]: { tone: "error", message: "恢复请求已受理，但状态刷新失败。请刷新列表核对，不必再次提交。" } }));
      }
    } catch (reason) {
      if (taskReader.current === requestedScope) {
        const message = `${reason instanceof Error ? reason.message : "恢复请求未能确认。"} 请刷新任务状态核对后再试。`;
        setError(message); setJobFeedback(current => ({ ...current, [jobId]: { tone: "error", message } }));
      }
    }
    finally { pendingJobActions.current.delete(jobId); setJobActionId(current => current === jobId ? "" : current); }
  }

  async function cancelJob(jobId: string) {
    setError(""); setJobActionId(jobId);
    const requestedScope = taskReader.current;
    try {
      const response = await scopedFetch(`/api/analysis-jobs/${jobId}/cancel`, { method: "POST" });
      if (taskReader.current !== requestedScope) return;
      if (!response.ok) { setError(await readError(response)); return; }
      const body = await response.json() as { job: Job };
      if (taskReader.current !== requestedScope) return;
      requestedScope?.reader.invalidate();
      setJobs((current) => current.map((job) => job.id === jobId ? { ...job, ...body.job, taskProgress: body.job.taskProgress } : job));
      setTaskSnapshotTimes((current) => ({ ...current, [jobId]: Date.now() }));
      await loadVideos(organizationId, projectId);
    } catch (reason) { if (taskReader.current === requestedScope) setError(reason instanceof Error ? reason.message : "任务取消失败，请稍后再试。"); }
    finally { setJobActionId(""); }
  }

  if (loading) return <div className="management-state" role="status">正在载入视频分析空间…</div>;
  if (error && organizations.length === 0) return <div className="management-state error-state"><strong>暂时无法进入视频分析</strong><p>{error}</p><small>请确认本地身份已启用，并先创建公司与企业空间。</small></div>;
  if (!organizationId) return <div className="empty-panel"><h2>请先创建公司和企业空间</h2><p>视频和分析记录按企业空间管理。</p><Link className="primary-button link-button" href="/projects">管理企业空间</Link></div>;
  const baseServiceReady = Boolean(service?.analyzerOnline && service.credentialConfigured && service.modelConfigured);
  const anonymousCollection = collectionMode === "anonymous";
  const uploadedCookieReady = service?.uploadedCookieConfigured === true;
  const linkAnalysisReady = Boolean(baseServiceReady && (anonymousCollection || uploadedCookieReady && !cookieUpdating && !cookieDeleting));
  const linkButtonLabel = submissionKind === "link" ? "正在启动分析…" : !service?.credentialConfigured ? "分析服务凭据未配置" : !service?.modelConfigured ? "请先配置分析模型" : !service?.analyzerOnline ? "分析服务未连接" : !anonymousCollection && !uploadedCookieReady ? "请先上传 Cookie" : "一键开始分析";
  const profileDescription = analysisProfile === "standard"
    ? "适合日常分析：先校正主稿，再从四个方面生成一份带依据的报告。"
    : "适合重点样本：文字分析预算更充足，仍从四个方面生成一份带依据的报告。";
  const shortVideoBudget = estimateUnifiedAnalysisBudget(0, analysisProfile);
  const knownUploadDuration = uploadEstimates.reduce((total, item) => total + (item.durationSeconds ?? 0), 0);
  const unknownUploadDurations = uploadEstimates.filter((item) => item.durationSeconds === null).length;
  const uploadEstimateScope = unknownUploadDurations ? "已知时长文件" : "本批";
  const estimatedUploadTokens = uploadEstimates.some((item) => item.durationSeconds !== null)
    ? uploadEstimates.reduce((total, item) => total + (item.durationSeconds === null ? 0 : estimateUnifiedSourceTokens(item.durationSeconds)), 0)
    : null;
  const maximumUploadTokens = uploadEstimates.some((item) => item.durationSeconds !== null)
    ? uploadEstimates.reduce((total, item) => total + (item.durationSeconds === null ? 0 : estimateAnalysisMaximumTokens(item.durationSeconds, analysisProfile)), 0)
    : null;

  return <div className="analysis-layout single-view">
    <section className="analysis-main">
      <div className="management-toolbar analysis-toolbar">
        <label>公司<select aria-label="公司" value={organizationId} onChange={(event) => runScopedAction(async () => { const id = event.target.value; setOrganizationId(id); setProjects([]); setError(""); await loadProjects(id); }, setError)}>
          {organizations.map((organization) => <option key={organization.id} value={organization.id}>{organization.name}</option>)}
        </select></label>
        <label>企业空间<select aria-label="企业空间" value={projectId} disabled={!projects.length} onChange={(event) => runScopedAction(async () => { const id = event.target.value; setProjectId(id); requestedTaskScope.current = { organizationId, projectId: id }; rememberCurrentScope(organizationId, id); await loadVideos(organizationId, id); }, setError)}>
          {!projects.length && <option value="">暂无企业空间</option>}
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <button type="button" disabled={taskConnection.pending || !projectId} onClick={() => { void loadVideos(organizationId, projectId).catch(() => undefined); }}>{taskConnection.pending ? "正在刷新状态…" : "刷新状态"}</button>
      </div>
      {taskConnection.error && jobs.length === 0 && <div className="inline-alert" role="alert">任务状态读取失败：{taskConnection.error}。正在自动重连。</div>}
      {error && <div className="inline-alert" role="alert">{error}</div>}{submitMessage && <div className="analysis-submit-notice" role="status">{submitMessage}</div>}
      {cookieMessage && <div className="analysis-submit-notice" role="status">{cookieMessage}</div>}
      {!projectId ? <div className="empty-panel"><h2>请选择企业空间</h2><p>分析任务和报告归属于所选空间。</p><Link className="primary-button link-button" href="/projects">管理企业空间</Link></div> : <>
      <article hidden style={{ display: "none" }} className="panel pipeline-panel"><div className="panel-heading"><div><p className="section-kicker">异步分析流水线</p><h2>网页请求只负责入库，计算任务分阶段执行</h2></div><span className="status neutral">可重试 · 可追溯</span></div><ol>{stages.map((stage, index) => <li key={stage}><span>{index + 1}</span><strong>{stage}</strong>{index < stages.length - 1 && <i aria-hidden="true" />}</li>)}</ol></article>
    {canWrite && <aside className="analysis-ingest analysis-ingest-top"><article hidden style={{ display: "none" }} className="create-panel" aria-live="polite"><h2>主机共享分析队列</h2><p>多人可以同时提交，主机每次分析 1 条。每批最多 10 条，个人未结束任务最多 10 条，主机最多 50 条。</p>{queue && <p>你的任务 {queue.ownCount} / {queue.userLimit} · 主机任务 {queue.outstandingCount} / {queue.hostLimit}<br />等待 {queue.waitingCount} 条 · 处理中 {queue.runningCount} 条 · 释放资源中 {queue.stoppingCount} 条</p>}<p>已成功提交的文件会继续处理。等待时间受视频时长、主机配置和模型响应影响。</p></article><article hidden style={{ display: "none" }} className="analysis-profile-panel"><label>分析档位<select value={analysisProfile} onChange={(event) => updateAnalysisProfile(event.target.value as AnalysisProfile)}><option value="standard">标准模式 · 推荐</option><option value="max">最高能力模式</option></select></label><p>{profileDescription}</p><div className="analysis-preflight-budget" aria-live="polite"><span>首次文字预算参考 <strong>{shortVideoBudget.initialTextTokensEstimate.toLocaleString()} Token</strong></span><span>短视频文字预算参考（含可能重试） <strong>{shortVideoBudget.retryTextTokensEstimate.toLocaleString()} Token</strong></span><span>报告流程 <strong>主稿校正与四方面分析</strong></span><span>画面采样 <strong>{visualSamplingLevelLabels[visualSamplingLevel]}</strong></span><span>图像理解用量 <strong>另计，以实际回执为准</strong></span></div></article>
      <div className="analysis-intake-methods">
        <form id="analysis-link-intake" className="analysis-intake-form" onSubmit={submitUrl} aria-labelledby="analysis-link-title">
          <header className="analysis-intake-heading">
            <span className="analysis-intake-icon"><Link2 aria-hidden="true" /></span>
            <h2 id="analysis-link-title">粘贴抖音链接</h2>
          </header>
          <textarea name="url" className="analysis-intake-url" required rows={3} maxLength={2000}
            aria-label="抖音分享文案或链接" placeholder="粘贴抖音分享短链，或直接粘贴完整分享文案…" />
          <button type="submit" className="primary-button intake-submit" disabled={submitting || !linkAnalysisReady}>
            {linkButtonLabel}<ArrowRight size={15} aria-hidden="true" />
          </button>
        </form>
        <form className="analysis-intake-form" onSubmit={uploadFile} aria-labelledby="analysis-upload-title">
          <header className="analysis-intake-heading">
            <span className="analysis-intake-icon"><FileVideo aria-hidden="true" /></span>
            <h2 id="analysis-upload-title">上传本地文件</h2>
          </header>
          <label className="analysis-upload-zone">
            <input name="file" type="file" multiple required disabled={submitting}
              accept="video/mp4,video/quicktime,video/webm,audio/mpeg,audio/mp4,audio/wav"
              aria-label="选择视频或音频文件" aria-describedby="analysis-upload-formats analysis-upload-limits" onChange={inspectUploadFiles} />
            <CloudUpload size={24} aria-hidden="true" />
            <strong>{uploadEstimates.length ? uploadEstimates.length === 1 ? uploadEstimates[0].name : `已选择 ${uploadEstimates.length} 个文件` : "选择或拖入视频、音频"}</strong>
            <span id="analysis-upload-formats">MP4、MOV、WebM、MP3、M4A、WAV</span>
          </label>
          {uploadEstimates.length > 1 && <ul className="analysis-selected-files" aria-label="已选文件">
            {uploadEstimates.map((file, index) => <li key={`${index}-${file.name}`}>{file.name}</li>)}
          </ul>}
          {(inspectingFiles || uploadEstimates.length > 0) && <div className="upload-cost-estimate" role="status">
            <strong>{inspectingFiles ? "正在读取媒体时长…" : `${uploadEstimates.length} 个文件 · ${knownUploadDuration > 0 ? durationLabel(knownUploadDuration) : "时长暂不可读"}`}</strong>
            {!inspectingFiles && <span>{estimatedUploadTokens !== null ? `${uploadEstimateScope}来源预计约 ${estimatedUploadTokens.toLocaleString()} Token` : `将按${profileLabels[analysisProfile]}策略逐个任务保护`}{maximumUploadTokens !== null ? ` · 文字预算参考约 ${maximumUploadTokens.toLocaleString()}（含可能重试）` : ""}{` · 画面采样：${visualSamplingLevelLabels[visualSamplingLevel]}，保留画面分析与关键取证`}{unknownUploadDurations ? ` · ${unknownUploadDurations} 个文件将在后台确认时长` : ""}。图像理解用量另计。</span>}
          </div>}
          <div className="analysis-upload-actions">
            <button type="submit" className="secondary-button intake-submit" disabled={submitting || inspectingFiles || !baseServiceReady}>
              {submissionKind === "upload" ? "正在批量上传…" : inspectingFiles ? "正在估算…" : baseServiceReady ? "上传并自动分析" : "分析服务准备中…"}
            </button>
            <span id="analysis-upload-limits">每批最多 10 个，单个 ≤ 50 MB</span>
          </div>
          {uploadProgress && <p className="upload-progress" role="status">{uploadProgress}</p>}
        </form>
      </div>
      <details className="analysis-intake-settings">
        <summary>
          <span className="analysis-settings-label"><SlidersHorizontal size={16} aria-hidden="true" />分析设置</span>
          <span className="analysis-settings-values">{visualAnalysisModeLabels[visualAnalysisMode]} · {visualSamplingLevelLabels[visualSamplingLevel]} · {analysisExecutionModeLabels[executionMode]}{collectionMode === "cookie" && !uploadedCookieReady ? " · 需上传 Cookie" : ""}</span>
          <ChevronDown className="analysis-settings-chevron" size={16} aria-hidden="true" />
        </summary>
        <div className="analysis-settings-body">
          <section>
            <h3>通用设置</h3>
            <AnalysisModeControls visualAnalysisMode={visualAnalysisMode} onVisualMode={setVisualAnalysisMode} visualSamplingLevel={visualSamplingLevel} onSamplingLevel={setVisualSamplingLevel} executionMode={executionMode} onExecutionMode={setExecutionMode} disabled={loading || submitting} />
            <p>{visualAnalysisMode === "vision_only" && "纯视觉跳过本地 OCR，口播照常转写。"}三档均保留画面分析，省时档减少采样密度。{executionMode === "controlled_parallel" ? "受控并行会增加瞬时资源占用，电脑卡顿时可切换到串行。" : "串行先完成口播准备，再处理画面。"}</p>
          </section>
          <section>
            <h3>链接采集设置</h3>
            <div className="analysis-collection-row">
              <AnalysisCollectionModeSelect compact value={collectionMode} onChange={setCollectionMode} disabled={loading || submitting} />
              <details className="analysis-cookie-settings" open={collectionMode === "cookie"}>
                <summary>{uploadedCookieReady ? "管理 Cookie · 已上传" : "上传 Cookie"}</summary>
                <div className="analysis-cookie-content">
                  <p>{uploadedCookieReady ? "当前公司已保存抖音 Cookie。登录失效时请更新。" : "在已登录抖音的浏览器导出 Netscape 格式 cookies.txt，再上传到当前公司。"}</p>
                  {service?.canManageCookies ? <>
                    <input ref={cookieFileRef} className="sr-only" type="file" accept=".txt,text/plain" onChange={updateDouyinCookies} disabled={cookieUpdating || cookieDeleting} aria-label="选择抖音 cookies.txt" />
                    <div className="analysis-cookie-actions">
                      <button type="button" disabled={cookieUpdating || cookieDeleting} onClick={() => cookieFileRef.current?.click()}>{cookieUpdating ? "正在上传…" : uploadedCookieReady ? "更新 Cookie" : "上传 Cookie 文件"}</button>
                      {uploadedCookieReady && <button type="button" disabled={cookieUpdating || cookieDeleting} onClick={deleteDouyinCookies}>{cookieDeleting ? "正在清除…" : "清除 Cookie"}</button>}
                      <a href="https://chromewebstore.google.com/detail/get-cookiestxt-locally/cclelndahbckbenkjhflpdbgdldlbecc" target="_blank" rel="noreferrer">获取导出扩展</a>
                    </div>
                  </> : <p>请联系当前公司的管理员或有权限的成员上传 Cookie。</p>}
                </div>
              </details>
            </div>
            {collectionMode === "cookie" && !uploadedCookieReady && <p className="analysis-cookie-required" role="status">请先上传当前公司的 Cookie，再提交链接。</p>}
            <div>
              <label className="analysis-transcript-review-toggle">
                <input type="checkbox" form="analysis-link-intake" name="transcriptReviewEnabled" checked={transcriptReviewEnabled} onChange={(event) => setTranscriptReviewEnabled(event.target.checked)} disabled={loading || submitting} aria-describedby="analysis-transcript-review-help" />
                <span>用 AI 整理口播稿</span>
              </label>
              <p id="analysis-transcript-review-help">开启后将完整转写一次交给 AI，结合全文纠错、去重复、理顺表达。分析使用优化稿，原稿保留。未勾选时直接使用原始转写。</p>
            </div>
            <label className="analysis-intake-note" htmlFor="analysis-url-note">内部备注（可选）
              <input id="analysis-url-note" form="analysis-link-intake" name="title" maxLength={120} placeholder="例如：管理者选题参考" />
            </label>
            <p>原片最长 60 分钟、最大 1 GiB，浏览器采集最多等待 15 分钟。</p>
          </section>
        </div>
      </details>
    </aside>}
      <article className="panel video-list-panel">
        <div className="panel-heading"><div><h2>分析记录</h2><span>本页 {videos.length} 条</span></div>{queue && <span className="queue-baseline">{queue.sampleCount ? `参考最近 ${queue.sampleCount} 次耗时` : "完成首个任务后显示预计时间"}</span>}</div>
        {(pagination.hasMore || pagination.page > 1) && <nav className="analysis-pagination" aria-label="分析记录翻页">
          <button type="button" disabled={pagination.page <= 1 || taskConnection.pending || submitting} onClick={() => { void loadVideos(organizationId, projectId, { page: pagination.page - 1 }).catch(() => undefined); }}>上一页</button>
          <span aria-live="polite">第 {pagination.page} 页</span>
          <button type="button" disabled={!pagination.hasMore || taskConnection.pending || submitting} onClick={() => { void loadVideos(organizationId, projectId, { page: pagination.page + 1 }).catch(() => undefined); }}>下一页</button>
        </nav>}
        {videos.length === 0 ? <div className="list-empty">{pagination.page > 1 ? "本页已无记录，请返回上一页。" : canWrite ? "提交一条抖音链接或上传本地媒体，开始分析。" : "当前空间暂无分析任务。"}</div> : <div className="analysis-list">{videos.map((video) => {
          const job = jobs.find((item) => item.video_id === video.id);
          const detailHref = `/analysis/${encodeURIComponent(video.id)}?${new URLSearchParams({ organizationId, projectId })}`;
          const missingReport = video.analysis_id === null && (!job || Boolean(job.is_imported_job));
          const importState = job?.is_imported_job ? materialCardState({ ...job, analysis_id: video.analysis_id, job_status: job.status, current_stage: job.current_stage }) : null;
          const reportGenerated = job?.status === "partial" && job.missing_report_modules?.length === 0;
          const partial = !reportGenerated && (job?.status === "partial" || importState?.tone === "warning");
          const failed = job?.status === "failed" || job?.status === "cancelled"; const retryable = (partial || failed) && !job?.is_imported_job; const active = Boolean(job && activeJobStatuses.has(job.status));
          const canChangeCollection = Boolean(job && failed && video.source_type === "url" && !resumableCheckpointStages.has(job.checkpoint_stage ?? "") && !job.is_imported_job && canWrite && !video.is_reference);
          const retryCollectionMode = job ? retryCollectionModes[job.id] ?? normalizeAnalysisCollectionMode(job.collection_mode) : "anonymous";
          const retryNeedsCookie = canChangeCollection && retryCollectionMode === "cookie" && !uploadedCookieReady;
          const stale = Boolean(job && active && job.lease_expires_at && new Date(job.lease_expires_at).getTime() <= new Date(job.taskProgress?.observedAt || service?.checkedAt || 0).getTime()); const timing = job ? queueLabel(job, jobs, queue) : "";
          const missingModules = job?.missing_report_modules;
          const guidance = job && !reportGenerated && !missingModules?.length ? guidanceForJob(job) : "";
          const errorMessage = reportGenerated ? "" : missingModules?.length ? `待生成：${missingModules.join("、")}` : job ? visibleJobError(job) : video.error_message || "";
          const taskProgress = job && !job.is_imported_job && !missingReport ? <TaskProgress compact className="analysis-task-progress" task={reportGenerated ? { ...job, status: "completed", current_stage: "报告已生成" } : job} connection={taskConnection} snapshotAt={taskSnapshotTimes[job.id] ?? null} onRefresh={() => { void loadVideos(organizationId, projectId).catch(() => undefined); }}>
              {stale && <p className="job-timing">最近后台心跳已过期，可以从已保存进度恢复。</p>}
              {resumableCheckpointStages.has(job.checkpoint_stage ?? "") && !["completed", "partial"].includes(job.status) && <p className="job-checkpoint">{job.checkpoint_stage === "transcript_ready" ? "已保存原片与口播稿 · 恢复时跳过采集和转写" : "已保存分析检查点 · 重试会跳过已完成分段"}</p>}
              {job.segment_progress && !["completed", "partial"].includes(job.status) && <p className="job-timing">长视频分段：已完成 {job.segment_progress.completed} / {job.segment_progress.total} · 剩余 {job.segment_progress.remaining}{job.segment_progress.failed ? ` · 失败 ${job.segment_progress.failed}` : ""}</p>}
              {timing && !stale && <p className="job-timing">{timing}</p>}
            </TaskProgress> : !missingReport && !importState && <p className="analysis-task-progress job-timing">等待任务创建</p>;
          return <article className="analysis-row" key={video.id}>
            <VideoListCover video={video} />
            <div className="analysis-copy">
              <strong>{video.title || "待提取视频标题"}</strong>
              <small>{video.is_reference ? "复用公司素材库分析" : video.source_type === "url" ? "抖音公开链接" : `${video.filename || "本地媒体"} · ${video.size_bytes ? `${(video.size_bytes / 1024 / 1024).toFixed(1)} MB` : ""}`}</small>
              {missingReport && <small className="job-stage">尚无分析报告，请打开素材详情主动分析</small>}
              {!missingReport && importState && !reportGenerated && <small className="job-stage">{importState.label}</small>}
              {(job?.model_call_count ?? 0) > 0 && <small>累计分析模型调用 {job?.model_call_count} 次{job?.model_unknown_usage_count ? ` · ${job.model_unknown_usage_count} 次用量未确认${retryable ? "，重试可能产生额外调用" : ""}` : ""}</small>}
              {errorMessage && <p>{errorMessage}</p>}
              {guidance && <p className="job-guidance"><strong>处理建议：</strong>{guidance}</p>}
            </div>
            <div className="analysis-status">
              <span className={`status ${failed || stale ? "danger" : partial ? "warning" : !missingReport && (reportGenerated || job?.status === "completed") ? "success" : "neutral"}`}>{missingReport ? "尚未分析" : stale ? "待恢复" : reportGenerated ? "报告已生成" : importState?.label || statusLabels[job?.status || "pending"] || job?.status}</span>
              {job && <small className="job-profile">{video.source_type === "url" && `${ANALYSIS_COLLECTION_MODE_LABELS[normalizeAnalysisCollectionMode(job.collection_mode)]} · `}{profileLabels[job.analysis_profile || "standard"] || "历史模式"} · {visualAnalysisModeLabels[job.visual_analysis_mode === "vision_only" ? "vision_only" : "hybrid"]} · {readVisualSamplingLevel(job.visual_sampling_level) ? visualSamplingLevelLabels[job.visual_sampling_level!] : "历史采样"} · {analysisExecutionModeLabels[normalizeAnalysisExecutionMode(job.execution_mode)]}</small>}
              {(job?.resume_count ?? 0) > 0 && <small>已续跑 {job?.resume_count} 次</small>}
              {missingReport && <a href={detailHref}>{canWrite && !video.is_reference ? "查看素材并分析" : "查看素材"}</a>}
              {!missingReport && (job?.status === "completed" || job?.status === "partial") && <a href={detailHref}>查看结果</a>}
              {!missingReport && video.source_type === "url" && job?.status !== "completed" && job?.status !== "partial" && <a href={`${detailHref}#report-platform-data`}>查看作品数据</a>}
              {canChangeCollection && job && <div className="analysis-retry-collection"><AnalysisCollectionModeSelect compact value={retryCollectionMode} onChange={value => setRetryCollectionModes(current => ({ ...current, [job.id]: value }))} disabled={jobActionId === job.id} />{retryNeedsCookie && <p>请先在上方上传当前公司的 Cookie。{service?.canManageCookies && <button type="button" onClick={() => cookieFileRef.current?.click()} disabled={cookieUpdating || cookieDeleting}>上传 Cookie</button>}</p>}</div>}
              {Boolean(job?.is_imported_job) && partial && canWrite && !video.is_reference && <a href={detailHref}>重新分析</a>}
              {stale && job && !job.is_imported_job && canWrite && !video.is_reference && <button type="button" disabled={jobActionId === job.id} onClick={() => retry(job.id)}>{jobActionId === job.id ? "正在提交恢复…" : resumableCheckpointStages.has(job.checkpoint_stage ?? "") ? job.checkpoint_stage === "transcript_ready" ? "复用口播继续" : "从检查点继续" : "恢复"}</button>}
              {retryable && job && canWrite && !video.is_reference && <button type="button" disabled={jobActionId === job.id || retryNeedsCookie || canChangeCollection && retryCollectionMode === "cookie" && (cookieUpdating || cookieDeleting)} onClick={() => retry(job.id, undefined, canChangeCollection ? retryCollectionMode : undefined)}>{jobActionId === job.id ? "正在提交恢复…" : resumableCheckpointStages.has(job.checkpoint_stage ?? "") ? job.checkpoint_stage === "transcript_ready" ? "复用口播继续" : "从检查点继续" : "重试"}</button>}
              {(retryable || stale) && job && !job.is_imported_job && canWrite && !video.is_reference && job.segment_progress?.segments.filter((segment) => segment.status !== "completed").map((segment) => <button key={`${job.id}-${segment.windowKey}`} type="button" disabled={jobActionId === job.id} onClick={() => retry(job.id, segment.windowKey)}>{jobActionId === job.id ? "正在提交恢复…" : `重试第 ${segment.index} 段`}</button>)}
              {active && !stale && job && !job.is_imported_job && canWrite && !video.is_reference && <button type="button" disabled={jobActionId === job.id} onClick={() => cancelJob(job.id)}>取消</button>}
              {job && jobFeedback[job.id] && <p className={`job-recovery-feedback ${jobFeedback[job.id].tone}`} role={jobFeedback[job.id].tone === "error" ? "alert" : "status"}>{jobFeedback[job.id].message}</p>}
            </div>
            {job && (reportGenerated || job.status === "completed") && !missingReport && !job.is_imported_job ? <details className="analysis-completed-record"><summary>查看处理记录</summary>{taskProgress}</details> : taskProgress}
          </article>;
        })}</div>}
      </article>
      </>}
    </section>

  </div>;
}

export function AnalysisWorkspace({ initialView = "videos", ...initialScope }: InitialScope & { initialView?: "videos" | "benchmark" | "assets" }) {
  return initialView === "videos" ? <VideoAnalysisWorkspace {...initialScope} /> : <VideoLibraryWorkspace mode={initialView} {...initialScope} />;
}
