import { acquireLock, initialize, openInstallation, pathsFor } from "./installation.mjs";
import { readRelease } from "./release.mjs";

function manage(action) {
  if (!["init", "migrate", "status"].includes(action)) throw new Error("Expected init, migrate or status");
  process.umask(0o077);
  const release = readRelease();
  const paths = pathsFor(process.env.LIMING_HOME, action === "init");
  const unlock = action === "status" ? () => {} : acquireLock(paths);
  try {
    if (action === "init") {
      const result = initialize(paths, release.migrations);
      console.log("Initialized SQLite", paths.db, result);
      console.log("Read the one-time administrator code privately at", paths.code);
    } else {
      const { sqlite, status } = openInstallation(paths, release.migrations, { upgrade: action === "migrate" });
      sqlite.close();
      console.log("SQLite ready", paths.db, release.buildId, status);
    }
  } finally { unlock(); }
}

try { manage(process.argv[2]); }
catch (error) { console.error(error.message); process.exitCode = 1; }
