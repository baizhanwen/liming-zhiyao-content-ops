import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildSql, parseAtoms } from "../scripts/sync-authorized-knowledge.mjs";
import { databaseStatus, digest, migrate } from "./migrations.mjs";
import { root } from "./release.mjs";
import { openDatabase, transaction } from "./sqlite.mjs";

function privatePath(name, directory = false) {
  const stat = lstatSync(name);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error("Invalid server path: " + name);
  if (process.platform !== "win32" && (stat.mode & 0o077)) {
    throw new Error("Server directory/files must be private (0700/0600): " + name);
  }
}

function inside(base, target) {
  const rel = path.relative(base, target);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

export function pathsFor(home, initialize = false) {
  if (!home || !path.isAbsolute(home)) throw new Error("Set LIMING_HOME to an absolute persistent directory outside the checkout.");
  const release = realpathSync(root);
  const checkout = existsSync(path.join(release, "../.git")) ? path.dirname(release) : release;
  // Resolve existing ancestors even if the new directory does not exist yet.
  let parent = path.resolve(home);
  while (!existsSync(parent)) {
    if (parent === path.dirname(parent)) throw new Error("LIMING_HOME drive not found");
    parent = path.dirname(parent);
  }
  const target = path.resolve(realpathSync(parent), path.relative(parent, home));
  if (inside(checkout, target) || inside(target, checkout)) throw new Error("LIMING_HOME must be separate from the checkout.");
  if (initialize) mkdirSync(target, { recursive: true, mode: 0o700 });
  if (!existsSync(target)) throw new Error("Missing LIMING_HOME. Check the mounted disk or run npm run server:init for a new installation.");
  privatePath(target, true);
  return {
    home: target, config: path.join(target, "runtime.json"), code: path.join(target, "setup-code.txt"),
    db: path.join(target, "workbench.sqlite"), lock: path.join(target, "process-lock.sqlite"),
  };
}

// One writer instance per installation, including offline upgrades. SQLite's
// OS locks are automatically released after a crash, even if the file remains.
export function acquireLock(paths) {
  if (existsSync(paths.lock)) privatePath(paths.lock);
  else {
    try { writeFileSync(paths.lock, "", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const lock = new DatabaseSync(paths.lock);
  try { lock.exec("BEGIN EXCLUSIVE"); }
  catch (error) {
    lock.close();
    throw new Error("Server or migration is already running for this LIMING_HOME.", { cause: error });
  }
  return () => lock.close();
}

const fingerprintName = "server_model_key_sha256";
function verifyKey(sqlite, config) {
  const record = sqlite.prepare("SELECT value FROM installation_settings WHERE key = ?").get(fingerprintName);
  if (record?.value !== digest(config.MODEL_SETTINGS_ENCRYPTION_KEY)) {
    throw new Error("Database and runtime.json do not match. Restore the original configuration.");
  }
}

export function initialize(paths, migrations, { importing = false, modelKey } = {}) {
  if ([paths.db, paths.config, paths.code].some(file => existsSync(file))) {
    throw new Error("Existing server files detected. Initialization never replaces accounts, keys or data.");
  }
  const atoms = importing ? [] : parseAtoms();
  const setup = randomBytes(20).toString("hex");
  const config = {
    MODEL_SETTINGS_ENCRYPTION_KEY: modelKey ?? randomBytes(32).toString("hex"),
    ANALYZER_SERVICE_TOKEN: randomBytes(32).toString("hex"),
    FIRST_RUN_SETUP_CODE_HASH: digest(setup),
  };
  const write = (name, text) => writeFileSync(name, text, { flag: "wx", mode: 0o600 });
  write(paths.config, JSON.stringify(config, null, 2) + "\n");
  if (!importing) write(paths.code, setup + "\n");
  write(paths.db, "");
  const sqlite = openDatabase(paths.db);
  try {
    const status = migrate(sqlite, migrations, { initialize: true });
    transaction(sqlite, () => {
      sqlite.prepare("INSERT INTO installation_settings (key, value, updated_at) VALUES (?, ?, ?)")
        .run(fingerprintName, digest(config.MODEL_SETTINGS_ENCRYPTION_KEY), new Date().toISOString());
      // Only seed on a fresh installation. Upgrades must preserve edited libraries.
      if (!importing) sqlite.exec(buildSql(atoms));
    });
    return { ...status, knowledgeAtoms: atoms.length };
  } finally { sqlite.close(); }
}

export function openInstallation(paths, migrations, { upgrade = false } = {}) {
  if (!existsSync(paths.db) || !existsSync(paths.config)) {
    throw new Error("Server database or runtime.json missing. Check LIMING_HOME and disk mounts. No new database was created.");
  }
  privatePath(paths.db);
  privatePath(paths.config);
  const config = JSON.parse(readFileSync(paths.config, "utf8"));
  const { MODEL_SETTINGS_ENCRYPTION_KEY, ANALYZER_SERVICE_TOKEN, FIRST_RUN_SETUP_CODE_HASH } = config;
  for (const key of [MODEL_SETTINGS_ENCRYPTION_KEY, ANALYZER_SERVICE_TOKEN, FIRST_RUN_SETUP_CODE_HASH]) {
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw new Error("Invalid runtime.json. Restore the matching server configuration.");
  }
  const sqlite = openDatabase(paths.db);
  try {
    verifyKey(sqlite, config);
    const status = upgrade ? migrate(sqlite, migrations) : databaseStatus(sqlite, migrations);
    return { sqlite, status, secrets: { MODEL_SETTINGS_ENCRYPTION_KEY, ANALYZER_SERVICE_TOKEN, FIRST_RUN_SETUP_CODE_HASH } };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
