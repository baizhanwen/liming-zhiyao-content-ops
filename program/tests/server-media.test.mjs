import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openMediaStore } from "../server/media.mjs";
import { openDatabase } from "../server/sqlite.mjs";

function fixture(t) {
  const base = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(base, "liming-media-test-"));
  const db = openDatabase(":memory:");
  t.after(() => {
    db.close();
    assert.equal(path.dirname(realpathSync(home)), base);
    assert.match(path.basename(home), /^liming-media-test-[a-zA-Z0-9]+$/);
    rmSync(home, { recursive: true });
  });
  db.exec("CREATE TABLE installation_settings(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT); CREATE TABLE media_assets(status TEXT)");
  return { db, home, root: path.join(home, "media"), open: () => openMediaStore(home, db) };
}
const key = "organizations/example/source/test.mp4";
const options = { httpMetadata: { contentType: "video/mp4" }, customMetadata: { integrity: "test" } };
const range = value => ({ range: new Headers({ range: value }) });
async function result(object) {
  return Buffer.from(await object.arrayBuffer()).toString();
}

test("filesystem store supports streams, bounded playback and a durable private index", async t => {
  const f = fixture(t);
  const store = f.open();
  assert.equal(store.status(), "filesystem");
  assert.equal(await store.head(key), null);
  const saved = await store.put(key, new Blob(["abcdefg"]).stream(), options);
  assert.equal(saved.etag, createHash("sha256").update("abcdefg").digest("hex"));
  const reopened = f.open();
  const head = await reopened.head(key);
  assert.equal(head.size, 7);
  assert.equal(head.customMetadata.integrity, "test");
  assert.equal(head.httpMetadata.contentType, "video/mp4");
  assert.equal(await result(await reopened.get(key, range("bytes=2-"))), "cdefg");
  assert.equal(await result(await reopened.get(key, range("bytes=5-300"))), "fg");
  assert.equal(await result(await reopened.get(key, range("bytes=-30"))), "abcdefg");
  for (const value of ["bytes=7-", "bytes=-0", "bytes=3-2", "bytes=0-1,3-4", "bytes=-", "bad"]) {
    await assert.rejects(reopened.get(key, range(value)), { code: "MEDIA_RANGE", size: 7 });
  }
  for (const invalid of ["../bad", "a/../b", "a\\b", "/x", "a//b"]) {
    await assert.rejects(reopened.put(invalid, "test"), /Invalid media key/);
  }
  await reopened.delete(key);
  await reopened.delete(key);
  assert.equal(await reopened.get(key), null);
});

test("failed and concurrent writes never expose a partial replacement", async t => {
  const f = fixture(t);
  const store = f.open();
  await store.put(key, "initial", options);
  let writes = 0;
  const broken = new ReadableStream({ pull(controller) {
    if (writes++ === 0) controller.enqueue(new Uint8Array(32768));
    else controller.error(new Error("transfer interrupted"));
  } });
  await assert.rejects(store.put(key, broken, options), /interrupted/);
  await assert.rejects(store.put(key, new ArrayBuffer(0)), /Empty media object/);
  assert.equal(await result(await store.get(key)), "initial");
  await Promise.all([store.put(key, new Blob(["next"])), store.put(key, new TextEncoder().encode("final"))]);
  assert.equal(await result(await f.open().get(key)), "final");
  const files = readdirSync(f.root, { recursive: true, withFileTypes: true }).filter(file => file.isFile());
  assert.equal(files.length, 3); // marker, index and one completed file
  assert.ok(files.every(file => !file.name.endsWith(".part")));
});

test("a missing mount, foreign marker or unpaired database cannot create a second library", async t => {
  const f = fixture(t);
  f.db.exec("INSERT INTO media_assets VALUES('active')");
  assert.throws(f.open, /Existing media references/);
  f.db.exec("DELETE FROM media_assets");
  const media = f.open();
  await media.put(key, "original");
  const moved = f.root + "-offline";
  renameSync(f.root, moved);
  assert.throws(media.status);
  assert.throws(f.open);
  await assert.rejects(media.put(key, "replacement"));
  renameSync(moved, f.root);
  assert.equal(await result(await media.get(key)), "original");
  writeFileSync(path.join(f.root, ".store-id"), "x".repeat(36));
  assert.throws(media.status, /mismatch/);
  await assert.rejects(media.get(key), /mismatch/);
  f.db.exec("DELETE FROM installation_settings");
  assert.throws(f.open, /unrelated media directory/);
});
