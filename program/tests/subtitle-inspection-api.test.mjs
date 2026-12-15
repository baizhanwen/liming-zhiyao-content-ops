import assert from "node:assert/strict";
import test from "node:test";
import { runtimeFixture } from "./helpers/runtime-fixture.mjs";

async function fixture(t) {
  const f = runtimeFixture(t);
  const owner = await f.initialize();
  f.identity.userId = owner.userId;
  const organizationId = owner.organizationId;
  const projectId = "subtitle-project";
  const videoId = "subtitle-video";
  const mediaAssetId = "subtitle-archive";
  const now = new Date().toISOString();
  const sha256 = "a".repeat(64);
  f.sqlite.prepare(`INSERT INTO projects(id,organization_id,name,client_name,created_at,updated_at,created_by,updated_by)
    VALUES (?,?,'Subtitle project','Test company',?,?,?,?)`).run(projectId, organizationId, now, now, owner.userId, owner.userId);
  f.sqlite.prepare(`INSERT INTO videos(id,organization_id,project_id,platform,source_type,created_at,updated_at,created_by,updated_by)
    VALUES (?, ?, ?, 'upload', 'upload', ?, ?, ?, ?)`).run(videoId, organizationId, projectId, now, now, owner.userId, owner.userId);
  f.sqlite.prepare(`INSERT INTO media_assets(id,organization_id,project_id,video_id,kind,r2_key,filename,content_type,size_bytes,sha256,created_at,updated_at,created_by,updated_by)
    VALUES (?,?,?,?, 'source_video','selected-original', 'original.mp4','video/mp4',3,?,?,?,?,?)`)
    .run(mediaAssetId, organizationId, projectId, videoId, sha256, now, now, owner.userId, owner.userId);
  let writable = true;
  f.runtime.getProjectAccess = async (_subject, org, project) => org === organizationId && project === projectId ? {} : null;
  f.runtime.canWriteProjectAccess = () => writable;
  f.runtime.getMediaObject = async key => {
    assert.equal(key, "selected-original");
    return { object: { size: 3, body: new Blob(["mp4"]).stream(), httpEtag: '"test"', writeHttpMetadata: headers => headers.set("content-type", "video/mp4") } };
  };
  f.mockModule("cloudflare:workers", { env: { ANALYZER_SERVICE_TOKEN: "synthetic-worker-token" } });
  const user = f.load("app/api/videos/[videoId]/subtitle-inspection/route.ts");
  const work = f.load("app/api/internal/subtitle-inspections/[inspectionId]/route.ts");
  const queue = f.load("app/api/internal/subtitle-inspections/claim/route.ts");
  const endpoint = "http://localhost/api/videos/subtitle-video/subtitle-inspection";
  const context = { params: Promise.resolve({ videoId }) };
  const serviceHeaders = { authorization: "Bearer synthetic-worker-token", "content-type": "application/json" };
  return { ...f, projectId, organizationId, mediaAssetId,
    create: (overrides = {}) => user.POST(new Request(endpoint, { method: "POST",
      body: JSON.stringify({ organizationId, projectId, mediaAssetId, startMs: 4600, endMs: 7800, ...overrides }) }), context),
    read: inspectionId => user.GET(new Request(endpoint + "?" + new URLSearchParams({ inspectionId, organizationId, projectId })), context),
    claim: (headers = serviceHeaders) => queue.POST(new Request("http://localhost/claim", { method: "POST", headers, body: '{"workerId":"ocr-test-worker"}' })),
    fromWorker: (method, inspection, body, leaseToken = inspection.leaseToken) => work[method](
      new Request("http://localhost/worker", { method, headers: { ...serviceHeaders, "x-inspection-lease": leaseToken },
        body: body === undefined ? undefined : JSON.stringify(body) }), { params: Promise.resolve({ inspectionId: inspection.id }) }),
    denyWrite: () => { writable = false; },
  };
}

test("selected archive, region, and JPEG are bound to a fenced inspection and are only visible inside the authorized project", async t => {
  const f = await fixture(t);
  assert.equal((await f.claim({})).status, 401);
  assert.equal((await f.claim()).status, 204, "reading the analysis did not enqueue OCR");
  assert.equal((await f.create({ projectId: "other" })).status, 403);
  assert.equal((await f.create({ mediaAssetId: "another-archive" })).status, 404);
  assert.equal((await f.create({ endMs: 50000 })).status, 400);
  const first = await (await f.create()).json();
  assert.equal(first.status, "queued");
  assert.equal(first.leaseToken, undefined);
  assert.equal((await (await f.create()).json()).id, first.id);
  const { inspection } = await (await f.claim()).json();
  assert.equal(inspection.id, first.id);
  assert.equal(inspection.sizeBytes, 3);
  assert.equal(inspection.startMs, 4600);
  assert.equal(inspection.endMs, 7800);
  assert.equal((await f.claim()).status, 204);
  assert.equal((await f.fromWorker("GET", inspection, undefined, crypto.randomUUID())).status, 409);
  const movie = await f.fromWorker("GET", inspection);
  assert.equal(movie.headers.get("content-type"), "video/mp4");
  assert.equal(await movie.text(), "mp4");
  const frame = { timestampMs: 5000, lines: ["GSAP"], imageBase64: "/9j/2Q==" };
  assert.equal((await f.fromWorker("POST", inspection, { frames: [{ ...frame, timestampMs: 2000 }] })).status, 400);
  assert.equal((await f.fromWorker("POST", inspection, { frames: [frame] })).status, 200);
  assert.equal((await f.fromWorker("GET", inspection)).status, 409);
  const result = await (await f.read(first.id)).json();
  assert.deepEqual(result, { id: first.id, status: "completed", startMs: 4600, endMs: 7800, frames: [frame] });
  assert.equal((await (await f.create()).json()).id, first.id, "cached evidence avoids a new OCR run");
  f.denyWrite();
  assert.equal((await f.read(first.id)).status, 403);
});

test("after a failed inspection, a manual retry receives a new receipt and a stale worker cannot overwrite it", async t => {
  const f = await fixture(t);
  const first = await (await f.create()).json();
  const { inspection } = await (await f.claim()).json();
  assert.equal((await f.fromWorker("POST", inspection, { error: "OCR_UNAVAILABLE" })).status, 200);
  assert.equal((await (await f.read(first.id)).json()).status, "failed");
  const retry = await (await f.create()).json();
  assert.equal(retry.status, "queued");
  assert.notEqual(retry.id, first.id);
  assert.equal((await f.fromWorker("POST", inspection, { error: "INSPECTION_FAILED" })).status, 409);
});
