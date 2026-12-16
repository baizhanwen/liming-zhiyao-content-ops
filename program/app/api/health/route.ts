import { getD1 } from "../../../db/runtime";
import { buildInfo, serverDatabaseStatus, serverMediaStatus } from "../../../lib/build-info";

export const dynamic = "force-dynamic";

// Anonymous probes need a result, never infrastructure or release details.
// Only the Windows launcher's local instance check uses a source identity.
export async function GET(request?: Request) {
  let ready = false;
  try {
    const schema = await getD1().prepare(`SELECT 1 AS ready WHERE (SELECT count(*) FROM sqlite_master WHERE type='table'
      AND name IN ('users','organizations','installation_settings','local_sessions',
        'projects','content_items','analysis_jobs','subtitle_inspections')) = 8`).first<{ ready: number }>();
    if (schema?.ready) {
      if (serverDatabaseStatus) serverDatabaseStatus();
      ready = !serverDatabaseStatus || serverMediaStatus?.() === "filesystem";
    }
  } catch { /* Details belong in the private dashboard only. */ }
  const local = !serverDatabaseStatus && request && buildInfo.localRuntimeSourceId &&
    ["127.0.0.1", "localhost", "[::1]"].includes(new URL(request.url).hostname);
  return Response.json({ status: ready ? "ok" : "degraded",
    ...(local ? { localRuntimeSourceId: buildInfo.localRuntimeSourceId } : {}) },
  { status: ready ? 200 : 503, headers: { "cache-control": "no-store" } });
}
