import { publicationCreditSql } from "./publication-credit";
import { getD1 } from "../db/runtime";
import { analysisWorkKindSql } from "./analysis-work-kind";

export type WorkTaskStatus = "pending" | "in_progress" | "waiting" | "completed" | "cancelled";
export type WorkTaskAction = "created" | "report" | "reopen" | "cancel" | "complete" | "count";

export type WorkTaskHistory = {
  id: string;
  actor_name: string;
  created_at: string;
  action: WorkTaskAction;
  previous_percent: number | null;
  progress_percent: number | null;
  status: WorkTaskStatus;
  note: string | null;
  next_step: string | null;
  blocker: string | null;
  delivery_url: string | null;
};
export type WorkTaskRecentUpdate = WorkTaskHistory & { task_id: string; title: string };
export type WorkTaskBoard = {
  workTasks: WorkTask[];
  currentUserId: string;
  canAssign: boolean;
  employees: { id: string; name: string }[];
  projects: { id: string; name: string; memberIds: string[] }[];
  recentUpdates: WorkTaskRecentUpdate[];
};

export type WorkTask = {
  id: string;
  organization_id: string;
  project_id: string | null;
  project_name: string | null;
  assignee_user_id: string;
  assignee_name: string;
  task_type: "video_analysis" | "topic" | "content" | "review" | "publish" | "custom";
  title: string;
  description: string | null;
  target_count: number;
  completed_count: number;
  priority: "low" | "normal" | "high" | "urgent";
  status: WorkTaskStatus | "overdue";
  workflow_status: WorkTaskStatus;
  is_overdue: boolean;
  progress_mode: "count" | "manual";
  progress_percent: number | null;
  progress_note: string | null;
  next_step: string | null;
  blocker: string | null;
  delivery_url: string | null;
  delivery_requirements: string | null;
  revision: number;
  starts_at: string;
  due_at: string;
  created_by: string;
  created_at: string;
  updated_at: string;
};

type TaskRecord = Omit<WorkTask, "status" | "is_overdue" | "workflow_status"> & { stored_status: WorkTaskStatus };
type WorkTaskQueryRow = TaskRecord & { deliveries: string | null };

export const workTaskTypes = ["video_analysis", "topic", "content", "review", "publish", "custom"] as const;
export const workTaskPriorities = ["low", "normal", "high", "urgent"] as const;

function taskVisibilitySql(isAdmin: boolean) {
  return `task.organization_id = ? AND (task.project_id IS NULL OR (project.id IS NOT NULL AND project.deleted_at IS NULL AND project.status != 'archived'))
    ${isAdmin ? "" : `AND task.assignee_user_id = ? AND (task.project_id IS NULL OR EXISTS (
      SELECT 1 FROM project_members own WHERE own.project_id = task.project_id AND own.organization_id = task.organization_id
      AND own.user_id = task.assignee_user_id AND own.status = 'active'))`}`;
}

function workTaskProgressSql(isAdmin: boolean, byId: boolean) {
  return `
    WITH visible AS MATERIALIZED (
    SELECT task.id, task.organization_id, task.project_id, project.name AS project_name,
      task.assignee_user_id, COALESCE(NULLIF(user.display_name, ''), user.email) AS assignee_name,
      task.task_type, task.title, task.description, task.target_count, task.priority,
      task.progress_mode, task.progress_percent, task.progress_note, task.next_step, task.blocker, task.delivery_url, task.delivery_requirements, task.revision,
      task.status AS stored_status, task.starts_at, task.due_at, task.created_by, task.created_at, task.updated_at,
      task.completed_count
    FROM work_tasks task
    INNER JOIN users user ON user.id = task.assignee_user_id
    LEFT JOIN projects project ON project.id = task.project_id AND project.organization_id = task.organization_id
    WHERE ${taskVisibilitySql(isAdmin)}${byId ? ` AND (task.assignee_user_id, task.task_type) = (
      SELECT target.assignee_user_id, target.task_type FROM work_tasks target
      WHERE target.organization_id = task.organization_id AND target.id = ?)` : ""}
    ), scopes AS (
      SELECT MIN(id) AS anchor, organization_id, assignee_user_id, task_type, project_id,
             MIN(starts_at) AS starts_at, MAX(due_at) AS due_at
      FROM visible
      WHERE stored_status <> 'cancelled' AND task_type <> 'custom'
        AND (progress_mode <> 'manual' OR project_id IS NOT NULL)
      GROUP BY organization_id, assignee_user_id, task_type, project_id
    )
    SELECT visible.*, CASE task.task_type
        WHEN 'video_analysis' THEN (
          SELECT json_group_array(json_array(job.id, COALESCE(job.completed_at, job.created_at), job.project_id)) FROM analysis_jobs job
          WHERE job.organization_id = task.organization_id AND job.created_by = task.assignee_user_id
            AND (task.project_id IS NULL OR job.project_id = task.project_id)
            AND COALESCE(job.completed_at, job.created_at) >= task.starts_at AND COALESCE(job.completed_at, job.created_at) <= task.due_at AND job.status = 'completed'
            AND ${analysisWorkKindSql("job")} = 'analysis'
        )
        WHEN 'topic' THEN (
          SELECT json_group_array(json_array(topic.id, topic.created_at, topic.project_id)) FROM topic_ideas topic
          WHERE topic.organization_id = task.organization_id AND topic.created_by = task.assignee_user_id
            AND (task.project_id IS NULL OR topic.project_id = task.project_id)
            AND topic.created_at >= task.starts_at AND topic.created_at <= task.due_at AND topic.deleted_at IS NULL
        )
        WHEN 'content' THEN (
          SELECT json_group_array(json_array(content.id, content.created_at, content.project_id)) FROM content_items content
          WHERE content.organization_id = task.organization_id AND content.created_by = task.assignee_user_id
            AND (task.project_id IS NULL OR content.project_id = task.project_id)
            AND content.created_at >= task.starts_at AND content.created_at <= task.due_at AND content.deleted_at IS NULL
        )
        WHEN 'review' THEN (
          SELECT json_group_array(json_array(review.id, review.decided_at, review.project_id)) FROM content_reviews review
          WHERE review.organization_id = task.organization_id AND review.decided_by = task.assignee_user_id
            AND (task.project_id IS NULL OR review.project_id = task.project_id)
            AND review.decided_at >= task.starts_at AND review.decided_at <= task.due_at
            AND review.decision IN ('approved','changes_requested')
        )
        WHEN 'publish' THEN (
          SELECT json_group_array(json_array(publication.id, publication.credited_at, publication.project_id))
          FROM (${publicationCreditSql}) publication
          WHERE publication.organization_id = task.organization_id AND publication.publisher = task.assignee_user_id
            AND (task.project_id IS NULL OR publication.project_id = task.project_id)
            AND publication.credited_at BETWEEN task.starts_at AND task.due_at
        )
        ELSE NULL
      END AS deliveries
    FROM visible LEFT JOIN scopes task ON task.anchor = visible.id
    ORDER BY visible.due_at, visible.created_at, visible.id
  `;
}

// Attribute each delivery once before filtering by ID or applying the board limit.
// Fill the earliest due eligible assignment first. Stable creation/id order breaks
// ties. Once all targets are met, keep showing extra work on just one assignment.
function allocateDeliveries(rows: WorkTaskQueryRow[]) {
  // Query the event window once per visible scope. Project and organization
  // assignments can overlap. Both must compete for the exact same event.
  const groups = new Map<string, TaskRecord[]>();
  const events = new Map<string, { at: string; project: string; candidates: TaskRecord[] }>();
  const tasks = rows.map(({ deliveries, ...task }) => {
    if (task.task_type === "custom" || (task.progress_mode === "manual" && task.project_id === null)) return task;
    task.completed_count = 0;
    if (task.stored_status === "cancelled") return task;
    const group = task.task_type + ":" + task.assignee_user_id;
    const candidates = groups.get(group) ?? [];
    candidates.push(task);
    groups.set(group, candidates);
    if (deliveries) for (const [id, at, project] of JSON.parse(deliveries) as [string, string, string][]) {
      events.set(task.task_type + ":" + id, { at, project, candidates });
    }
    return task;
  });
  const ordered = [...events.entries()].sort(([a, left], [b, right]) => left.at.localeCompare(right.at) || a.localeCompare(b));
  for (const [, { at, project, candidates }] of ordered) {
    let recipient: TaskRecord | undefined;
    for (const row of candidates) {
      if ((row.project_id !== null && row.project_id !== project) || at < row.starts_at || at > row.due_at) continue;
      if (row.progress_mode === "manual" && row.stored_status === "completed" && at > row.updated_at) continue;
      recipient ??= row;
      if (row.completed_count < row.target_count) { recipient = row; break; }
    }
    if (recipient) recipient.completed_count++;
  }
  return tasks;
}

async function taskProgress(organizationId: string, userId: string, isAdmin: boolean, now: number, taskId?: string): Promise<WorkTask[]> {
  const rows = await getD1().prepare(workTaskProgressSql(isAdmin, taskId !== undefined))
    .bind(organizationId, ...(isAdmin ? [] : [userId]), ...(taskId !== undefined ? [taskId] : [])).all<WorkTaskQueryRow>();
  return allocateDeliveries(rows.results).map(({ stored_status, ...row }) => {
    const workflow: WorkTaskStatus = stored_status === "cancelled" || row.progress_mode === "manual" ? stored_status
      : row.completed_count >= Math.max(row.target_count, 1) ? "completed" : row.completed_count > 0 ? "in_progress" : "pending";
    const isOverdue = !["completed", "cancelled"].includes(workflow) && Date.parse(row.due_at) < now;
    return { ...row, workflow_status: workflow, status: isOverdue ? "overdue" : workflow, is_overdue: isOverdue,
      progress_percent: workflow === "completed" ? 100 : row.progress_percent };
  });
}

/** Legacy dashboard counters and the board share completion rules. */
export async function readWorkTaskSummary(organizationId: string, userId: string, isAdmin: boolean, now = new Date().toISOString()) {
  // Manual workflow status does not depend on delivery counts. Avoid fetching
  // task descriptions or any business events on the common manual dashboard.
  const counts = await getD1().prepare(`
    SELECT COUNT(*) AS openWorkTasks, COUNT(*) FILTER (WHERE julianday(task.due_at) < julianday(?)) AS overdueWorkTasks,
      COUNT(*) FILTER (WHERE task.progress_mode <> 'manual') AS automatic
    FROM work_tasks task INNER JOIN users user ON user.id = task.assignee_user_id
    LEFT JOIN projects project ON project.id = task.project_id AND project.organization_id = task.organization_id
    WHERE ${taskVisibilitySql(isAdmin)} AND task.status <> 'cancelled'
      AND (task.progress_mode <> 'manual' OR task.status <> 'completed')
  `).bind(now, organizationId, ...(isAdmin ? [] : [userId])).first<{ openWorkTasks: number; overdueWorkTasks: number; automatic: number }>();
  if (counts && counts.automatic === 0) return { openWorkTasks: counts.openWorkTasks, overdueWorkTasks: counts.overdueWorkTasks };
  const rows = await taskProgress(organizationId, userId, isAdmin, Date.parse(now));
  return {
    openWorkTasks: rows.filter(row => row.workflow_status !== "completed" && row.workflow_status !== "cancelled").length,
    overdueWorkTasks: rows.filter(row => row.is_overdue).length,
  };
}

function boardOrder(task: WorkTask) {
  return task.workflow_status === "cancelled" ? 3 : task.workflow_status === "completed" ? 2 : task.is_overdue ? 0 : 1;
}

export async function listWorkTasks(organizationId: string, userId: string, isAdmin: boolean, limit: number | null = 50): Promise<WorkTask[]> {
  const tasks = await taskProgress(organizationId, userId, isAdmin, Date.now());
  tasks.sort((a, b) => boardOrder(a) - boardOrder(b) || a.due_at.localeCompare(b.due_at)
    || b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
  return limit == null ? tasks : tasks.slice(0, Math.max(1, Math.min(100, limit)));
}

export async function findWorkTask(organizationId: string, userId: string, isAdmin: boolean, taskId: string) {
  const tasks = await taskProgress(organizationId, userId, isAdmin, Date.now(), taskId);
  return tasks.find(task => task.id === taskId) ?? null;
}

export async function listWorkTaskUpdates(organizationId: string, userId: string, isAdmin: boolean, taskId?: string) {
  const rows = await getD1().prepare(`SELECT entry.id, entry.task_id, task.title, entry.action, entry.previous_percent, entry.progress_percent,
    entry.status, entry.note, entry.next_step, entry.blocker, entry.delivery_url, entry.created_at,
    COALESCE(NULLIF(actor.display_name,''), actor.email) AS actor_name
    FROM work_task_updates entry INNER JOIN work_tasks task ON task.id = entry.task_id
    INNER JOIN users actor ON actor.id = entry.actor_user_id
    LEFT JOIN projects project ON project.id = task.project_id AND project.organization_id = task.organization_id
    WHERE ${taskVisibilitySql(isAdmin)}${taskId ? " AND task.id = ?" : ""}
    ORDER BY entry.created_at DESC, entry.rowid DESC ${taskId ? "" : "LIMIT 20"}`)
    .bind(organizationId, ...(isAdmin ? [] : [userId]), ...(taskId ? [taskId] : [])).all<WorkTaskRecentUpdate>();
  return rows.results;
}

export async function readWorkTaskBoard(organizationId: string, userId: string, isAdmin: boolean): Promise<WorkTaskBoard> {
  const db = getD1();
  const [workTasks, recentUpdates, employees, memberships] = await Promise.all([
    listWorkTasks(organizationId, userId, isAdmin, null), listWorkTaskUpdates(organizationId, userId, isAdmin),
    db.prepare(`SELECT u.id, COALESCE(NULLIF(u.display_name,''), u.email) AS name
      FROM organization_members member JOIN users u ON u.id = member.user_id
      WHERE member.organization_id = ? AND member.status = 'active' AND u.status = 'active' AND member.role IN ('member', 'technician')
      ${isAdmin ? "" : "AND member.user_id = ?"} ORDER BY name, u.id`).bind(organizationId, ...(isAdmin ? [] : [userId])).all<{ id: string; name: string }>(),
    db.prepare(`SELECT p.id, p.name, member.user_id AS userId FROM projects p
      ${isAdmin ? "LEFT JOIN" : "INNER JOIN"} project_members member ON member.project_id = p.id AND member.organization_id = p.organization_id
      AND member.status = 'active' ${isAdmin ? "" : "AND member.user_id = ?"}
      WHERE p.organization_id = ? AND p.deleted_at IS NULL AND p.status != 'archived' ORDER BY p.name, p.id, member.user_id`)
      .bind(...(isAdmin ? [] : [userId]), organizationId).all<{ id: string; name: string; userId: string | null }>(),
  ]);
  const projects = new Map<string, WorkTaskBoard["projects"][number]>();
  for (const row of memberships.results) {
    const project = projects.get(row.id) ?? { id: row.id, name: row.name, memberIds: [] };
    if (row.userId) project.memberIds.push(row.userId);
    projects.set(row.id, project);
  }
  return { workTasks, canAssign: isAdmin, currentUserId: userId, employees: employees.results, projects: [...projects.values()], recentUpdates };
}
