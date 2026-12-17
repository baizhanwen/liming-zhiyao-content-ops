import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { initialize, pathsFor } from "../server/installation.mjs";
import { manifestPath, readRelease } from "../server/release.mjs";
import { startServer } from "../server/start.mjs";

test("cached bindings and pending work belong to the current installation", {
  skip: !existsSync(manifestPath) && "requires npm run build",
}, async t => {
  const base = mkdtempSync(path.join(realpathSync(tmpdir()), "liming-restart-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { migrations } = readRelease();
  const [a, b] = ["a", "b"].map(name => {
    const home = path.join(base, name);
    initialize(pathsFor(home, true), migrations, { importing: true });
    return { home, port: 0, statusDir: path.join(home, "status") };
  });

  const first = await startServer(a);
  let bindings, status, firstKey;
  try {
    bindings = await import("../server/bindings.mjs");
    status = bindings.env.SERVER_DATABASE_STATUS;
    firstKey = bindings.env.MODEL_SETTINGS_ENCRYPTION_KEY;
    await assert.rejects(startServer(b), /already running/);
    assert.equal((await fetch(first.origin + "/api/health")).status, 200);
  } finally { await first.stop(); }
  assert.throws(() => bindings.env.DB, /Start the server/);
  assert.throws(status, /Start the server/);

  const second = await startServer(b);
  try {
    await first.stop(); // A stale stop must not unbind the next instance.
    const { env, waitUntil } = bindings;
    assert.equal(status().count, migrations.length);
    const settings = Object.fromEntries(Object.entries(env));
    assert.ok(settings.MODEL_SETTINGS_ENCRYPTION_KEY && settings.MODEL_SETTINGS_ENCRYPTION_KEY !== firstKey);
    assert.equal((await fetch(second.origin + "/api/health")).status, 200);
    let value;
    waitUntil(nextTurn().then(() => {
      waitUntil(nextTurn().then(async () => {
        value = (await env.DB.prepare("SELECT 1 AS n").first()).n;
      }));
    }));
    await Promise.all([second.stop(), second.stop()]);
    assert.equal(value, 1);
  } finally { await second.stop(); }
});
