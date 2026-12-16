import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { openUploads } from "../server/uploads.mjs";

function fixture(t) {
  const base = realpathSync(tmpdir());
  const home = mkdtempSync(path.join(base, "liming-spool-test-"));
  const spool = path.join(home, "upload-spool");
  t.after(() => {
    assert.equal(path.dirname(realpathSync(home)), base);
    assert.match(path.basename(home), /^liming-spool-test-[a-zA-Z0-9]+$/);
    rmSync(home, { recursive: true });
  });
  return { home, spool, parse: openUploads(home) };
}

test("material imports use file-backed parts, preserve names and hashes and release only staged files", async t => {
  const { spool, parse } = fixture(t);
  const form = new FormData();
  form.append("manifest", '{"demo":true}');
  const block = Buffer.alloc(128 * 1024, 65);
  const hash = createHash("sha256");
  for (let i = 0; i < 64; i++) hash.update(block);
  form.append("media", new Blob(Array(64).fill(block), { type: "video/mp4" }), "测试 视频.mp4");
  form.append("media", new Blob(["captions"]), "test.vtt");
  const request = new Request("http://localhost/", { method: "POST", body: form });
  const received = await parse(request.body, request.headers.get("content-type"), true);
  const [movie, subtitle] = received.getAll("media");
  assert.equal(received.get("manifest"), '{"demo":true}');
  assert.equal(movie.size, 8 * 1024 * 1024);
  assert.equal(movie.name, "测试 视频.mp4");
  assert.equal(movie.type, "video/mp4");
  assert.equal(received.digestOf(movie), hash.digest("hex"));
  assert.equal(await subtitle.text(), "captions");
  assert.equal(readdirSync(spool).length, 2);
  await received.dispose();
  await received.dispose();
  assert.deepEqual(readdirSync(spool), []);
});

test("interrupted, malformed and duplicate file uploads clean up without publishing partial data", async t => {
  const { spool, parse } = fixture(t);
  for (const mode of ["interrupted", "truncated", "duplicate"]) {
    async function* body() {
      const header = '--bound\r\nContent-Disposition: form-data; name="file"; filename="1.mp4"\r\n\r\n';
      yield Buffer.from(header);
      yield Buffer.alloc(180000, 45);
      if (mode === "interrupted") throw new Error("disconnected");
      if (mode === "duplicate") yield Buffer.from("\r\n" + header + "x\r\n--bound--\r\n");
    }
    await assert.rejects(parse(Readable.toWeb(Readable.from(body())), "multipart/form-data; boundary=bound", false));
    assert.deepEqual(readdirSync(spool), []);
  }
});

test("restarting cleans only recognized upload leftovers, preserving media and unrelated files", t => {
  const { home, spool } = fixture(t);
  const name = "upload-" + randomUUID() + ".part";
  writeFileSync(path.join(spool, name), "unfinished");
  writeFileSync(path.join(home, name), "preserve");
  writeFileSync(path.join(spool, "other.part"), "unrelated");
  openUploads(home);
  assert.deepEqual(readdirSync(spool), ["other.part"]);
  assert.equal(readFileSync(path.join(home, name), "utf8"), "preserve");
});
