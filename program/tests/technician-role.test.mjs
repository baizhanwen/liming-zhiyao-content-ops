import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runtimeFixture } from "./helpers/runtime-fixture.mjs";

async function setup(t) {
  const f = runtimeFixture(t);
  const owner = await f.initialize();
  const org = owner.organizationId;
  const now = new Date().toISOString();
  const env = {
    DELIVERY_MODE: "1",
    MODEL_SETTINGS_ENCRYPTION_KEY: "cd".repeat(32),
    TIKHUB_API_KEY: "fixture-server-tikhub",
    SERVER_OPERATIONS_OVERVIEW: () => ({ sampleAt: Date.now(), queue: { total: 0, limit: 50 }, states: { web: "ok" } }),
  };
  f.mockModule("cloudflare:workers", { env });
  const projectA = crypto.randomUUID(), projectB = crypto.randomUUID();
  const insertProject = f.sqlite.prepare(
    "INSERT INTO projects (id, organization_id, name, client_name, status, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)",
  );
  insertProject.run(projectA, org, "已分配空间", "已分配空间", owner.userId, owner.userId, now, now);
  insertProject.run(projectB, org, "未分配空间", "未分配空间", owner.userId, owner.userId, now, now);

  f.identity.userId = owner.userId;
  f.runtime.getOrganizationAccess = async (authSubject, organizationId) =>
    f.sqlite.prepare(`SELECT u.id AS userId, om.organization_id AS organizationId, om.role AS organizationRole
      FROM organization_members om JOIN users u ON u.id = om.user_id
      WHERE (u.auth_subject = ? OR u.id = ?) AND om.organization_id = ? AND u.status = 'active' AND om.status = 'active'`)
      .get(authSubject, authSubject, organizationId) ?? null;
  f.runtime.ensureUser = async () =>
    f.sqlite.prepare("SELECT id, auth_subject, email, display_name FROM users WHERE id = ? AND status = 'active'").get(f.identity.userId);
  f.runtime.hashInvitationToken = f.runtime.sha256Hex;
  f.runtime.getMediaBucket = () => ({ get: async () => null });
  f.runtime.getLegacyMediaBucket = () => null;

  const json = (url, method, body) => new Request(url, {
    method,
    headers: { origin: "http://local.test", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { f, owner, org, projectA, projectB, json };
}

test("admin invites, manages, and assigns spaces to technicians while protecting admin role", async t => {
  const { f, owner, org, projectA, projectB, json } = await setup(t);
  const members = f.load("app/api/members/route.ts");
  const accept = f.load("app/api/invitations/accept/route.ts");
  const projects = f.load("app/api/projects/route.ts");
  const workTasks = f.load("app/api/work-tasks/route.ts");

  // Reject admin invitations.
  const badInvite = await members.POST(json("http://local.test/api/members", "POST", {
    organizationId: org, email: "boss2@example.invalid", organizationRole: "admin",
  }));
  assert.equal(badInvite.status, 400);

  // Invite technician with pre-assigned projectA.
  const techInviteRes = await members.POST(json("http://local.test/api/members", "POST", {
    organizationId: org, email: "tech1@example.invalid", organizationRole: "technician", projectId: projectA,
  }));
  assert.equal(techInviteRes.status, 201);
  const { invitation } = await techInviteRes.json();
  assert.equal(invitation.organization_role, "technician");
  assert.equal(invitation.project_id, projectA);
  assert.equal(invitation.project_name, "已分配空间");

  const token = new URL(invitation.accept_url, "http://local.test").searchParams.get("token");
  const acceptRes = await accept.POST(json("http://local.test/api/invitations/accept", "POST", {
    token, displayName: "李技术", password: "synthetic-tech-password", confirmation: "synthetic-tech-password",
  }));
  assert.equal(acceptRes.status, 200);
  const accepted = await acceptRes.json();
  assert.equal(accepted.organizationRole, "technician");
  assert.equal(accepted.projectId, projectA);

  const tech = f.sqlite.prepare("SELECT id FROM users WHERE email = 'tech1@example.invalid'").get();
  assert.equal(f.sqlite.prepare("SELECT role FROM organization_members WHERE organization_id=? AND user_id=?").get(org, tech.id).role, "technician");

  // Admin can assign a task to technician in assigned space, and project member_count includes technician.
  const taskRes = await workTasks.POST(json("http://local.test/api/work-tasks", "POST", {
    organizationId: org, projectId: projectA, assigneeUserId: tech.id, taskType: "custom",
    title: "检查分析队列", dueAt: "2099-01-01T00:00:00.000Z",
  }));
  assert.equal(taskRes.status, 201);

  const adminProjects = await (await projects.GET(new Request(`http://local.test/api/projects?organizationId=${org}`))).json();
  assert.equal(adminProjects.projects.find(p => p.id === projectA).member_count, 1);

  // Admin can toggle non-admin between technician and member, assign/remove spaces, suspend/remove, never promote to admin.
  const promoteDenied = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, role: "admin", status: "active",
  }));
  assert.equal(promoteDenied.status, 409);

  const toMember = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, role: "member", status: "active",
  }));
  assert.equal(toMember.status, 200);

  const backToTech = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, role: "technician", status: "active",
  }));
  assert.equal(backToTech.status, 200);

  const assignB = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, projectId: projectB, projectAction: "assign",
  }));
  assert.equal(assignB.status, 200);
  const removeB = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, projectId: projectB, projectAction: "remove",
  }));
  assert.equal(removeB.status, 200);

  // Verify technician project scoping and work-task board.
  f.identity.userId = tech.id;
  const techProjects = await (await projects.GET(new Request(`http://local.test/api/projects?organizationId=${org}`))).json();
  assert.deepEqual(techProjects.projects.map(p => p.id), [projectA]);
  assert.equal(techProjects.organizationRole, "technician");

  const techBoard = await (await workTasks.GET(new Request(`http://local.test/api/work-tasks?organizationId=${org}`))).json();
  assert.equal(techBoard.canAssign, false);
  assert.equal(techBoard.workTasks.length, 1);

  // Admin can suspend and restore technician.
  f.identity.userId = owner.userId;
  const suspendRes = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, role: "technician", status: "suspended",
  }));
  assert.equal(suspendRes.status, 200);
  const restoreRes = await members.PATCH(json("http://local.test/api/members", "PATCH", {
    organizationId: org, memberId: tech.id, role: "technician", status: "active",
  }));
  assert.equal(restoreRes.status, 200);
});

test("technician accesses platform ops and company settings/models but not admin-only mutations", async t => {
  const { f, owner, org, json } = await setup(t);
  const now = new Date().toISOString();
  const techId = crypto.randomUUID(), memberId = crypto.randomUUID();
  const addMember = (id, email, role) => {
    f.sqlite.prepare("INSERT INTO users (id, auth_subject, email, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)").run(id, id, email, role, now, now);
    f.sqlite.prepare("INSERT INTO organization_members (id, organization_id, user_id, role, status, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)").run(crypto.randomUUID(), org, id, role, owner.userId, owner.userId, now, now);
  };
  addMember(techId, "tech@example.invalid", "technician");
  addMember(memberId, "member@example.invalid", "member");

  const platformOps = f.load("app/api/platform-ops/route.ts");
  const operations = f.load("app/api/operations/route.ts");
  const modelSettings = f.load("app/api/model-settings/route.ts");
  const tikhubSettings = f.load("app/api/tikhub-settings/route.ts");
  const mediaRepair = f.load("app/api/operations/media-repair/route.ts");
  const members = f.load("app/api/members/route.ts");
  const projects = f.load("app/api/projects/route.ts");
  const workTasks = f.load("app/api/work-tasks/route.ts");

  // Platform operations: only technician allowed; admin and member denied with TECHNICIAN_REQUIRED.
  for (const [id, expected] of [[owner.userId, 403], [memberId, 403], [techId, 200]]) {
    f.identity.userId = id;
    const res = await platformOps.GET(new Request(`http://local.test/api/platform-ops?organizationId=${org}`));
    assert.equal(res.status, expected);
    if (expected === 403) assert.equal((await res.json()).error.code, "TECHNICIAN_REQUIRED");
  }

  // Technician allowed on settings read, model/TikHub config, and media repair.
  f.identity.userId = techId;
  assert.equal((await operations.GET(new Request(`http://local.test/api/operations?organizationId=${org}`))).status, 200);
  assert.equal((await modelSettings.GET(new Request(`http://local.test/api/model-settings?organizationId=${org}`))).status, 200);
  assert.equal((await modelSettings.PUT(json("http://local.test/api/model-settings", "PUT", {
    organizationId: org, roles: { analysisText: { provider: "fixture", baseUrl: "https://models.example.invalid/v1", model: "tech-model" } },
  }))).status, 200);
  assert.equal((await tikhubSettings.GET(new Request(`http://local.test/api/tikhub-settings?organizationId=${org}`))).status, 200);
  assert.equal((await tikhubSettings.PUT(json("http://local.test/api/tikhub-settings", "PUT", {
    organizationId: org, version: 0, apiKey: "synthetic-tech-tikhub",
  }))).status, 200);
  assert.equal((await mediaRepair.POST(json("http://local.test/api/operations/media-repair", "POST", {
    organizationId: org, dryRun: true,
  }))).status, 200);

  // Technician denied on admin-only mutations.
  assert.equal((await operations.PATCH(json("http://local.test/api/operations", "PATCH", { organizationId: org, name: "新公司名" }))).status, 403);
  assert.equal((await members.GET(new Request(`http://local.test/api/members?organizationId=${org}`))).status, 403);
  assert.equal((await members.POST(json("http://local.test/api/members", "POST", { organizationId: org, email: "x@example.invalid", organizationRole: "member" }))).status, 403);
  assert.equal((await members.PATCH(json("http://local.test/api/members", "PATCH", { organizationId: org, memberId, role: "technician", status: "active" }))).status, 403);
  assert.equal((await projects.POST(json("http://local.test/api/projects", "POST", { organizationId: org, name: "新空间" }))).status, 403);
  assert.equal((await workTasks.POST(json("http://local.test/api/work-tasks", "POST", {
    organizationId: org, assigneeUserId: memberId, taskType: "custom", title: "越权任务", dueAt: "2099-01-01T00:00:00.000Z",
  }))).status, 403);

  // Regular member denied on settings, models, TikHub, and media repair.
  f.identity.userId = memberId;
  assert.equal((await operations.GET(new Request(`http://local.test/api/operations?organizationId=${org}`))).status, 403);
  assert.equal((await modelSettings.GET(new Request(`http://local.test/api/model-settings?organizationId=${org}`))).status, 403);
  assert.equal((await tikhubSettings.GET(new Request(`http://local.test/api/tikhub-settings?organizationId=${org}`))).status, 403);
  assert.equal((await mediaRepair.POST(json("http://local.test/api/operations/media-repair", "POST", { organizationId: org, dryRun: true }))).status, 403);
});

test("local fallback overview works without SERVER_OPERATIONS_OVERVIEW for technicians only", async t => {
  const { f, owner, org } = await setup(t);
  f.mockModule("cloudflare:workers", { env: { DELIVERY_MODE: "1", MEDIA: {} } });
  const now = new Date().toISOString();
  const techId = crypto.randomUUID(), memberId = crypto.randomUUID();
  const addMember = (id, email, role) => {
    f.sqlite.prepare("INSERT INTO users (id, auth_subject, email, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)").run(id, id, email, role, now, now);
    f.sqlite.prepare("INSERT INTO organization_members (id, organization_id, user_id, role, status, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)").run(crypto.randomUUID(), org, id, role, owner.userId, owner.userId, now, now);
  };
  addMember(techId, "localtech@example.invalid", "technician");
  addMember(memberId, "localmember@example.invalid", "member");

  const platformOps = f.load("app/api/platform-ops/route.ts");
  for (const id of [owner.userId, memberId]) {
    f.identity.userId = id;
    const res = await platformOps.GET(new Request(`http://local.test/api/platform-ops?organizationId=${org}`));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "TECHNICIAN_REQUIRED");
  }

  f.identity.userId = techId;
  const res = await platformOps.GET(new Request(`http://local.test/api/platform-ops?organizationId=${org}`));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.queue.total, 0);
  assert.equal(data.queue.limit, 50);
  assert.equal(data.states.web, "ok");
  assert.equal(data.states.database, "ok");
  assert.equal(data.states.media, "ok");
  assert.equal(data.cpu, null);
  assert.equal(data.memory, null);
  assert.equal(data.disk, null);
  assert.equal(data.capacity, null);
  assert.deepEqual(data.history, []);
});

test("AppShell gates members, settings, and platform ops by role and MemberManager denies non-admins", async () => {
  const [shell, members, settings] = await Promise.all([
    readFile(new URL("../components/AppShell.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/MemberManager.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/SystemOperations.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(shell, /canAccessCompanySettings/);
  assert.match(shell, /canViewPlatformOperations/);
  assert.match(shell, /showOperations = context\.isTechnician && context\.organizationId === scope\.organizationId/);
  assert.match(shell, /context\.companyAdmin && navigationLink\(\{ href: "\/members"/);
  assert.match(shell, /context\.canAccessSettings && navigationLink\(\{ href: "\/settings"/);
  assert.match(shell, /showOperations && navigationLink\(\{ href: "\/platform-ops"/);
  assert.match(members, /organization\.role === "admin"/);
  assert.match(members, /仅公司管理员可查看成员与权限/);
  assert.match(settings, /canViewPlatformOperations\(data\.organizationRole\) && <EnvironmentSetupPanel/);
});
