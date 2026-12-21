import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserOrigin, openAccounts, totp } from "../server/ops/auth.mjs";
import { startOperations } from "../server/ops/start.mjs";
import { createMonitor, projectStatus } from "../server/ops/monitor.mjs";
import { collectSummary } from "../server/ops/summary.mjs";
import { embeddedPath, operationsOrigin, workbenchOrigin } from "../server/ops/entry.mjs";

function fixture(t) {
  const base = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(base, "liming-ops-test-"));
  let now = Date.now() - 120000;
  const accounts = openAccounts(home, () => now);
  const cleanup = [];
  t.after(async () => {
    for (const stop of cleanup) await stop();
    accounts.close();
    assert.equal(path.dirname(realpathSync(home)), base);
    assert.match(path.basename(home), /^liming-ops-test-[a-zA-Z0-9]+$/);
    rmSync(home, { recursive: true });
  });
  return { home, accounts, cleanup, step: () => Math.floor(now / 30000), advance: ms => { now += ms; } };
}

function decode(code) {
  const bits = Array.from(code, c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  return Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
}
const password = "only-an-isolated-fixture";
async function activate(f, name) {
  const ticket = f.accounts.manage("invite", name);
  const pair = await f.accounts.authenticate("pair", { ticket });
  assert.equal(pair.name, name);
  assert.match(pair.qr, /^data:image\/gif;base64,/);
  const secret = decode(pair.secret);
  const otp = totp(secret, f.step());
  const { token } = await f.accounts.authenticate("activate", { ticket: pair.proof, otp, password, control: true });
  return { ticket, token, otp, secret };
}

test("only a fresh server can issue the first operator link and one browser can redeem it", async t => {
  const f = fixture(t);
  const { accounts } = f;
  const old = accounts.manage("open");
  const ticket = accounts.manage("open");
  assert.notEqual(ticket, old);
  await assert.rejects(accounts.authenticate("pair", { ticket: old }), { status: 400 });
  const pair = await accounts.authenticate("pair", { ticket });
  assert.equal(pair.name, "liming.ops");
  assert.notEqual(ticket, pair.proof);
  const otp = totp(decode(pair.secret), f.step());
  await assert.rejects(accounts.authenticate("pair", { ticket }), { status: 400 });
  await assert.rejects(accounts.authenticate("pair", { ticket: pair.proof }), { status: 400 });
  await assert.rejects(accounts.authenticate("activate", { ticket, password, otp }), { status: 400 });
  await assert.rejects(accounts.authenticate("activate", { ticket: pair.proof, password: "short", otp }), { status: 400 });
  const { token } = await accounts.authenticate("activate", { ticket: pair.proof, password, otp, control: true, name: "another" });
  await assert.rejects(accounts.authenticate("activate", { ticket: pair.proof, password, otp }), { status: 400 });
  assert.equal(accounts.manage("open"), null);
  assert.equal(accounts.session(token).control, false);
  const restarted = openAccounts(f.home, () => f.step() * 30000);
  try {
    assert.equal(restarted.manage("open"), null);
    assert.equal(restarted.session(token).name, "liming.ops");
    assert.throws(() => restarted.manage("invite", "liming.ops"));
    restarted.manage("disable", "liming.ops");
    assert.equal(restarted.manage("open"), null);
  } finally { restarted.close(); }
  const history = JSON.stringify(accounts.history());
  for (const value of [ticket, old, pair.secret, pair.proof, token, password]) assert.ok(!history.includes(value));
});

test("reissue and expiration invalidate unfinished pairings without replacing a colleague's invitation", async t => {
  const f = fixture(t);
  const { accounts } = f;
  const invite = accounts.manage("invite", "colleague");
  assert.equal(accounts.manage("open"), null);
  const first = await accounts.authenticate("pair", { ticket: invite });
  const another = accounts.manage("invite", "colleague");
  await assert.rejects(accounts.authenticate("activate", { ticket: first.proof, password, otp: totp(decode(first.secret), f.step()) }), { status: 400 });
  f.advance(29 * 60000);
  const pair = await accounts.authenticate("pair", { ticket: another });
  f.advance(60_000);
  await assert.rejects(accounts.authenticate("activate", { ticket: pair.proof, password, otp: totp(decode(pair.secret), f.step()) }), { status: 400 });
  assert.deepEqual(accounts.manage("list"), []);
});

test("only the dedicated read-only document can be framed by the private workbench", async t => {
  const f = fixture(t);
  const tunnel = new URL(operationsOrigin);
  const config = { home: f.home, statusDir: f.home, port: 0, webPort: 3000, tunnelPort: Number(tunnel.port) };
  const ops = await startOperations(config);
  f.cleanup.push(() => ops.stop());
  function documentAt(origin, path, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, { headers: { host: tunnel.host, ...headers } }, res => {
        let html = "";
        res.on("data", chunk => { html += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, html }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const embedded = await documentAt(ops.origin, embeddedPath);
  assert.equal(embedded.status, 200);
  assert.equal(embedded.headers["cache-control"], "no-store");
  assert.equal(embedded.headers["x-frame-options"], undefined);
  assert.ok(embedded.headers["content-security-policy"].includes("frame-ancestors " + workbenchOrigin + ";"));
  assert.ok(embedded.html.includes('data-workbench="' + workbenchOrigin + '"'));
  const standalone = await documentAt(ops.origin, "/");
  assert.equal(standalone.headers["x-frame-options"], "DENY");
  assert.match(standalone.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.doesNotMatch(standalone.html, /data-workbench/);
  assert.equal((await documentAt(ops.origin, embeddedPath, { origin: "https://other.invalid" })).status, 403);
  assert.equal((await documentAt(ops.origin, embeddedPath, { "x-forwarded-host": tunnel.host })).status, 403);
  assert.equal((await fetch(ops.origin + embeddedPath)).status, 404);
  const privileged = await startOperations({ ...config, allowRestart: true });
  f.cleanup.push(() => privileged.stop());
  assert.equal((await documentAt(privileged.origin, embeddedPath)).status, 404);
  assert.deepEqual(f.accounts.manage("list"), []);
});

test("SSH forwarding accepts only paired loopback origins and cannot issue an invitation", async t => {
  const f = fixture(t);
  const config = { home: f.home, statusDir: f.home, port: 0, webPort: 3000 };
  const tunnel = browserOrigin(13100);
  for (const port of [0, 22, 65536, "13100/path", NaN]) assert.throws(() => browserOrigin(port));
  await assert.rejects(startOperations({ ...config, tunnelPort: 3000 }));
  await assert.rejects(startOperations({ ...config, local: true, tunnelPort: 13100 }));
  const ops = await startOperations({ ...config, tunnelPort: 13100 });
  f.cleanup.push(() => ops.stop());
  function viaTunnel(route, data, origin = tunnel, host = tunnel, extra = {}) {
    return new Promise((resolve, reject) => {
      const req = request(ops.origin + "/ops/" + route, {
        method: "POST", headers: { host: new URL(host).host, origin, "content-type": "application/json", ...extra },
      }, res => {
        let body = "";
        res.on("data", part => { body += part; });
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
      });
      req.once("error", reject);
      req.end(JSON.stringify(data));
    });
  }
  for (const route of ["open", "invite", "reset", "grant"]) assert.equal((await viaTunnel(route, {})).status, 401);
  const ticket = f.accounts.manage("open");
  const file = path.join(f.home, "activate-liming.ops.txt");
  writeFileSync(file, ticket + "\n");
  assert.equal((await viaTunnel("pair", { ticket }, ops.origin)).status, 403);
  assert.equal((await viaTunnel("pair", { ticket }, tunnel, ops.origin)).status, 403);
  const fake = "http://example.org:13100";
  assert.equal((await viaTunnel("pair", { ticket }, fake, fake)).status, 403);
  assert.equal((await viaTunnel("pair", { ticket }, tunnel, tunnel, { "x-forwarded-host": "example.org" })).status, 403);
  const response = await viaTunnel("pair", { ticket });
  assert.equal(response.status, 200);
  assert.equal(response.json.local, false);
  assert.equal(existsSync(file), false);
  const { proof, secret } = response.json;
  const otp = totp(decode(secret), Math.floor(Date.now() / 30000));
  const login = await viaTunnel("activate", { ticket: proof, password, otp });
  assert.equal(login.status, 200);
  const auth = { authorization: "Bearer " + login.json.token };
  assert.equal((await viaTunnel("status", {}, tunnel, tunnel, auth)).json.user.control, false);
  assert.equal((await viaTunnel("invite", {}, tunnel, tunnel, auth)).status, 404);
  assert.equal((await viaTunnel("pair", { ticket })).status, 400);
});

test("server enrollment cannot be redirected into CI logs or issued by a noninteractive link command", t => {
  const f = fixture(t);
  const cli = fileURLToPath(new URL("../server/ops/account.mjs", import.meta.url));
  for (const args of [["open"], ["--link", "invite", "another"], ["--link", "--file", "open"], ["invite", "another"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { windowsHide: true, encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: args.length === 2 ? "true" : "", LIMING_OPS_HOME: f.home, LIMING_HOME: "" } });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /私有交互终端/);
  }
  assert.deepEqual(f.accounts.history(), []);
});

test("TOTP matches RFC 6238, enrollment is host-issued, single use and time limited", async t => {
  assert.equal(totp(Buffer.from("12345678901234567890"), 1), "287082");
  const f = fixture(t);
  const { accounts } = f;
  await assert.rejects(accounts.authenticate("pair", { ticket: "unissued" }), { status: 400 });
  const { ticket, token, otp, secret } = await activate(f, "viewer");
  assert.equal(accounts.session(token).control, false);
  await assert.rejects(accounts.authenticate("pair", { ticket }), { status: 400 });
  await assert.rejects(accounts.authenticate("login", { name: "viewer", password, otp }), { status: 401 });
  assert.throws(() => accounts.authorize(token, otp, "web"), { status: 403 });
  const next = accounts.manage("invite", "second");
  f.advance(31 * 60000);
  await assert.rejects(accounts.authenticate("pair", { ticket: next }), { status: 400 });
  const login = await accounts.authenticate("login", { name: "viewer", password, otp: totp(secret, f.step()) });
  assert.throws(() => accounts.session(token), { status: 401 });
  f.advance(61 * 60000);
  assert.throws(() => accounts.session(login.token), { status: 401 });
  const history = JSON.stringify(accounts.history());
  for (const sensitive of [ticket, token, password, next]) assert.ok(!history.includes(sensitive));
});

test("elevation, revocation, reset and disable invalidate previous sessions and codes", async t => {
  const f = fixture(t);
  const { accounts } = f;
  const { token, secret } = await activate(f, "team.ops");
  accounts.manage("grant", "team.ops");
  assert.throws(() => accounts.session(token), { status: 401 });
  f.advance(30000);
  const credentials = { name: "team.ops", password, otp: totp(secret, f.step()) };
  const authorized = await accounts.authenticate("login", credentials);
  assert.equal(accounts.session(authorized.token).control, true);
  assert.throws(() => accounts.authorize(authorized.token, credentials.otp, "web"), { status: 401 });
  f.advance(30000);
  accounts.authorize(authorized.token, totp(secret, f.step()), "web");
  accounts.manage("revoke", "team.ops");
  assert.throws(() => accounts.session(authorized.token), { status: 401 });
  const newTicket = accounts.manage("reset", "team.ops");
  f.advance(30000);
  await assert.rejects(accounts.authenticate("login", { ...credentials, otp: totp(secret, f.step()) }), { status: 401 });
  accounts.manage("disable", "team.ops");
  await assert.rejects(accounts.authenticate("pair", { ticket: newTicket }), { status: 400 });
  assert.ok(accounts.history().some(x => x.action === "disable"));
});

function queueFixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY);
    CREATE TABLE analyzer_workers(status TEXT,last_seen_at TEXT);
    CREATE TABLE videos(id TEXT PRIMARY KEY,organization_id TEXT,project_id TEXT,deleted_at TEXT);
    INSERT INTO videos VALUES ('a','private-org','p',NULL), ('b','other-org','q',NULL), ('c','private-org','p','removed');
    CREATE TABLE analysis_jobs(id INTEGER PRIMARY KEY, video_id TEXT, organization_id TEXT, project_id TEXT,
      created_by TEXT, status TEXT, lease_expires_at TEXT, last_heartbeat_at TEXT, created_at TEXT, updated_at TEXT);
  `);
  db.exec(readFileSync(new URL("../drizzle/0049_analysis_queue_limits.sql", import.meta.url), "utf8"));
  const insert = db.prepare(`
    INSERT INTO analysis_jobs(video_id,organization_id,project_id,created_by,status,lease_expires_at,
      created_at,updated_at,enqueued_at,recovery_attempt_count)
    SELECT id,organization_id,project_id,?,?,?,?,?,?,? FROM videos WHERE id=?
  `);
  const now = Date.now();
  const ago = seconds => seconds == null ? null : new Date(now - seconds * 1000).toISOString();
  let user = 0;
  const add = (status, { video = "a", lease, enqueued, created = 3600, updated = 0, attempts = 0 } = {}) =>
    insert.run("private-user-" + user++, status, ago(lease), ago(created), ago(updated), ago(enqueued), attempts, video);
  const read = () => collectSummary(db, process.cwd(), () => {}, () => {}, now);
  return { add, read, now };
}

test("platform queue counts each outstanding job once and times the latest wait across projects", t => {
  const { add, read, now } = queueFixture(t);
  assert.equal(read().queue.total, 0);
  add("pending", { enqueued: 95 }); // A manual retry, originally created an hour ago.
  add("pending", { video: "b", created: 120 });
  add("queued", { lease: -60 });
  add("transcribing", { lease: 25 });
  add("cancelled", { lease: -60 });
  add("cancelled", { lease: 0 });
  add("failed");
  add("failed", { updated: 90000 });
  add("completed");
  add("partial");
  const sample = read();
  assert.deepEqual(sample.queue, { waiting: 3, recovering: 1, running: 1, stopping: 1,
    total: 5, maxWaitSeconds: 120, stale: 0, failed: 1 });
  assert.doesNotMatch(JSON.stringify(sample), /private-/);
  add("processing", { lease: 125 });
  add("processing", { lease: 150, attempts: 3 });
  add("pending", { video: "c" });
  const queue = projectStatus(read(), now).queue;
  assert.equal(queue.maxWaitSeconds, 125);
  assert.equal(queue.waiting, 4);
  assert.equal(queue.unclassified, 2);
  assert.equal(queue.total, 8);
  assert.equal(projectStatus(sample, now + 45001).queue, null);
  const invalid = { ...sample.queue, recovering: 10, maxWaitSeconds: "private-title", limit: 99 };
  const filtered = projectStatus({ ...sample, queue: invalid }, now).queue;
  assert.equal(filtered.recovering, undefined);
  assert.equal(filtered.maxWaitSeconds, undefined);
  assert.equal(filtered.limit, 50);
});

test("platform queue warns at the actual admission limit, including busy and stopping slots", async t => {
  const { add, read } = queueFixture(t);
  const monitor = createMonitor({ accounts: { record() {} }, source: read, port: () => 0, local: true });
  t.after(() => monitor.stop());
  add("cancelled", { lease: -3600 });
  add("analyzing", { lease: -3600 });
  for (let i = 0; i < 47; i++) add("pending");
  assert.equal((await monitor.refresh()).states.queue, "ok");
  add("pending", { video: "b" });
  assert.throws(() => add("pending"), /ANALYSIS_HOST_QUEUE_FULL/);
  const full = await monitor.refresh();
  assert.equal(full.queue.waiting, 48);
  assert.equal(full.queue.total, full.queue.limit);
  assert.equal(full.states.queue, "warning");
});

test("operations listener rejects customer sessions, foreign origins, data access and unauthorized controls", async t => {
  const f = fixture(t);
  const fixtureUser = await activate(f, "maintainer");
  const calls = [];
  const sample = { at: Date.now(), database: true, media: true, heartbeat: Date.now(), disk: { free: 20, total: 100 },
    queue: { waiting: 2, running: 0, stopping: 0, failed: 1, stale: 0, title: "private-title" }, email: "private-email" };
  const file = path.join(f.home, "summary.json");
  writeFileSync(file, JSON.stringify(sample));
  assert.equal(projectStatus(sample, Date.now() + 60000).queue, null);
  assert.equal(projectStatus(sample, Date.now() + 60000).database, "unknown");
  const ops = await startOperations({ home: f.home, statusDir: f.home, port: 0, webPort: 0,
    allowRestart: true, restartService: unit => calls.push(unit) });
  f.cleanup.push(() => ops.stop());
  const post = (route, body = {}, token, origin = ops.origin) => fetch(ops.origin + "/ops/" + route, {
    method: "POST", headers: { origin, "content-type": "application/json", cookie: "liming_session=customer-test",
      ...(token && { authorization: "Bearer " + token }) }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(ops.origin + "/")).status, 200);
  assert.equal((await fetch(ops.origin + "/api/videos")).status, 404);
  assert.equal((await fetch(ops.origin + "/api/operations")).status, 404);
  assert.equal((await fetch(ops.origin + "/operators.sqlite")).status, 404);
  assert.equal((await post("status")).status, 401);
  assert.equal((await post("login", {}, null, "http://127.0.0.1:3000")).status, 403);
  const { token, secret } = fixtureUser;
  assert.equal((await post("invite", {}, token)).status, 404);
  assert.equal((await post("grant", {}, token)).status, 404);
  assert.equal((await post("control", { action: "web" }, token)).status, 403);
  const result = await (await post("status", { open: true }, token)).json();
  assert.equal(result.status.states.web, "offline");
  assert.equal(result.status.queue.waiting, 2);
  assert.ok(!JSON.stringify(result).includes("private-"));
  assert.equal((await post("events", {}, token)).status, 200);
  assert.equal((await post("audit", {}, token)).status, 200);
  f.accounts.manage("grant", "maintainer");
  assert.equal((await post("status", {}, token)).status, 401);
  const step = Math.floor(Date.now() / 30000);
  const login = await post("login", { name: "maintainer", password, otp: totp(secret, step - 1) });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("set-cookie"), null);
  const admin = (await login.json()).token;
  assert.equal((await post("control", { action: "unknown" }, admin)).status, 400);
  assert.equal((await post("control", { action: "web", otp: totp(secret, step - 1) }, admin)).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await post("control", { action: "analyzer", otp: totp(secret, step) }, admin)).status, 200);
  assert.deepEqual(calls, ["liming-analyzer.service"]);
  writeFileSync(file, JSON.stringify({ ...sample, queue: { ...sample.queue, running: 1 } }));
  assert.equal((await post("control", { action: "web", otp: totp(secret, step + 1) }, admin)).status, 409);
  assert.equal(calls.length, 1);
  assert.equal((await post("logout", {}, admin)).status, 200);
  assert.equal((await post("events", {}, admin)).status, 401);
  assert.ok(f.accounts.history().some(row => row.action === "analyzer" && row.result === "accepted"));
  assert.ok(!readFileSync(path.join(f.home, "operators.sqlite")).includes(secret));
});

test("failed sign-in attempts are throttled and do not record submitted names", async t => {
  const f = fixture(t);
  for (let n = 0; n < 6; n++) {
    await assert.rejects(f.accounts.authenticate("login", { name: "unregistered", password: "bad" }), { status: 401 });
  }
  await assert.rejects(f.accounts.authenticate("login", {}), { status: 429 });
  assert.ok(!JSON.stringify(f.accounts.history()).includes("unregistered"));
});
