import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { acquireLock, openInstallation, pathsFor } from "./installation.mjs";
import { databaseStatus } from "./migrations.mjs";
import { readRelease, root, outDir } from "./release.mjs";
import { databaseAdapter, transaction } from "./sqlite.mjs";
import { openMediaStore } from "./media.mjs";
import { openUploads } from "./uploads.mjs";
import { watchCapacity } from "./analysis-capacity.mjs";
import { collectSummary, publishSummary } from "./ops/summary.mjs";
import { createStatusSampler } from "./ops/monitor.mjs";

const key = Symbol.for("liming.server.runtime");

export async function startServer({ home, port, statusDir = process.env.LIMING_STATUS_DIR }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid server port");
  // All routes in this process share one set of bindings, even across homes.
  if (globalThis[key]) throw new Error("A server is already running in this process. Await stop() before restarting.");
  process.umask(0o077);
  process.env.NODE_ENV = "production";
  const { buildId, migrations } = readRelease();
  const paths = pathsFor(home);
  const unlock = acquireLock(paths);
  const pending = new Set();
  let sqlite, server, stopPublishing, capacity, stopping;
  async function close() {
    if (server) await new Promise(resolve => server.close(resolve));
    // A background task can enqueue additional work before it settles.
    while (pending.size) await Promise.allSettled([...pending]);
    stopPublishing?.();
    capacity?.stop();
    delete globalThis[key];
    try { sqlite?.close(); }
    finally { unlock(); }
  }
  try {
    const installation = openInstallation(paths, migrations);
    sqlite = installation.sqlite;
    const media = openMediaStore(paths.home, sqlite);
    capacity = watchCapacity(sqlite, Number(process.env.LIMING_ANALYSIS_MAX_JOBS || 4));
    // Keep one installation-local snapshot for all admins, even without a separate ops listener.
    let overview, measure;
    function sample() {
      const raw = {
        ...collectSummary(sqlite, path.join(paths.home, "media"), () => databaseStatus(sqlite, migrations), media.status),
        capacity: capacity.report(),
      };
      try {
        measure ??= createStatusSampler();
        overview = measure(raw, true);
      } catch { overview = null; } // Host diagnostics must not interrupt the independent summary.
      return raw;
    }
    globalThis[key] = {
      env: Object.freeze({
        ...installation.secrets, DB: databaseAdapter(sqlite), BUILD_ID: buildId,
        SERVER_DATABASE_STATUS: () => databaseStatus(sqlite, migrations),
        MEDIA: media, SERVER_MEDIA_STATUS: media.status,
        SERVER_ANALYSIS_SLOTS: () => capacity.report().limit,
        SERVER_OPERATIONS_OVERVIEW() {
          if (!overview || Date.now() - overview.at >= 15000) sample();
          return overview;
        },
        SERVER_UPLOAD_FORM: openUploads(paths.home),
        DELIVERY_MODE: "1", FIRST_RUN_REQUIRE_SETUP_CODE: "1",
        LOCAL_DEV_AUTH: "0", TRUST_FORWARDED_IDENTITY: "0",
      }),
      waitUntil(work) {
        const task = Promise.resolve(work).catch(() => console.error("Background task failed"))
          .finally(() => pending.delete(task));
        pending.add(task);
      },
    };
    const { startProdServer } = await import("vinext/server/prod-server");
    const app = await startProdServer({ host: "127.0.0.1", port, outDir, silent: true });
    server = app.server;
    // Acquire the listener before touching sessions. A failed second startup
    // must not invalidate logins or mark the running instance's jobs failed.
    const recover = readFileSync(path.join(root, "resources/delivery/recover-startup-work.sql"), "utf8");
    transaction(sqlite, () => {
      sqlite.exec(recover);
      sqlite.exec("DELETE FROM local_sessions");
    });
    const origin = "http://127.0.0.1:" + app.port;
    stopPublishing = publishSummary(statusDir, sample);
    console.log("Liming server ready", origin, buildId, "SQLite", installation.status.version);
    return { origin, stop: () => stopping ??= close() };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: {
      port: { type: "string", short: "p", default: process.env.PORT ?? "3000" },
      hostname: { type: "string", default: "127.0.0.1" },
    } });
    if (values.hostname !== "127.0.0.1") throw new Error("Bind only to 127.0.0.1. Use a reverse proxy for team access.");
    const app = await startServer({ home: process.env.LIMING_HOME, port: Number(values.port) });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      const timer = setTimeout(() => process.exit(1), 30_000);
      timer.unref();
      await app.stop();
      clearTimeout(timer);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
