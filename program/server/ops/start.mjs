import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify, parseArgs } from "node:util";
import { browserOrigin, openAccounts, operationsHome, OpsError } from "./auth.mjs";
import { createMonitor, readSummary } from "./monitor.mjs";
import { embeddedPath, operationsOrigin, workbenchOrigin } from "./entry.mjs";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["../../public/favicon.svg", "image/svg+xml"]],
]);
const types = new Map([["web", "liming.service"], ["analyzer", "liming-analyzer.service"]]);
const localActions = new Set(["setup", "check", "start", "stop"]);

async function input(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) throw new OpsError(415, "仅支持 JSON。");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new OpsError(413, "请求过大。");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* invalid body */ }
  throw new OpsError(400, "请求格式无效。");
}

async function restart(unit) {
  await promisify(execFile)("/usr/bin/systemctl", ["--no-ask-password", "--no-block", "restart", unit],
    { timeout: 10000, windowsHide: true, maxBuffer: 8192 });
}

export async function startOperations({
  home, port = 3100, webPort = 3000, tunnelPort, statusDir, local = false, allowRestart = false, restartService = restart,
}) {
  if (![port, webPort].every(p => Number.isInteger(p) && (p === 0 || (p >= 1024 && p <= 65535))) ||
      (port && port === webPort)) throw new Error("Choose a distinct operations port between 1024 and 65535.");
  if (!local && !path.isAbsolute(statusDir || "")) throw new Error("Set LIMING_STATUS_DIR to the status handoff directory.");
  const origins = new Set();
  if (tunnelPort !== undefined) {
    if (local || tunnelPort === webPort) throw new Error("Use a dedicated browser port for the server SSH tunnel.");
    origins.add(browserOrigin(tunnelPort));
  }
  const dev = local ? await import("./local.mjs") : null;
  if (dev && port && dev.webPort() === port) throw new Error("Choose a different local operations port.");
  const accounts = openAccounts(home);
  const monitor = createMonitor({ accounts, source: dev?.localSummary ?? (() => readSummary(statusDir)),
    port: dev?.webPort ?? (() => webPort), local });
  let origin, controlling = false;
  async function api(req, route) {
    const body = await input(req);
    if (["pair", "activate", "login"].includes(route)) {
      const auth = await accounts.authenticate(route, body);
      if (route === "pair") {
        auth.local = local;
        const file = path.join(home, "activate-" + auth.name + ".txt");
        try { if (readFileSync(file, "utf8").trim() === body.ticket) unlinkSync(file); }
        catch { /* The host may have issued the token directly in its terminal. */ }
      }
      return auth;
    }
    // Origin-scoped JS memory only. HTTP cookies are shared across ports and never authorize this listener.
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || "")?.[1];
    const user = accounts.session(token);
    if (route === "logout") { accounts.logout(token); return { ok: true }; }
    if (route === "status") {
      if (body.open === true) accounts.audit(user.name, "view");
      return { user, allowRestart: !!allowRestart && !dev, status: await monitor.status() };
    }
    if (route === "events" || route === "audit") {
      accounts.audit(user.name, route);
      return { rows: route === "audit" ? accounts.history() : accounts.events() };
    }
    if (route === "environment" && dev) {
      accounts.audit(user.name, "environment");
      return dev.environment();
    }
    if (route === "control") {
      const action = body.action;
      if (!(dev ? localActions.has(action) : types.has(action))) throw new OpsError(400, "操作不在许可范围内。");
      if (!dev && !allowRestart) {
        accounts.audit(user.name, action, "denied");
        throw new OpsError(403, "主机尚未开放重启权限。");
      }
      if (controlling) throw new OpsError(409, "已有操作正在执行。");
      accounts.authorize(token, body.otp, action);
      controlling = true;
      try {
        const status = await monitor.refresh();
        if (["web", "analyzer", "stop", "setup"].includes(action) &&
            (status.queue?.running || status.queue?.stopping || (status.states.web === "ok" && !status.queue))) {
          throw new OpsError(409, "有分析任务正在执行、停止或暂时无法确认队列，请稍后再试。");
        }
        if (dev) await dev.environment(action);
        else await restartService(types.get(action));
        accounts.audit(user.name, action, "accepted");
        return { ok: true };
      } catch (error) {
        accounts.audit(user.name, action, "failed");
        if (error instanceof OpsError) throw error;
        throw new OpsError(503, "主机未接受操作。请检查服务权限与本地日志。");
      } finally { controlling = false; }
    }
    throw new OpsError(404, "接口不存在。");
  }

  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 8000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const json = (code, value) => {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    try {
      const requestOrigin = "http://" + req.headers.host;
      if (!origins.has(requestOrigin) || (req.headers.origin && req.headers.origin !== requestOrigin)
          || req.headers.forwarded || req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]) {
        throw new OpsError(403, "仅允许通过本机运维端口访问。");
      }
      // Only the read-only, forwarded listener can render in the private workbench.
      // Keep the normal login, enrollment page and all API responses unframeable.
      if (req.method === "GET" && req.url === embeddedPath && !local && !allowRestart
          && tunnelPort && requestOrigin === operationsOrigin && requestOrigin === browserOrigin(tunnelPort)) {
        const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
        res.removeHeader("X-Frame-Options");
        res.setHeader("Content-Security-Policy", String(res.getHeader("Content-Security-Policy"))
          .replace("frame-ancestors 'none'", "frame-ancestors " + workbenchOrigin));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html.replace("<html ", '<html data-workbench="' + workbenchOrigin + '" '));
        return;
      }
      const asset = assets.get(req.url);
      if (req.method === "GET" && asset) {
        const bytes = readFileSync(new URL(asset[0], import.meta.url));
        res.writeHead(200, { "content-type": asset[1] });
        res.end(bytes);
        return;
      }
      if (req.method !== "POST" || !/^\/ops\/[a-z]+$/.test(req.url)) throw new OpsError(404, "接口不存在。");
      if (req.headers.origin !== requestOrigin) throw new OpsError(403, "请从运维后台发起请求。");
      json(200, await api(req, req.url.slice(5)));
    } catch (error) {
      if (error instanceof OpsError) json(error.status, { error: error.message });
      else json(503, { error: "运维服务暂不可用。请检查本机服务及数据目录。" });
    }
  });
  server.maxConnections = 32;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        origin = browserOrigin(server.address().port);
        origins.add(origin);
        resolve();
      });
    });
    await monitor.refresh();
  } catch (error) {
    server.close();
    await monitor.stop();
    accounts.close();
    throw error;
  }
  return {
    origin,
    async stop() {
      await new Promise(resolve => server.close(resolve));
      await monitor.stop();
      accounts.close();
    },
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({ options: { local: { type: "boolean" } } });
    const local = !!values.local;
    const ops = await startOperations({
      home: operationsHome(local), local, port: Number(process.env.LIMING_OPS_PORT || 3100),
      tunnelPort: !local && process.env.LIMING_OPS_TUNNEL_PORT ? Number(process.env.LIMING_OPS_TUNNEL_PORT) : undefined,
      webPort: Number(process.env.PORT || 3000), statusDir: process.env.LIMING_STATUS_DIR,
      allowRestart: !local && process.platform === "linux" && process.env.LIMING_OPS_RESTART === "1",
    });
    console.log("Liming operations ready", ops.origin);
    let stopping = false;
    const stop = () => {
      if (!stopping) { stopping = true; void ops.stop(); }
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    console.error(error.code === "EADDRINUSE" ? "运维端口已占用。请核对服务或更换 LIMING_OPS_PORT。" : error.message);
    process.exitCode = 1;
  }
}
