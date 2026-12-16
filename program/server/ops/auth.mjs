import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import qrCode from "qrcode-generator";
import { openDatabase, transaction } from "../sqlite.mjs";

export const project = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const digest = value => createHash("sha256").update(value).digest("hex");
const unique = () => randomBytes(32).toString("base64url");
const username = /^[a-z][a-z0-9_.-]{2,31}$/;
const derive = (password, salt) => promisify(scrypt)(password, salt, 32,
  { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const minutes = count => count * 60000;

export function browserOrigin(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("运维端口必须在 1024 到 65535 之间。");
  return "http://127.0.0.1:" + port;
}

export class OpsError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function checkPrivate(filename, directory = false) {
  const info = lstatSync(filename);
  if (!(directory ? info.isDirectory() : info.isFile()) || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw new Error("Expected a private operations directory and files without symlinks.");
  }
}

export function operationsHome(local) {
  const location = local
    ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), ".local", "share"), "LimingZhiyao", "ops", digest(project).slice(0, 12))
    : process.env.LIMING_OPS_HOME;
  if (!location || !path.isAbsolute(location)) throw new Error("Set LIMING_OPS_HOME to a separate absolute directory.");
  mkdirSync(location, { recursive: true, mode: 0o700 });
  checkPrivate(location, true);
  const home = realpathSync(location);
  for (const other of [project, process.env.LIMING_HOME].filter(Boolean)) {
    const root = realpathSync(other);
    if (home === root || home.startsWith(root + path.sep) || root.startsWith(home + path.sep)) {
      throw new Error("Keep operations data outside both the Web installation and its data directory.");
    }
  }
  return home;
}

// RFC 6238. Each account consumes each time step at most once, including elevation.
function base32(raw) {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0, out = "";
  for (const byte of raw) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += letters[(value >>> bits) & 31]; }
  }
  if (bits) out += letters[(value << (5 - bits)) & 31];
  return out;
}
export function totp(secret, step) {
  const input = Buffer.alloc(8);
  input.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(input).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}
function codeStep(secret, code, last, now) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    if (step > last && timingSafeEqual(Buffer.from(code), Buffer.from(totp(secret, step)))) return step;
  }
  return null;
}

export function openAccounts(home, clock = Date.now) {
  checkPrivate(home, true);
  const file = path.join(home, "operators.sqlite");
  const keyFile = path.join(home, "totp.key");
  if (existsSync(file)) checkPrivate(file);
  if (!existsSync(file) && !existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
  checkPrivate(keyFile);
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error("Invalid operations key");
  if (!existsSync(file)) writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  const db = openDatabase(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS operators (
      name TEXT PRIMARY KEY, salt BLOB NOT NULL, verifier BLOB NOT NULL, secret BLOB NOT NULL,
      last_step INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      control INTEGER NOT NULL DEFAULT 0, session TEXT UNIQUE, expires INTEGER
    );
    CREATE TABLE IF NOT EXISTS enrollment (name TEXT PRIMARY KEY, ticket TEXT UNIQUE, secret BLOB, expires INTEGER);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT, action TEXT, result TEXT);
    CREATE TABLE IF NOT EXISTS attempts (scope TEXT PRIMARY KEY, first_time INTEGER, failures INTEGER);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, category TEXT, state TEXT);
  `);
  const query = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const audit = (actor, action, result = "ok") => run("INSERT INTO audit(at,actor,action,result) VALUES(?,?,?,?)", clock(), actor, action, result);
  function seal(name, bytes) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(name));
    return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  }
  function unseal(row) {
    const bytes = Buffer.from(row.secret);
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(row.name));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  }
  // Provisioning and granting control are exposed only to the installation owner via CLI.
  function manage(action, name) {
    if (action === "list") return db.prepare("SELECT name, enabled, control FROM operators ORDER BY name").all();
    const first = action === "open";
    if (first) name = "liming.ops";
    if (!username.test(name || "") || name === "all") throw new Error("账号须以小写英文字母开头，使用 3 至 32 位小写字母、数字、点、下划线或短横线，并避开保留名 all。");
    return transaction(db, () => {
      // A host-only shortcut for a new installation. Even a disabled operator
      // closes it. Do not replace an existing invitation for another person.
      if (first) {
        if (query("SELECT 1 FROM operators LIMIT 1") ||
            query("SELECT 1 FROM enrollment WHERE name<>? AND expires>? LIMIT 1", name, clock())) return null;
        action = "invite";
      }
      const exists = query("SELECT enabled FROM operators WHERE name=?", name);
      if (action === "invite" || action === "reset") {
        if (action === "invite" && exists) throw new Error("账号已存在。");
        if (action === "reset" && !exists) throw new Error("账号不存在。");
        if (exists) run("UPDATE operators SET enabled=0,control=0,session=NULL WHERE name=?", name);
        const ticket = unique();
        run("INSERT OR REPLACE INTO enrollment VALUES(?,?,?,?)", name, digest(ticket), seal(name, randomBytes(20)), clock() + minutes(30));
        audit(name, action);
        return ticket;
      }
      if (action === "disable") {
        const removed = run("DELETE FROM enrollment WHERE name=?", name);
        if (!exists && !removed.changes) throw new Error("账号不存在。");
        run("UPDATE operators SET enabled=0,control=0,session=NULL WHERE name=?", name);
      } else if (action === "grant" || action === "revoke") {
        if (!exists?.enabled) throw new Error("请先完成账号激活。");
        run("UPDATE operators SET control=?,session=NULL WHERE name=?", Number(action === "grant"), name);
      } else throw new Error("Expected invite, list, grant, revoke, disable or reset.");
      audit(name, action);
    });
  }

  const invalid = () => new OpsError(401, "账号、密码或动态码无效。已使用的动态码请等下一组。");
  function guard(scope, limit) {
    const now = clock();
    run("DELETE FROM attempts WHERE first_time <= ?", now - minutes(10));
    if ((query("SELECT failures FROM attempts WHERE scope=?", scope)?.failures ?? 0) >= limit) {
      throw new OpsError(429, "尝试次数过多，请在 10 分钟后重试。");
    }
  }
  function fail(name, action, error) {
    for (const scope of new Set(["all", name])) {
      run("INSERT INTO attempts VALUES(?,?,1) ON CONFLICT(scope) DO UPDATE SET failures=failures+1", scope, clock());
    }
    audit(name, action, "denied");
    throw error;
  }
  function current(token) {
    const row = typeof token === "string" && token.length === 43
      ? query("SELECT * FROM operators WHERE enabled=1 AND session=? AND expires>?", digest(token), clock()) : null;
    if (!row) throw new OpsError(401, "请重新登录运维后台。");
    return row;
  }
  function consume(row, code) {
    guard(row.name, 6);
    const step = codeStep(unseal(row), code, row.last_step, clock());
    if (step == null || !run("UPDATE operators SET last_step=? WHERE name=? AND enabled=1 AND last_step<? AND verifier=?",
      step, row.name, step, row.verifier).changes) fail(row.name, "verify", invalid());
  }
  function authorize(token, code, action) {
    const row = current(token);
    if (!row.control) {
      audit(row.name, action, "denied");
      throw new OpsError(403, "该账号只有查看权限。");
    }
    consume(row, code);
    audit(row.name, action, "requested");
    return row.name;
  }
  let processing = false;
  async function authenticate(action, input) {
    if (processing) throw new OpsError(429, "正在验证，请稍候。");
    processing = true;
    try {
      guard("all", 40);
      const { password, otp, ticket } = input;
      const name = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
      const activating = action === "activate" || action === "pair";
      // Exchange the invitation exactly once for a short-lived, in-page proof.
      // Its separate namespace prevents a proof from being used to fetch the QR again.
      const enrollmentKey = activating && typeof ticket === "string" && /^[\w-]{43}$/.test(ticket)
        ? (action === "pair" ? "" : "paired:") + digest(ticket) : null;
      const row = activating
        ? enrollmentKey && query("SELECT * FROM enrollment WHERE ticket=? AND expires>?", enrollmentKey, clock())
        : username.test(name) && query("SELECT * FROM operators WHERE name=? AND enabled=1", name);
      const expired = () => new OpsError(400, "开通凭证已使用、已过期或无效，请让服务器管理员重新签发。");
      if (activating && !row) fail("–", action, expired());
      guard(row?.name || "–", 6);
      if (action === "pair") {
        const secret = base32(unseal(row));
        const uri = "otpauth://totp/LimingOps:" + row.name + "?secret=" + secret + "&issuer=LimingOps";
        const qr = qrCode(0, "M");
        qr.addData(uri);
        qr.make();
        const proof = unique();
        const image = qr.createDataURL(5, 20);
        transaction(db, () => {
          if (!run("UPDATE enrollment SET ticket=? WHERE ticket=? AND expires>?", "paired:" + digest(proof), enrollmentKey, clock()).changes) {
            throw expired();
          }
          audit(row.name, "pair");
        });
        return { name: row.name, secret, qr: image, proof, expires: row.expires };
      }
      if (typeof password !== "string" || password.trim().length < 12 || password.length > 128) {
        if (activating) throw new OpsError(400, "密码应为 12 至 128 位。");
        fail(row?.name || "–", "login", invalid());
      }
      const salt = activating ? randomBytes(16) : row?.salt || randomBytes(16);
      const verifier = await derive(password, salt);
      if (activating) {
        const step = codeStep(unseal(row), otp, -1, clock());
        if (step == null) fail(row.name, "activate", invalid());
        transaction(db, () => {
          if (!run("DELETE FROM enrollment WHERE ticket=? AND expires>?", enrollmentKey, clock()).changes) throw expired();
          run("INSERT OR REPLACE INTO operators(name, salt, verifier, secret, last_step) VALUES(?,?,?,?,?)",
            row.name, salt, verifier, row.secret, step);
          audit(row.name, "activate");
        });
      } else {
        if (!row || !timingSafeEqual(verifier, row.verifier)) fail(row?.name || "–", "login", invalid());
        consume(row, otp);
      }
      const token = unique();
      const expires = clock() + minutes(60);
      if (!run("UPDATE operators SET session=?,expires=? WHERE name=? AND enabled=1 AND verifier=?", digest(token), expires, row.name, verifier).changes) throw invalid();
      run("DELETE FROM attempts WHERE scope=?", row.name);
      audit(row.name, "login");
      return { token, expires };
    } finally { processing = false; }
  }
  return {
    manage, authenticate, authorize, audit,
    session(token) {
      const { name, control, expires } = current(token);
      return { name, control: !!control, expires };
    },
    logout(token) {
      const row = current(token);
      run("UPDATE operators SET session=NULL WHERE session=?", digest(token));
      audit(row.name, "logout");
    },
    record(category, state) {
      const prev = query("SELECT state FROM events WHERE category=? ORDER BY id DESC LIMIT 1", category);
      if (prev?.state === state) return;
      run("INSERT INTO events(at,category,state) VALUES(?,?,?)", clock(), category, state);
      run("DELETE FROM events WHERE id <= last_insert_rowid()-2000");
    },
    events: () => db.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 100").all(),
    history: () => db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 100").all(),
    close: () => db.close(),
  };
}
