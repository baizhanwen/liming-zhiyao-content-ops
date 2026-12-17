// Offline, one-way import of a stopped Wrangler v3 snapshot. Never attach the
// originals, even read-only: SQLite may otherwise create shared-memory files.
import { createHash, createHmac, webcrypto } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { initialize, openInstallation, pathsFor } from "./installation.mjs";
import { databaseStatus } from "./migrations.mjs";
import { openMediaStore } from "./media.mjs";
import { readRelease, root } from "./release.mjs";
import { transaction } from "./sqlite.mjs";

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

function regular(filename, directory = false) {
  const stat = lstatSync(filename);
  requireThat(directory ? stat.isDirectory() : stat.isFile(), "Snapshot contains an unexpected link or file type");
  return stat;
}

function snapshotCopy(file, scratch) {
  const copy = path.join(scratch, path.basename(file));
  requireThat(!existsSync(copy), "Duplicate SQLite storage identifier");
  for (const suffix of ["", "-wal"]) {
    if (suffix && !existsSync(file + suffix)) continue;
    const prior = regular(file + suffix);
    copyFileSync(file + suffix, copy + suffix);
    const after = regular(file + suffix);
    requireThat(prior.size === after.size && prior.mtimeMs === after.mtimeMs, "Snapshot changed during copy");
  }
  requireThat(!existsSync(file + "-journal"), "Unresolved SQLite journal. Supply a consistent offline backup.");
  const db = new DatabaseSync(copy);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE;");
    requireThat(db.prepare("PRAGMA quick_check").get().quick_check === "ok", "Snapshot database integrity check failed");
  } finally { db.close(); }
  return copy;
}

function indexes(dir) {
  regular(dir, true);
  const files = readdirSync(dir).filter(name => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  requireThat(files.every(name => /^[0-9a-f]{64}\.sqlite$/.test(name)), "Unknown storage layout");
  return files;
}

// Same stable name mapping as the project's pinned Miniflare R2 storage.
const bucketClass = "miniflare-R2BucketObject";
function bucketFile(bucket) {
  const key = createHash("sha256").update(bucketClass).digest();
  const sign = value => createHmac("sha256", key).update(value).digest().subarray(0, 16);
  const first = sign(bucket);
  return Buffer.concat([first, sign(first)]).toString("hex") + ".sqlite";
}

async function verifyCredentials(db, keyFile) {
  let key, hex;
  async function check(value, context) {
    if (!value) return;
    if (!key) {
      requireThat(keyFile && path.isAbsolute(keyFile), "Encrypted credentials require --key-file (private 64-digit hex key file)");
      const info = regular(keyFile);
      requireThat(info.size <= 128 && (process.platform === "win32" || !(info.mode & 0o077)), "Expected a private model key file");
      hex = readFileSync(keyFile, "utf8").trim().toLowerCase();
      requireThat(/^[0-9a-f]{64}$/.test(hex), "Invalid model key format");
      key = await webcrypto.subtle.importKey("raw", Buffer.from(hex, "hex"), "AES-GCM", false, ["decrypt"]);
    }
    try {
      const [version, iv, body, extra] = value.split(".");
      if (version !== "v1" || extra !== undefined) throw new Error();
      const plain = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(iv, "base64"),
        additionalData: Buffer.from(JSON.stringify(context)) }, key, Buffer.from(body, "base64"));
      new Uint8Array(plain).fill(0);
    } catch { throw new Error("Stored credentials do not match the supplied model key"); }
  }
  for (const row of db.prepare("SELECT organization_id, settings_json FROM organization_model_settings").iterate()) {
    for (const [role, config] of Object.entries(JSON.parse(row.settings_json))) {
      await check(config?.key, [row.organization_id, role, config?.provider, config?.baseUrl]);
    }
  }
  for (const row of db.prepare("SELECT organization_id, encrypted_key FROM organization_tikhub_settings").iterate()) {
    await check(row.encrypted_key, [row.organization_id, "tikhub", "tikhub", "https://api.tikhub.io"]);
  }
  return hex;
}

function importRows(db, source, migrations) {
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=FILE");
  db.prepare("ATTACH DATABASE ? AS legacy").run(source);
  try {
    const names = schema => db.prepare(`SELECT name FROM ${schema}.sqlite_schema WHERE type='table'
      AND name NOT GLOB 'sqlite_*' ORDER BY name`).all().map(row => row.name);
    const tables = names("main").filter(t => t !== "server_migrations");
    const old = names("legacy").filter(t => !["_cf_METADATA", "d1_migrations"].includes(t));
    requireThat(old.every(t => tables.includes(t)), "Unrecognized source tables. No data imported.");
    requireThat(tables.every(t => old.includes(t) || t === "subtitle_inspections"), "Incomplete or unsupported source schema (expected 0063–0065)");
    requireThat(db.prepare("SELECT value FROM legacy.installation_settings WHERE key='setup_completed'").get()?.value === "1",
      "Source setup is incomplete");
    requireThat(!db.prepare("SELECT 1 FROM legacy.installation_settings WHERE key GLOB 'server_*'").get(), "Expected a Worker database");
    requireThat(db.prepare(`SELECT 1 FROM legacy.local_credentials c JOIN legacy.users u ON u.id=c.user_id
      WHERE u.status='active' LIMIT 1`).get(), "No active account with local credentials. Check the source login method.");
    requireThat(!db.prepare(`SELECT 1 FROM legacy.analysis_jobs WHERE status NOT IN ('completed','partial','cancelled','failed')
      OR lease_owner IS NOT NULL LIMIT 1`).get(), "Drain analysis tasks and leases before taking the snapshot");
    if (old.includes("subtitle_inspections")) requireThat(!db.prepare(
      "SELECT 1 FROM legacy.subtitle_inspections WHERE status IN ('queued','running')").get(), "Drain subtitle inspections first");
    return transaction(db, () => {
      db.exec("PRAGMA defer_foreign_keys=ON");
      // Only remove/recreate trusted triggers in the disposable new database.
      // Historic workloads may exceed today's insertion limits.
      const triggers = db.prepare("SELECT name,sql FROM main.sqlite_schema WHERE type='trigger'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER main."${trigger.name}"`);
      // 0022 seeds a default policy even on a fresh schema. The source policy wins.
      db.exec("DELETE FROM main.capability_policies");
      const counts = {};
      for (const name of old) {
        if (name === "local_sessions" || name === "analyzer_workers") continue;
        const table = '"' + name + '"';
        const columns = schema => db.prepare(`PRAGMA ${schema}.table_info(${table})`).all().map(c => c.name).sort();
        const fields = columns("main");
        requireThat(JSON.stringify(fields) === JSON.stringify(columns("legacy")), "Column mismatch in " + name);
        const projection = fields.map(s => '"' + s + '"').join(",");
        const sourceRows = `SELECT ${projection} FROM legacy.${table}`;
        const count = schema => db.prepare(`SELECT count(*) n FROM ${schema}.${table}`).get().n;
        const before = count("main");
        db.exec(`INSERT INTO main.${table} (${projection}) ${sourceRows}`);
        counts[name] = count("legacy");
        requireThat(count("main") === before + counts[name] &&
          !db.prepare(`${sourceRows} EXCEPT SELECT ${projection} FROM main.${table} LIMIT 1`).get(),
          "Row verification failed in " + name);
      }
      for (const trigger of triggers) db.exec(trigger.sql);
      requireThat(!db.prepare("PRAGMA main.foreign_key_check").get(), "Import would leave broken references");
      databaseStatus(db, migrations);
      return counts;
    });
  } finally { db.exec("DETACH DATABASE legacy"); }
}

async function* readBlobParts(index, blobs, row) {
  const parts = row.blob_id ? [{ blob_id: row.blob_id, size: row.size, checksum_md5: row.etag }] :
    index.prepare("SELECT blob_id,size,checksum_md5 FROM _mf_multipart_parts WHERE object_key=? ORDER BY part_number").all(row.key);
  requireThat(parts.length, "Missing R2 object parts");
  for (const part of parts) {
    requireThat(/^[0-9a-f]{80}$/.test(part.blob_id), "Invalid R2 blob identifier");
    const filename = path.join(blobs, part.blob_id);
    requireThat(regular(filename).size === part.size, "R2 file size mismatch");
    const md5 = createHash("md5"); // Miniflare's stored upload checksum
    for await (const chunk of createReadStream(filename)) {
      md5.update(chunk);
      yield chunk;
    }
    requireThat(md5.digest("hex") === part.checksum_md5, "R2 file checksum mismatch");
  }
}

async function importMedia(db, media, snapshot, scratch) {
  const dir = path.join(snapshot, "r2");
  regular(dir, true);
  const folder = path.join(dir, bucketClass);
  const files = existsSync(folder) ? indexes(folder) : [];
  const names = ["liming-zhiyao-media", "MEDIA", "site-creator-r2", "MEDIA_LEGACY"];
  requireThat(files.every(file => names.some(n => bucketFile(n) === file)), "Unrecognized R2 bucket. Check snapshot scope.");
  for (const name of readdirSync(dir)) {
    if (name === bucketClass || name === ".DS_Store") continue;
    requireThat(names.includes(name), "Unrecognized R2 directory. Check snapshot scope.");
    regular(path.join(dir, name), true);
    const blobs = path.join(dir, name, "blobs");
    if (existsSync(blobs)) {
      regular(blobs, true);
      requireThat(files.includes(bucketFile(name)) || !readdirSync(blobs).length, "R2 files lack a matching index");
    }
  }
  const totals = { objects: 0, bytes: 0, activeAssets: 0, duplicateKeys: 0 };
  const find = db.prepare("SELECT sha256,size_bytes,content_type FROM media_assets WHERE r2_key=? AND status='active'");
  for (const name of names) {
    const filename = bucketFile(name);
    if (!files.includes(filename)) continue;
    const index = new DatabaseSync(snapshotCopy(path.join(folder, filename), scratch), { readOnly: true });
    try {
      index.exec("PRAGMA trusted_schema=OFF");
      const blobs = path.join(dir, name, "blobs");
      for (const row of index.prepare("SELECT * FROM _mf_objects ORDER BY key").iterate()) {
        regular(path.dirname(blobs), true);
        regular(blobs, true);
        const asset = find.get(row.key);
        const existing = await media.head(row.key);
        if (existing) {
          const hash = createHash("sha256");
          for await (const chunk of readBlobParts(index, blobs, row)) hash.update(chunk);
          requireThat(existing.etag === hash.digest("hex"), "Conflicting objects share a key in different R2 buckets");
          totals.duplicateKeys++;
          continue;
        }
        const saved = await media.put(row.key, Readable.toWeb(Readable.from(readBlobParts(index, blobs, row)),
          { strategy: { highWaterMark: 1 } }), {
          httpMetadata: { contentType: JSON.parse(row.http_metadata).contentType || asset?.content_type },
          customMetadata: JSON.parse(row.custom_metadata),
        });
        requireThat(saved.size === row.size && (!asset || (asset.size_bytes === saved.size &&
          asset.sha256.toLowerCase() === saved.etag)), "R2 object does not match its media_assets row");
        const readback = await media.get(row.key);
        const hash = createHash("sha256");
        for await (const chunk of readback.body) hash.update(chunk);
        requireThat(hash.digest("hex") === saved.etag, "Destination media readback failed");
        totals.objects++;
        totals.bytes += saved.size;
      }
    } finally { index.close(); }
  }
  // Check in the other direction too: an absent bucket must not appear empty.
  for (const asset of db.prepare("SELECT r2_key,sha256,size_bytes FROM media_assets WHERE status='active'").iterate()) {
    const head = await media.head(asset.r2_key);
    requireThat(head && head.size === asset.size_bytes && head.etag === asset.sha256.toLowerCase(),
      "Missing or mismatched active media in snapshot");
    totals.activeAssets++;
  }
  return totals;
}

export async function importWorker({ snapshot, target, keyFile }, migrations) {
  requireThat(snapshot && target && path.isAbsolute(snapshot) && path.isAbsolute(target),
    "Supply absolute --snapshot (offline v3 directory) and --target (new data directory)");
  regular(snapshot, true);
  snapshot = realpathSync(snapshot);
  const parent = realpathSync(path.dirname(target));
  target = path.join(parent, path.basename(target));
  const absent = () => !lstatSync(target, { throwIfNoEntry: false });
  requireThat(absent(), "Import never replaces an existing destination");
  const checkout = realpathSync(existsSync(path.join(root, "../.git")) ? path.join(root, "..") : root);
  for (const forbidden of [snapshot, checkout]) {
    requireThat(target !== forbidden && !target.startsWith(forbidden + path.sep),
      "Target must be outside both the snapshot and the installation");
  }
  regular(path.join(snapshot, "d1"), true);
  const dir = path.join(snapshot, "d1", "miniflare-D1DatabaseObject");
  const databases = indexes(dir);
  requireThat(databases.length === 1, "Expected exactly one D1 database in the snapshot");
  const staging = mkdtempSync(path.join(parent, ".liming-import-"));
  const scratch = path.join(staging, "copies");
  let installed = false;
  try {
    mkdirSync(scratch, { mode: 0o700 });
    const copy = snapshotCopy(path.join(dir, databases[0]), scratch);
    const legacy = new DatabaseSync(copy, { readOnly: true });
    let modelKey;
    try {
      legacy.exec("PRAGMA trusted_schema=OFF");
      modelKey = await verifyCredentials(legacy, keyFile);
    } finally { legacy.close(); }
    const paths = pathsFor(staging);
    initialize(paths, migrations, { importing: true, modelKey });
    const { sqlite, status } = openInstallation(paths, migrations);
    let counts, storage;
    try {
      const media = openMediaStore(staging, sqlite);
      counts = importRows(sqlite, copy, migrations);
      storage = await importMedia(sqlite, media, snapshot, scratch);
      requireThat(sqlite.prepare("PRAGMA integrity_check").get().integrity_check === "ok", "New database integrity check failed");
      requireThat(!sqlite.prepare("SELECT 1 FROM installation_settings WHERE key GLOB 'server_media_write:*'").get(), "Pending media writes");
      openMediaStore(staging, sqlite).status();
      sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { sqlite.close(); }
    rmSync(scratch, { recursive: true });
    requireThat(absent(), "Destination appeared during import");
    renameSync(staging, target);
    installed = true;
    return { verified: true, schema: status.version, counts, storage, verifiedStoredCredentials: !!modelKey };
  } finally {
    if (!installed) rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({ options: {
      snapshot: { type: "string" }, target: { type: "string" }, "key-file": { type: "string" },
    } });
    console.log(JSON.stringify(await importWorker({ snapshot: values.snapshot, target: values.target,
      keyFile: values["key-file"] }, readRelease().migrations), null, 2));
  } catch (error) {
    // Avoid echoing arbitrary JSON, object keys, local filenames or credentials.
    console.error("Import stopped.", error.constructor === Error && !error.code ? error.message : "Check snapshot integrity, permissions and free space.");
    process.exitCode = 1;
  }
}
