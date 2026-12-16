import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { digest } from "./migrations.mjs";
import { readRelease, root, runtimeFiles } from "./release.mjs";

const { buildId, migrations } = readRelease();
if (!/^[a-z0-9-]+$/.test(buildId)) throw new Error("Invalid release ID");
const directory = path.join(root, "deliveries");
mkdirSync(directory, { recursive: true });
const filename = "liming-server-" + buildId + ".tar.gz";
const archive = path.join(directory, filename);
// Only ship runtime inputs. No dev settings, SQLite, downloads, cookies or node_modules.
const result = spawnSync("tar", ["-czf", archive, ...runtimeFiles, "dist/client", "dist/server",
  ...migrations.map(migration => "drizzle/" + migration.name),
  "docs/operations/linux-server.md", "docs/operations/platform-ops.md",
], { cwd: root, windowsHide: true, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
const checksum = digest(readFileSync(archive));
writeFileSync(archive + ".sha256", checksum + "  " + filename + "\n");
console.log("Server archive", archive, "sha256", checksum);
