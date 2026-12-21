import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digest, readMigrations } from "./migrations.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const outDir = path.join(root, "dist");
export const manifestPath = path.join(outDir, "server/liming-release.json");

// Never recurse into virtualenvs, cookies, downloads or the collector's node_modules.
const analyzer = "services/analyzer/liming_analyzer";
const analyzerModules = ["", "/douyin_collector", "/douyin_collector/python"].flatMap(suffix => {
  const dir = analyzer + suffix;
  return readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter(item => item.isFile() && /^[a-zA-Z_][a-zA-Z0-9_]*\.py$/.test(item.name))
    .map(item => dir + "/" + item.name);
}).sort();

export const runtimeFiles = [
  "package.json", "package-lock.json", "scripts/sync-authorized-knowledge.mjs",
  "resources/delivery/recover-startup-work.sql", "resources/authorized/dbskill/atoms.jsonl",
  "server/start.mjs", "server/manage.mjs", "server/import-worker.mjs", "server/installation.mjs",
  "server/migrations.mjs", "server/release.mjs", "server/sqlite.mjs", "server/media.mjs", "server/uploads.mjs",
  "server/liming-ops.service", "server/liming-ops.sh", "public/favicon.svg", "server/analysis-capacity.mjs",
  ...["start.mjs", "account.mjs", "auth.mjs", "summary.mjs", "monitor.mjs", "entry.mjs", "index.html", "app.css", "app.js"]
    .map(name => "server/ops/" + name),
  "server/analyzer.py", "server/liming-analyzer.service", "server/liming.service",
  "services/analyzer/pyproject.toml", "services/analyzer/uv.lock", ...analyzerModules,
  ...["CONTENT_ANALYSIS_CONTRACT.md", "content-report-contract.v1.json", "video-taxonomy.v1.json"]
    .map(name => analyzer + "/resources/" + name),
  ...["README.md", "SOURCE.json", "LICENSES/moby-Apache-2.0.txt", "LICENSES/playwright-Apache-2.0.txt",
    "LICENSES/skill-collect-MIT.txt", "node/capture-douyin.mjs", "node/package.json", "node/package-lock.json",
    "node/seccomp_playwright_1.64.1.json", "node/seccomp_profile.json"]
    .map(name => analyzer + "/douyin_collector/" + name),
];

export function describeRelease() {
  const migrations = readMigrations(path.join(root, "drizzle"));
  const compiled = ["client", "server"].flatMap(dir =>
    readdirSync(path.join(outDir, dir), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
      .filter(file => file !== "dist/server/liming-release.json")
  ).sort();
  const hash = digest(JSON.stringify({
    files: [...runtimeFiles, ...compiled].map(file => [file, digest(readFileSync(path.join(root, file)))]),
    migrations: migrations.map(({ name, checksum }) => [name, checksum]),
  }));
  return { hash, migrations };
}

export function readRelease() {
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch { throw new Error("Missing server build. Run npm run build in the release directory."); }
  const { hash, migrations } = describeRelease();
  if (manifest.hash !== hash) throw new Error("Application and release files differ. Rebuild before migrating or starting.");
  return { buildId: manifest.buildId, migrations };
}
