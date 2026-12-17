import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, rename, statfs, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const reserve = 256 * 1024 * 1024;
const extensions = new Map(Object.entries({
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/ogg": "ogg",
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "text/vtt": "vtt", "application/json": "json", "text/plain": "txt",
}));

function privateDirectory(stat) {
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error("Media storage requires a private directory, not a link");
  }
}

export function checkSpace(stats, bytes = 0) {
  if (stats.bavail * stats.bsize < reserve + bytes) {
    throw Object.assign(new Error("Insufficient media disk space"), { code: "ENOSPC" });
  }
}

// The installation lock must be held. Only clean up files owned by a
// persisted write intent. A missing or corrupt index never retires old media.
const writePrefix = "server_media_write:";
const ownedFile = /^[a-f0-9]{64}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.[a-z0-9]+$/;
function recoverWrites(root, sqlite) {
  const entries = sqlite.prepare("SELECT key, value FROM installation_settings WHERE key GLOB ?").all(writePrefix + "*");
  for (const { key, value: previous } of entries) {
    const file = key.slice(writePrefix.length);
    const hash = file.slice(0, 64);
    if (!ownedFile.test(file) || (previous && (!ownedFile.test(previous) ||
        !previous.startsWith(hash + "-") || previous === file))) throw new Error("Invalid pending media write");
    const dir = path.join(root, hash.slice(0, 2));
    privateDirectory(lstatSync(dir));
    const index = path.join(dir, hash + ".json");
    const remove = name => {
      const target = path.join(dir, name);
      try {
        if (!lstatSync(target).isFile()) throw new Error("Unsafe pending media file");
        unlinkSync(target);
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    };
    let current;
    try {
      const stat = lstatSync(index);
      if (!stat.isFile() || stat.size > 65536) throw new Error("Unsafe media index");
      current = parseRecord(readFileSync(index, "utf8"), hash);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (current) {
      const data = lstatSync(path.join(dir, current.file));
      if (!data.isFile() || data.size !== current.size) throw new Error("Incomplete indexed media");
    }
    remove(file + ".part");
    if (current?.file !== file) remove(file);
    else if (previous) remove(previous);
    sqlite.prepare("DELETE FROM installation_settings WHERE key=?").run(key);
  }
}

// Pair the directory with this installation. An unmounted data disk must never
// be silently replaced with a second empty media library.
export function openMediaStore(home, sqlite) {
  const root = path.join(home, "media");
  const marker = path.join(root, ".store-id");
  const name = "server_media_store_id";
  const pendingName = "server_media_binding_pending";
  const setting = key => sqlite.prepare("SELECT value FROM installation_settings WHERE key=?").get(key)?.value;
  const id = setting(name);
  let expected = id;
  if (!id) {
    if (sqlite.prepare("SELECT 1 FROM media_assets WHERE status='active' LIMIT 1").get()) {
      throw new Error("Existing media references have no matching storage. Restore the original installation.");
    }
    const pendingId = setting(pendingName);
    if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
    privateDirectory(lstatSync(root));
    const entries = readdirSync(root);
    if (entries.length && (!pendingId || entries.length !== 1 || entries[0] !== ".store-id")) {
      throw new Error("Refusing to attach an unrelated media directory");
    }
    checkSpace(statfsSync(root));
    // Record our identity before creating the marker. A restart may complete
    // only this installation's pending binding, never adopt a foreign store.
    expected = pendingId ?? randomUUID();
    if (!pendingId) sqlite.prepare("INSERT INTO installation_settings(key,value,updated_at) VALUES(?,?,?)")
      .run(pendingName, expected, new Date().toISOString());
    if (!entries.length) writeFileSync(marker, expected, { flag: "wx", mode: 0o600, flush: true });
  }
  function identity() {
    privateDirectory(lstatSync(root));
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.size !== 36) throw new Error("Invalid media storage marker");
    return readFileSync(marker, "utf8");
  }
  function verifyStore() {
    if (identity() !== expected) throw new Error("Media storage identity mismatch");
  }
  function status() {
    verifyStore();
    accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
    checkSpace(statfsSync(root));
    return "filesystem";
  }
  // A full disk should stop writes and fail readiness, while existing clips remain readable.
  verifyStore();
  if (!id) {
    const bound = sqlite.prepare("UPDATE installation_settings SET key=?,updated_at=? WHERE key=? AND value=?")
      .run(name, new Date().toISOString(), pendingName, expected);
    if (bound.changes !== 1) throw new Error("Media binding interrupted");
  }
  recoverWrites(root, sqlite);

  // The instance lock ensures one Web process. Serialize operations per key
  // so reads pin an open descriptor before a replacement retires the old file.
  const pending = new Map();
  async function withKey(key, operation, create = false) {
    if (typeof key !== "string" || !key || key.includes("\\") || key.includes("\0") ||
        key.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid media key");
    const hash = createHash("sha256").update(key).digest("hex");
    const dir = path.join(root, hash.slice(0, 2));
    const index = path.join(dir, hash + ".json");
    const previous = pending.get(hash);
    const task = (async () => {
      await previous?.catch(() => {});
      verifyStore();
      try {
        privateDirectory(await lstat(dir));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (!create) return operation({ dir, index, hash, record: null });
        try { await mkdir(dir, { mode: 0o700 }); }
        catch (race) { if (race.code !== "EEXIST") throw race; }
        privateDirectory(await lstat(dir));
      }
      const record = await readRecord(index, hash);
      return operation({ dir, index, hash, record });
    })();
    pending.set(hash, task);
    try { return await task; }
    finally { if (pending.get(hash) === task) pending.delete(hash); }
  }

  async function read(key, options, head) {
    return withKey(key, async ({ dir, record }) => {
      if (!record) return null;
      let file;
      try { file = await openRegular(path.join(dir, record.file)); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
      let streaming = false;
      try {
        if ((await file.stat()).size !== record.size) throw new Error("Incomplete stored media");
        const meta = describe(key, record);
        if (head) return meta;
        const range = byteRange(options?.range, record.size);
        const start = range?.offset ?? 0;
        const end = start + (range?.length ?? record.size) - 1;
        const body = Readable.toWeb(file.createReadStream({ start, end }),
          { strategy: { highWaterMark: 1 } });
        streaming = true;
        return { ...meta, range, body, arrayBuffer: () => new Response(body).arrayBuffer() };
      } finally { if (!streaming) await file.close(); }
    });
  }

  return {
    status,
    head: key => read(key, undefined, true),
    get: (key, options) => read(key, options, false),
    put(key, value, options = {}) {
      return withKey(key, async ({ dir, index, hash, record }) => {
        const contentType = options.httpMetadata?.contentType || "application/octet-stream";
        const extension = extensions.get(contentType.split(";")[0]) ?? "bin";
        const file = hash + "-" + randomUUID() + "." + extension;
        const target = path.join(dir, file);
        const staged = target + ".part";
        const digest = createHash("sha256");
        let size = 0, nextCheck = 0;
        let saved;
        const intent = writePrefix + file;
        sqlite.prepare("INSERT INTO installation_settings(key,value,updated_at) VALUES(?,?,?)")
          .run(intent, record?.file ?? "", new Date().toISOString());
        // A cleanup error must never turn an already published write into a
        // failed one. Keep the intent until the next locked startup instead.
        async function retire(files) {
          try {
            for (const filename of files) await unlink(filename).catch(error => {
              if (error.code !== "ENOENT") throw error;
            });
            sqlite.prepare("DELETE FROM installation_settings WHERE key=?").run(intent);
          } catch { console.warn("Media cleanup pending on restart"); }
        }
        try {
          const input = value instanceof ReadableStream ? Readable.fromWeb(value)
            : value instanceof Blob ? Readable.fromWeb(value.stream()) : [Buffer.from(value)];
          const output = createWriteStream(target, { flags: "wx", mode: 0o600, flush: true });
          // An aborted input can reject pipeline before the pending open finishes.
          // Wait for close before unlinking or a late open can recreate the file.
          const closed = new Promise(resolve => output.once("close", resolve));
          await pipeline(input, async function* (chunks) {
            for await (const chunk of chunks) {
              if (size + chunk.byteLength >= nextCheck) {
                checkSpace(await statfs(root), chunk.byteLength);
                nextCheck = size + 4 * 1024 * 1024;
              }
              size += chunk.byteLength;
              digest.update(chunk);
              yield chunk;
            }
          }, output).finally(() => closed);
          if (!size) throw new Error("Empty media object");
          saved = { file, size, etag: digest.digest("hex"), contentType, customMetadata: options.customMetadata ?? {} };
          // Publish by replacing one small pointer only after the entire file has
          // been flushed. A failed replacement leaves the previous object intact.
          const metadata = JSON.stringify(saved);
          if (Buffer.byteLength(metadata) > 65536) throw new Error("Invalid media metadata size");
          await writeFile(staged, metadata, { flag: "wx", mode: 0o600, flush: true });
          await rename(staged, index);
        } catch (error) {
          await retire([staged, target]);
          throw error;
        }
        await retire(record ? [path.join(dir, record.file)] : []);
        return describe(key, saved);
      }, true);
    },
    delete(key) {
      return withKey(key, async ({ dir, index, record }) => {
        if (!record) return;
        await unlink(path.join(dir, record.file)).catch(error => { if (error.code !== "ENOENT") throw error; });
        await unlink(index);
      });
    },
  };
}

async function openRegular(filename) {
  if (!(await lstat(filename)).isFile()) throw new Error("Unsafe media file");
  return open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
}

async function readRecord(index, hash) {
  let handle;
  try { handle = await openRegular(index); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  try {
    if ((await handle.stat()).size > 65536) throw new Error("Invalid media metadata size");
    return parseRecord(await handle.readFile("utf8"), hash);
  } finally { await handle.close(); }
}

function parseRecord(text, hash) {
  const record = JSON.parse(text);
  if (!ownedFile.test(record.file) || !record.file.startsWith(hash + "-") ||
      !Number.isSafeInteger(record.size) || record.size < 1 || !/^[a-f0-9]{64}$/.test(record.etag)) {
    throw new Error("Invalid media metadata");
  }
  return record;
}

function describe(key, record) {
  return {
    key, size: record.size, etag: record.etag, httpEtag: '"' + record.etag + '"',
    httpMetadata: { contentType: record.contentType }, customMetadata: record.customMetadata,
    writeHttpMetadata(headers) { headers.set("content-type", record.contentType); },
  };
}

function byteRange(headers, size) {
  const value = headers?.get("range");
  if (value == null) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (match && (match[1] || match[2])) {
    const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (Number.isSafeInteger(offset) && offset <= end) return { offset, length: end - offset + 1 };
  }
  throw Object.assign(new Error("Invalid byte range"), { code: "MEDIA_RANGE", size });
}
