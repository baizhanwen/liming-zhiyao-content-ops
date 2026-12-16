import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openAccounts, totp } from "../server/ops/auth.mjs";
import { startOperations } from "../server/ops/start.mjs";
import { projectStatus } from "../server/ops/monitor.mjs";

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
  const { token } = await f.accounts.authenticate("activate", { ticket, otp, password, control: true });
  return { ticket, token, otp, secret };
}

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
