// Real production entry and SQLite with an isolated, disposable installation.
// Never open LIMING_HOME from the caller, .dev.vars or the Windows dev database.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runContentLifecycleChecks } from "../scripts/content-lifecycle-checks.mjs";
import { databaseAdapter, openDatabase } from "./sqlite.mjs";
import { readRelease, root } from "./release.mjs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const base = realpathSync(tmpdir());
const home = mkdtempSync(path.join(base, "liming-server-smoke-"));
const manage = action => execFileSync(process.execPath, ["server/manage.mjs", action], {
  env: { ...process.env, LIMING_HOME: home }, cwd: root, windowsHide: true, encoding: "utf8",
});
const { migrations } = readRelease();
let app, sqlite;

// Use a fresh Node process on each start, just as systemd does. The server
// entry and its lazy route modules are singletons for a process lifetime.
async function launch() {
  const child = spawn(process.execPath, ["server/start.mjs", "--port", "0"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, LIMING_HOME: home, LIMING_STATUS_DIR: path.join(home, "status"),
      LOCAL_DEV_AUTH: "1", TRUST_FORWARDED_IDENTITY: "1" },
  });
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill(), 20000);
  let message = "";
  child.stderr.on("data", bytes => { message = (message + bytes).slice(-2000); });
  for await (const line of createInterface({ input: child.stdout })) {
    const match = line.match(/^Liming server ready (http:\/\/127\.0\.0\.1:\d+) /);
    if (!match) continue;
    clearTimeout(timer);
    return { origin: match[1], async stop() { child.kill(); await closed; } };
  }
  clearTimeout(timer);
  await closed;
  throw new Error("Server exited before readiness. " + message);
}

async function http(route, { user, method = "GET", body, headers = {} } = {}) {
  const outgoing = new Headers(headers);
  if (user?.cookie) outgoing.set("cookie", user.cookie);
  if (body && !(body instanceof FormData)) {
    outgoing.set("content-type", "application/json");
    body = JSON.stringify(body);
  }
  const response = await fetch(app.origin + route, {
    method, headers: outgoing, body, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  return { status: response.status, data, headers: response.headers, route };
}
function expect(response, status) {
  assert.equal(response.status, status, response.route + " " + JSON.stringify(response.data?.error));
  return response.data;
}

function analyzer(mode) {
  const python = process.env.LIMING_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
  execFileSync(python, ["-B", "server/media-smoke.py", home, app.origin, mode], {
    cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true,
    env: { ...process.env, PYTHONPATH: path.join(root, "services/analyzer"), PYTHONUTF8: "1",
      NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  });
}

try {
  manage("init");
  manage("status");
  assert.match(manage("migrate"), /added: 0/);
  const setupCode = readFileSync(path.join(home, "setup-code.txt"), "utf8").trim();
  app = await launch();
  assert.equal((await fetch(app.origin + "/")).status, 200);
  const privacy = await fetch(app.origin + "/privacy");
  assert.equal(privacy.status, 200);
  assert.match(await privacy.text(), /服务器存储/);
  const health = expect(await http("/api/health"), 200);
  assert.deepEqual(health, { status: "ok" });
  const summary = JSON.parse(readFileSync(path.join(home, "status", "summary.json"), "utf8"));
  assert.equal(summary.database, true);
  assert.equal(summary.media, true);
  assert.equal(summary.queue.waiting, 0);
  assert.deepEqual(Object.keys(summary).sort(), ["at", "capacity", "database", "disk", "heartbeat", "media", "queue"]);
  assert.deepEqual(Object.keys(summary.capacity).sort(), ["limit", "max", "reason"]);
  assert.equal(summary.capacity.limit, 1);
  assert.ok(migrations.length > 0);
  assert.ok(expect(await http("/api/first-run"), 200).setupRequired);
  expect(await http("/api/auth/session", { headers: {
    "oai-authenticated-user-id": "owner", "oai-authenticated-user-email": "owner@example.invalid",
  } }), 401);
  const password = randomBytes(20).toString("hex");
  const email = "server-admin@example.invalid";
  const body = { companyName: "隔离验收公司", administratorName: "测试管理员", email, password, confirmation: password, setupCode };
  expect(await http("/api/first-run", { method: "POST", body: { ...body, setupCode: "wrong" } }), 403);
  const setups = await Promise.all([1, 2].map(() => http("/api/first-run", { method: "POST", body })));
  assert.deepEqual(setups.map(row => row.status).sort(), [201, 409]);
  const { organizationId: org, userId: id } = setups.find(row => row.status === 201).data.installation;
  async function login(account) {
    const reply = await http("/api/auth/session", { method: "POST", body: { email: account, password } });
    expect(reply, 200);
    const cookie = reply.headers.get("set-cookie").split(";")[0];
    assert.match(cookie, /^liming_session=/);
    return cookie;
  }
  const user = { org, id, cookie: await login(email) };
  user.project = expect(await http("/api/projects", { method: "POST", user, body: { organizationId: org, name: "验收空间" } }), 201).project.id;
  const scope = "?organizationId=" + org;
  expect(await http("/api/dashboard" + scope, { user }), 200);
  const company = expect(await http("/api/operations" + scope, { user }), 200);
  assert.ok(company.capacity && company.usage);
  assert.deepEqual(Object.keys(company.services).sort(), ["contentModelConfigured", "localPasswordConfigured", "models"]);
  expect(await http("/api/analyzer-environment" + scope, { user }), 403);
  expect(await http("/api/analyzer-environment", { user, method: "POST", body: { action: "start", organizationId: org } }), 403);
  sqlite = openDatabase(path.join(home, "workbench.sqlite"));
  const db = databaseAdapter(sqlite);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM authorized_knowledge_atoms").get().n, 4176);
  const other = "unassigned@example.invalid";
  await db.batch([
    db.prepare(`INSERT INTO users(id,auth_subject,email,display_name,status,created_at,updated_at)
      SELECT 'other','local:other',?,'隔离成员','active',created_at,updated_at FROM users WHERE id=?`).bind(other, id),
    db.prepare(`INSERT INTO local_credentials(user_id,password_salt,password_hash,iterations,created_at,updated_at)
      SELECT 'other',password_salt,password_hash,iterations,created_at,updated_at FROM local_credentials WHERE user_id=?`).bind(id),
    db.prepare(`INSERT INTO organization_members(id,organization_id,user_id,role,status,created_by,updated_by,created_at,updated_at)
      SELECT 'other-member',organization_id,'other','member','active',created_by,updated_by,created_at,updated_at
      FROM organization_members WHERE user_id=?`).bind(id),
  ]);
  const unassigned = { cookie: await login(other) };
  assert.deepEqual(expect(await http("/api/projects" + scope, { user: unassigned }), 200).projects, []);
  await runContentLifecycleChecks({ db, http, expect, users: { 0: user, 10: unassigned } });
  console.log("PASS account setup, access isolation, concurrent revisions, review and publication");

  const role = { provider: "openai", baseUrl: "https://example.invalid/v1", model: "fixture", apiKey: "isolated-fixture-key" };
  expect(await http("/api/model-settings", { method: "PUT", user, body: { organizationId: org,
    roles: { analysisText: role, visualUnderstanding: { ...role, model: "vision-fixture" } } } }), 200);
  if (process.env.LIMING_ANALYZER_PYTHON) {
    const idle = spawnSync(process.env.LIMING_ANALYZER_PYTHON, ["-B", "server/analyzer.py", "--once"], {
      cwd: root, encoding: "utf8", windowsHide: true, timeout: 30000,
      env: { ...process.env, LIMING_HOME: home, PORT: new URL(app.origin).port, PYTHONUTF8: "1" },
    });
    assert.equal(idle.status, 2, idle.error?.message || idle.stderr); // Healthy worker, empty queue.
    assert.equal(sqlite.prepare("SELECT count(*) n FROM analyzer_workers WHERE status='online'").get().n, 1);
    // --once bypasses the continuous scheduler. Confirm two live polls from
    // the production entrypoint before creating any media or loading models.
    const scheduler = spawn(process.env.LIMING_ANALYZER_PYTHON, ["-B", "server/analyzer.py", "--idle-seconds", "0.5"], {
      cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, LIMING_HOME: home, PORT: new URL(app.origin).port,
        ANALYZER_WORKER_ID: "scheduler-smoke", PYTHONUTF8: "1" },
    });
    const closed = once(scheduler, "close");
    try {
      const seen = sqlite.prepare("SELECT started_at, last_seen_at FROM analyzer_workers WHERE worker_id='scheduler-smoke'");
      const deadline = Date.now() + 15000;
      for (;;) {
        const row = seen.get();
        if (row && row.last_seen_at > row.started_at) break;
        assert.ok(scheduler.exitCode === null && Date.now() < deadline, "Scheduler did not poll the real claim route twice");
        await delay(100);
      }
      assert.equal(sqlite.prepare("SELECT count(*) n FROM analyzer_workers WHERE worker_id LIKE 'scheduler-smoke:slot-%'").get().n, 0);
    } finally {
      scheduler.kill();
      await closed;
    }
    console.log("PASS bundled analyzer entrypoint, authentication, idle dispatcher and repeated polling");
  }
  analyzer("start");
  const clip = readFileSync(path.join(home, "sample.mp4"));
  const form = new FormData();
  form.append("file", new Blob([clip], { type: "video/mp4" }), "sample.mp4");
  const upload = await http("/api/videos/upload", { method: "POST", user, body: form,
    headers: { "x-organization-id": org, "x-project-id": user.project } });
  const uploadId = expect(upload, 202).video.id;
  analyzer("upload");
  const link = await http("/api/videos/from-url", { method: "POST", user, body: {
    organizationId: org, projectId: user.project, url: "https://www.douyin.com/video/1234567890123456789" } });
  const linkId = expect(link, 202).video.id;
  analyzer("url");
  const videos = expect(await http("/api/videos" + scope + "&projectId=" + user.project, { user }), 200);
  assert.deepEqual(Object.keys(videos.service).sort(), ["available", "canManageCookies", "checkedAt", "uploadedCookieConfigured"]);
  assert.equal("hostLimit" in videos.queue, false);
  const media = [uploadId, linkId].map(videoId => "/api/videos/" + videoId + "/media" + scope + "&projectId=" + user.project);
  const play = (route, range) => fetch(app.origin + route, {
    headers: { cookie: user.cookie, ...(range && { range }) }, signal: AbortSignal.timeout(10000),
  });
  for (const route of media) {
    expect(await http(route), 401);
    expect(await http(route, { user: unassigned }), 403);
    const partial = await play(route, "bytes=15-49");
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 15-49/" + clip.length);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), clip.subarray(15, 50));
    const suffix = await play(route, "bytes=-32");
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), clip.subarray(-32));
    const invalid = await play(route, "bytes=" + clip.length + "-");
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get("content-range"), "bytes */" + clip.length);
    await invalid.body.cancel();
  }
  console.log("PASS upload, collected source replay, analyzer client, keyframes, subtitles, protected range playback");
  await assert.rejects(launch(), /already running/);
  expect(await http("/api/auth/session", { user }), 200);
  await app.stop();
  app = null;
  sqlite.close();
  sqlite = null;
  manage("migrate");
  app = await launch();
  assert.equal(expect(await http("/api/first-run"), 200).setupRequired, false);
  expect(await http("/api/auth/session", { user }), 401);
  user.cookie = await login(email);
  assert.equal(expect(await http("/api/projects" + scope, { user }), 200).projects[0].id, user.project);
  sqlite = openDatabase(path.join(home, "workbench.sqlite"));
  assert.equal(sqlite.prepare("SELECT count(*) n FROM content_items WHERE status='published'").get().n, 1);
  for (const route of media) {
    const full = await play(route);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), clip);
  }
  assert.equal(sqlite.prepare("SELECT count(*) n FROM video_analyses").get().n, 2);
  assert.equal(sqlite.prepare("SELECT count(*) n FROM video_transcripts").get().n, 2);
  for (const kind of ["source_video", "keyframe", "subtitle"]) {
    assert.equal(sqlite.prepare("SELECT count(*) n FROM media_assets WHERE status='active' AND kind=?").get(kind).n, 2);
  }
  const marker = path.join(home, "media", ".store-id");
  renameSync(marker, marker + ".test");
  expect(await http("/api/health"), 503);
  expect(await http("/api/live"), 200);
  renameSync(marker + ".test", marker);
  expect(await http("/api/health"), 200);
  sqlite.exec("DELETE FROM server_migrations WHERE position=1");
  expect(await http("/api/health"), 503);
  expect(await http("/api/live"), 200);
  console.log("PASS restart, durable videos and reports, storage health, readiness and liveness");
} finally {
  sqlite?.close();
  await app?.stop();
  assert.equal(path.dirname(realpathSync(home)), base);
  assert.match(path.basename(home), /^liming-server-smoke-[a-zA-Z0-9]+$/);
  rmSync(home, { recursive: true });
}
