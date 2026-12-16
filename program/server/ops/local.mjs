// Windows development only. Never loaded or packaged by the Linux operator service.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { project, OpsError } from "./auth.mjs";
import { collectSummary } from "./summary.mjs";
import { readLocalRuntimeConfiguration } from "../../scripts/analyzer-environment-bridge.mjs";
import { localRuntimeEndpoint, probeLocalRuntimeBridge } from "../../scripts/local-runtime-endpoint.mjs";
import { runtimeInstallationId, runtimeSourceId } from "../../scripts/local-runtime-identity.mjs";

export function webPort() {
  try { return Number(readFileSync(path.join(project, ".local/app.port"), "utf8").trim()); }
  catch { return 3000; }
}

export function localSummary() {
  const state = path.join(project, ".wrangler/state/v3");
  const data = path.join(state, "d1/miniflare-D1DatabaseObject");
  const files = readdirSync(data).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  if (files.length !== 1) return null;
  const db = new DatabaseSync(path.join(data, files[0]), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=300");
    const media = path.join(state, "r2");
    return collectSummary(db, media, () => db.prepare("SELECT 1 FROM organization_settings LIMIT 1").get(),
      () => { if (!statSync(media).isDirectory()) throw new Error(); });
  } finally { db.close(); }
}

export async function environment(action) {
  const config = readLocalRuntimeConfiguration(project);
  if (!await probeLocalRuntimeBridge(project, config)) throw new OpsError(503, "本机环境管理服务未连接或版本已更新，请重新启动本地工作台。");
  const url = new URL("/environment", localRuntimeEndpoint(config.LOCAL_RUNTIME_URL));
  const response = await fetch(url, {
    headers: { authorization: "Bearer " + config.LOCAL_RUNTIME_TOKEN, "x-liming-installation": runtimeInstallationId(project),
      "x-liming-source": runtimeSourceId(project), "content-type": "application/json" },
    method: action ? "POST" : "GET", body: action ? JSON.stringify({ action }) : undefined,
    signal: AbortSignal.timeout(25000), redirect: "error",
  });
  if (!response.ok) throw new OpsError(409, "环境操作未执行，请确认没有正在运行的配置任务。");
  const data = await response.json();
  // Do not forward arbitrary log messages, file paths or command output.
  return { ready: data.ready === true, running: data.workerRunning === true,
    job: ["running", "failed", "succeeded"].includes(data.job?.status) ? data.job.status : null,
    checks: (data.checks || []).slice(0, 30).map(check => ({
      label: String(check.label || "").slice(0, 60),
      status: ["ready", "checking", "missing", "warning"].includes(check.status) ? check.status : "error",
    })) };
}
