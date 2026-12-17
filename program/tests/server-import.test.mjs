import assert from "node:assert/strict";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Miniflare } from "miniflare";
import { importWorker } from "../server/import-worker.mjs";
import { openInstallation, pathsFor } from "../server/installation.mjs";
import { openMediaStore } from "../server/media.mjs";
import { readMigrations, digest } from "../server/migrations.mjs";
import { manifestPath, root } from "../server/release.mjs";
import { startServer } from "../server/start.mjs";

const migrations = readMigrations(path.join(root, "drizzle"));
const objectKey = "organizations/company/video.mp4";
const video = Buffer.from("fixture-media");
const password = randomBytes(24).toString("hex");
const email = "import@example.invalid";

function inventory(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
    .map(f => [path.relative(dir, f.parentPath), f.name, digest(readFileSync(path.join(f.parentPath, f.name)))])
    .sort();
}

async function fixture(t) {
  const base = mkdtempSync(path.join(realpathSync(tmpdir()), "liming-legacy-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const snapshot = path.join(base, "v3"), target = path.join(base, "new");
  const dir = path.join(snapshot, "d1", "miniflare-D1DatabaseObject");
  mkdirSync(dir, { recursive: true });
  const filename = path.join(dir, "0".repeat(64) + ".sqlite");
  const db = new DatabaseSync(filename);
  const when = "2026-12-15T09:00:00.000Z";
  const salt = randomBytes(16);
  try {
    for (const m of migrations.filter(m => m.name < "0064")) db.exec(m.sql);
    db.exec("CREATE TABLE _cf_METADATA(key TEXT); CREATE TABLE d1_migrations(id INTEGER, name TEXT)");
    const insert = (table, row) => db.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
    insert("installation_settings", { key: "setup_completed", value: "1", updated_at: when });
    const times = { created_at: when, updated_at: when };
    insert("users", { id: "user", auth_subject: "local:user", email, ...times });
    insert("local_credentials", { user_id: "user", password_salt: salt.toString("base64url"),
      password_hash: pbkdf2Sync(password, salt, 210000, 32, "sha256").toString("base64url"), ...times });
    insert("local_sessions", { id: "old", user_id: "user", token_hash: "test", expires_at: when, last_seen_at: when, created_at: when });
    insert("organizations", { id: "company", name: "Example", slug: "example", created_by: "user", ...times });
    const org = { organization_id: "company", created_by: "user", updated_by: "user", ...times };
    insert("organization_members", { ...org, id: "m", user_id: "user", role: "admin" });
    insert("projects", { ...org, id: "project", name: "Demo", client_name: "Test" });
    const scope = { ...org, project_id: "project" };
    insert("media_assets", { ...scope, id: "asset", kind: "source_video", r2_key: objectKey,
      filename: "video.mp4", content_type: "video/mp4", size_bytes: video.length, sha256: digest(video) });
    insert("videos", { ...scope, id: "video", media_asset_id: "asset", platform: "upload", source_type: "upload" });
    insert("analysis_jobs", { ...scope, id: "job", source_type: "upload", source_ref: "asset", video_id: "video",
      idempotency_key: "original", status: "partial", checkpoint_json: '{"kept":true}' });
    insert("analysis_model_calls", { ...times, id: "call", job_id: "job", attempt: 1, task: "test", status: "completed", output_budget: 100 });
    const result = { organization_id: "company", project_id: "project", video_id: "video", created_by: "user", ...times };
    insert("video_transcripts", { ...result, id: "asr", source: "asr", full_text: "原始转写", segments_json: "[]" });
    for (const [index, visual] of [4, 0, 4].entries()) {
      insert("video_analyses", { ...result, id: "report-" + index, analysis_job_id: "job",
        schema_version: "analysis.v12", report_json: JSON.stringify({ index, visual }) });
    }
  } finally { db.close(); }

  const mf = new Miniflare({ modules: true, script: "export default {}", host: "127.0.0.1", port: 0,
    compatibilityDate: "2026-05-01", r2Persist: path.join(snapshot, "r2"),
    r2Buckets: { MEDIA: "liming-zhiyao-media", OLD: "site-creator-r2" } });
  try {
    const bucket = await mf.getR2Bucket("OLD");
    await bucket.put(objectKey, video, { httpMetadata: { contentType: "video/mp4" } });
    const primary = await mf.getR2Bucket("MEDIA");
    await primary.put("organizations/company/private/analyzer/douyin-cookies.txt", "synthetic", { customMetadata: { count: "1" } });
    const upload = await primary.createMultipartUpload("test/large.mp4");
    await upload.complete([await upload.uploadPart(1, video)]);
  } finally { await mf.dispose(); }
  return { snapshot, target, filename, base };
}

test("offline v3 import preserves report history, credentials, media, calls and the unchanged snapshot", async t => {
  const { snapshot, target, filename, base } = await fixture(t);
  const keyFile = path.join(base, "key");
  const key = randomBytes(32), nonce = randomBytes(12);
  const secret = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce,
    additionalData: Buffer.from(JSON.stringify(["company", "analysisText", "test", "https://example.invalid"])) },
    secret, Buffer.from("synthetic"));
  const model = { provider: "test", baseUrl: "https://example.invalid", key: "v1." + nonce.toString("base64") + "." + Buffer.from(encrypted).toString("base64") };
  const source = new DatabaseSync(filename);
  try {
    source.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    source.prepare("INSERT INTO organization_model_settings(organization_id,settings_json,updated_by,updated_at) VALUES('company',?,'user','now')")
      .run(JSON.stringify({ analysisText: model }));
    const before = inventory(snapshot);
    await assert.rejects(importWorker({ snapshot, target }, migrations), /key-file/);
    writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    await assert.rejects(importWorker({ snapshot, target, keyFile }, migrations), /do not match/);
    assert.equal(existsSync(target), false);
    writeFileSync(keyFile, key.toString("hex"));
    const result = await importWorker({ snapshot, target, keyFile }, migrations);
    assert.equal(result.counts.video_analyses, 3);
    assert.equal(result.storage.objects, 3);
    assert.equal(result.verifiedStoredCredentials, true);
    assert.deepEqual(inventory(snapshot), before);
    await assert.rejects(importWorker({ snapshot, target, keyFile }, migrations), /never replaces/);
  } finally { source.close(); }
  const paths = pathsFor(target);
  assert.equal(existsSync(paths.code), false);
  const { sqlite, secrets } = openInstallation(paths, migrations);
  try {
    assert.equal(secrets.MODEL_SETTINGS_ENCRYPTION_KEY, key.toString("hex"));
    assert.equal(sqlite.prepare("SELECT count(*) n FROM local_sessions").get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM local_credentials").get().n, 1);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM subtitle_inspections").get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM analysis_model_calls").get().n, 1);
    assert.equal(sqlite.prepare("SELECT checkpoint_json FROM analysis_jobs").get().checkpoint_json, '{"kept":true}');
    assert.equal(sqlite.prepare("SELECT full_text FROM video_transcripts").get().full_text, "原始转写");
    assert.deepEqual(sqlite.prepare("SELECT report_json FROM video_analyses ORDER BY id").all().map(row => JSON.parse(row.report_json).visual), [4, 0, 4]);
    const store = openMediaStore(target, sqlite);
    for (const name of [objectKey, "test/large.mp4"]) assert.deepEqual(Buffer.from(await (await store.get(name)).arrayBuffer()), video);
  } finally { sqlite.close(); }

  if (existsSync(manifestPath)) {
    // Reuse the production bundle and its cached route modules across restarts.
    let cookie;
    for (let run = 1; run <= 3; run++) {
      const app = await startServer({ home: target, port: 0, statusDir: path.join(base, "status") });
      try {
        const url = app.origin + "/api/videos/video/media?organizationId=company&projectId=project";
        const previous = cookie;
        const login = await fetch(app.origin + "/api/auth/session", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password }) });
        assert.equal(login.status, 200, "login on start " + run);
        cookie = login.headers.get("set-cookie").split(";")[0];
        assert.equal((await fetch(app.origin + "/api/health")).status, 200, "health on start " + run);
        assert.equal((await fetch(url)).status, 401);
        if (previous) assert.equal((await fetch(url, { headers: { cookie: previous } })).status, 401);
        const playback = await fetch(url, { headers: { cookie, range: "bytes=0-6" } });
        assert.equal(playback.status, 206);
        assert.equal(await playback.text(), "fixture");
      } finally { await app.stop(); }
    }
    console.log("PASS migrated login, protected playback and range request across three starts");
  }
});

test("offline import refuses missing media, corrupted bytes, busy tasks and ambiguous storage without publishing a target", async t => {
  const { snapshot, target, filename, base } = await fixture(t);
  const blobs = path.join(snapshot, "r2", "site-creator-r2", "blobs");
  const file = path.join(blobs, readdirSync(blobs)[0]);
  renameSync(file, file + "-unavailable");
  await assert.rejects(importWorker({ snapshot, target }, migrations), { code: "ENOENT" });
  renameSync(file + "-unavailable", file);
  writeFileSync(file, Buffer.alloc(video.length));
  await assert.rejects(importWorker({ snapshot, target }, migrations), /checksum/);
  writeFileSync(file, video);
  const index = path.join(snapshot, "r2", "miniflare-R2BucketObject");
  renameSync(index, path.join(base, "held-index"));
  await assert.rejects(importWorker({ snapshot, target }, migrations), /matching index/);
  renameSync(path.join(base, "held-index"), index);
  const source = new DatabaseSync(filename);
  source.exec("UPDATE analysis_jobs SET status='pending'");
  source.close();
  await assert.rejects(importWorker({ snapshot, target }, migrations), /Drain analysis/);
  writeFileSync(path.join(path.dirname(filename), "1".repeat(64) + ".sqlite"), "");
  await assert.rejects(importWorker({ snapshot, target }, migrations), /exactly one/);
  assert.deepEqual(readdirSync(base), ["v3"]);
});
