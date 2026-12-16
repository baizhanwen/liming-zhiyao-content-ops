import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describeRelease, manifestPath, root } from "./release.mjs";

const result = spawnSync(process.execPath, [path.join(root, "node_modules/vinext/dist/cli.js"), "build"], {
  cwd: root, stdio: "inherit", windowsHide: true,
  env: { ...process.env, NODE_ENV: "production", LIMING_SERVER_BUILD: "1" },
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

function git(...args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).stdout?.trim();
}
// git archive fills this placeholder, including on a build host without .git.
const exported = "$Format:%H$";
const commit = /^[a-f0-9]{40,64}$/.test(exported) ? exported.slice(0, 12) : null;
const head = commit || git("rev-parse", "--short=12", "HEAD");
const revision = head ? head + (!commit && git("status", "--porcelain") ? "-dirty" : "") : "source";
const { hash, migrations } = describeRelease();
const buildId = revision + "-" + hash.slice(0, 12);
const entry = readFileSync(path.join(root, "dist/server/index.js"), "utf8");
if (entry.includes("cloudflare:workers")) throw new Error("Unexpected Worker binding in Node server entry");
writeFileSync(manifestPath, JSON.stringify({ buildId, hash, migrations: migrations.map(m => m.name) }) + "\n");
console.log("Self-hosted server built", buildId, "· start with npm start");
