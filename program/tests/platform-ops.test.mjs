import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { initialize, pathsFor } from "../server/installation.mjs";
import { manifestPath, readRelease } from "../server/release.mjs";
import { startServer } from "../server/start.mjs";

test("workbench overview uses current technician membership, serves only shared metrics and needs no operator service", {
  skip: !existsSync(manifestPath) && "requires npm run build",
}, async t => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "liming-overview-"));
  const paths = pathsFor(home, true);
  let server;
  t.after(async () => {
    await server?.stop();
    rmSync(home, { recursive: true, force: true });
  });
  initialize(paths, readRelease().migrations);
  server = await startServer({ home, port: 0, statusDir: path.join(home, "status") });
  const post = (route, body, headers = {}) => fetch(server.origin + route, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const email = "admin@example.invalid", password = randomBytes(24).toString("hex");
  const setup = await post("/api/first-run", {
    companyName: "隔离测试", administratorName: "测试管理员", email, password, confirmation: password,
    setupCode: readFileSync(paths.code, "utf8").trim(),
  });
  assert.equal(setup.status, 201);
  const { installation: { organizationId } } = await setup.json();
  const session = await post("/api/auth/session", { email, password });
  const adminCookie = session.headers.get("set-cookie").split(";")[0];
  const endpoint = server.origin + "/api/platform-ops";
  const url = endpoint + "?organizationId=" + organizationId;

  // Company admin (boss) no longer has access to platform operations.
  assert.equal((await fetch(url, { headers: { cookie: adminCookie } })).status, 403);

  // Invite and accept a technician account through the real endpoints.
  const techEmail = "tech@example.invalid", techPassword = randomBytes(24).toString("hex");
  const invite = await post("/api/members", {
    organizationId, email: techEmail, organizationRole: "technician",
  }, { cookie: adminCookie });
  assert.equal(invite.status, 201);
  const { invitation } = await invite.json();
  assert.equal(invitation.organization_role, "technician");
  const token = new URL(invitation.accept_url, server.origin).searchParams.get("token");
  const accepted = await post("/api/invitations/accept", {
    token, displayName: "测试技术", password: techPassword, confirmation: techPassword,
  });
  assert.equal(accepted.status, 200);
  const cookie = accepted.headers.get("set-cookie").split(";")[0];
  const get = (target = url) => fetch(target, { headers: { cookie } });

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await get(endpoint)).status, 400);
  assert.equal((await get(endpoint + "?organizationId=" + randomUUID())).status, 403);
  const result = await get();
  assert.equal(result.status, 200);
  assert.match(result.headers.get("cache-control"), /no-store/);
  const data = await result.json();
  assert.equal(data.queue.total, 0);
  assert.equal(data.queue.limit, 50);
  assert.equal(data.states.database, "ok");
  assert.equal(data.states.web, "ok");
  assert.equal(data.capacity.limit, 1);
  assert.equal(data.sampleAt, (await (await get()).json()).sampleAt);
  assert.deepEqual(Object.keys(data).sort(), ["analyzer", "at", "capacity", "cores", "cpu", "database",
    "disk", "heartbeat", "history", "media", "memory", "queue", "sampleAt", "states", "uptime"]);
  assert.ok(!JSON.stringify(data).includes(organizationId));
  assert.ok(!JSON.stringify(data).includes(email));
  assert.ok(!JSON.stringify(data).includes(techEmail));
  assert.ok(!(await fetch(url, { method: "POST", headers: { cookie } })).ok);

  const db = new DatabaseSync(paths.db);
  try {
    const techUser = db.prepare("SELECT id FROM users WHERE email=?").get(techEmail);
    db.prepare("UPDATE organization_members SET role='member' WHERE organization_id=? AND user_id=?").run(organizationId, techUser.id);
    assert.equal((await get()).status, 403);
    db.prepare("UPDATE organization_members SET role='technician' WHERE organization_id=? AND user_id=?").run(organizationId, techUser.id);
    assert.equal((await get()).status, 200);
    db.exec("DELETE FROM local_sessions");
    assert.equal((await get()).status, 401);
  } finally { db.close(); }
});
