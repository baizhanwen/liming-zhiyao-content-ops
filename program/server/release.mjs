import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { digest, readMigrations } from "./migrations.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const outDir = path.join(root, "dist");
export const manifestPath = path.join(outDir, "server/liming-release.json");

export const runtimeFiles = [
  "package.json", "package-lock.json", "scripts/sync-authorized-knowledge.mjs",
  "resources/delivery/recover-startup-work.sql", "resources/authorized/dbskill/atoms.jsonl",
  "server/start.mjs", "server/manage.mjs", "server/installation.mjs",
  "server/migrations.mjs", "server/release.mjs", "server/sqlite.mjs",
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
