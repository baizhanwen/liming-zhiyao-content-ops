import { getD1 } from "../../../db/runtime";
import { buildInfo, serverDatabaseStatus, serverMediaStatus } from "../../../lib/build-info";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = getD1();
    const schema = await db.prepare(`SELECT 1 AS ready,
      EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='d1_migrations') AS tracked
      WHERE (SELECT count(*) FROM sqlite_master WHERE type='table'
        AND name IN ('users','organizations','installation_settings','local_sessions',
          'projects','content_items','analysis_jobs','subtitle_inspections')) = 8`).first<{ ready: number; tracked: number }>();
    if (!schema?.ready) throw new Error("Incomplete schema");
    const verified = serverDatabaseStatus?.();
    const local = !verified && schema.tracked
      ? await db.prepare("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1").first<{ name: string }>()
      : null;
    const databaseMigrationVersion = verified?.version ?? local?.name?.replace(/\.sql$/, "") ?? "unknown";
    let mediaStorage: string | undefined;
    if (verified) {
      try { mediaStorage = serverMediaStatus?.() ?? "unavailable"; }
      catch { mediaStorage = "unavailable"; }
    }
    const ready = mediaStorage !== "unavailable";
    return Response.json(
      { status: ready ? "ok" : "degraded", database: "ready", service: "liming-zhiyao", ...buildInfo, databaseMigrationVersion,
        ...(verified ? { databaseEngine: "sqlite", migrationCount: verified.count, mediaStorage } : {}) },
      { status: ready ? 200 : 503, headers: { "cache-control": "no-store" } },
    );
  } catch {
    return Response.json(
      { status: "degraded", database: "unavailable", service: "liming-zhiyao", ...buildInfo, databaseMigrationVersion: "unknown" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
