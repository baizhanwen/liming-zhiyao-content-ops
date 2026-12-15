import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { runtimeFixture } from "./helpers/runtime-fixture.mjs";

async function fixture(t) {
  const f = runtimeFixture(t);
  await f.initialize();
  const owner = f.sqlite.prepare("SELECT id FROM users LIMIT 1").get();
  const organization = f.sqlite.prepare("SELECT id FROM organizations LIMIT 1").get();
  const projectId = crypto.randomUUID(), otherProjectId = crypto.randomUUID(), now = new Date().toISOString();
  f.identity.userId = owner.id;
  for (const id of [projectId, otherProjectId]) f.sqlite.prepare("INSERT INTO projects (id,organization_id,name,client_name,status,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?,?)")
    .run(id, organization.id, "Test project", "Test client", owner.id, owner.id, now, now);
  Object.assign(f.runtime, {
    getProjectAccess: async (_subject, org, project) => org === organization.id && [projectId, otherProjectId].includes(project)
      ? { userId: owner.id, organizationId: org, projectId: project, organizationRole: "admin", projectRole: null } : null,
    canWriteProjectAccess: () => true,
    hashInvitationToken: async value => createHash("sha256").update(value).digest("hex"),
    getMediaBucket: () => ({ head: async () => null }), getLegacyMediaBucket: () => null,
  });
  f.mockModule("cloudflare:workers", { env: { ANALYZER_SERVICE_TOKEN: "synthetic-service-token" } });
  f.mock("lib/operations.ts", { checkOrganizationQuota: async () => ({ allowed: true, limit: 1000, current: 0 }) });
  f.mock("lib/analyzer-readiness.ts", { readAnalyzerReadiness: async () => ({}), analyzerReadinessError: () => null });
  const scope = { organizationId: organization.id, projectId };
  const request = (url, body, internal = false) => new Request(`http://localhost${url}`, {
    method: "POST", headers: { "content-type": "application/json", ...(internal ? { authorization: "Bearer synthetic-service-token" } : {}) }, body: JSON.stringify(body),
  });
  const submit = (options = {}) => f.load("app/api/videos/from-url/route.ts").POST(request("/api/videos/from-url", {
    ...scope, url: "https://www.douyin.com/video/1234567890123456789", ...options,
  }));
  const claim = () => f.load("app/api/internal/analysis-jobs/claim/route.ts").POST(request("/claim", { workerId: "test-worker", leaseSeconds: 300 }, true));
  const finish = id => f.sqlite.prepare("UPDATE analysis_jobs SET status='completed',lease_owner=NULL,lease_expires_at=NULL WHERE id=?").run(id);
  const reanalyze = (videoId, options = {}) => f.load("app/api/videos/[videoId]/reanalyze/route.ts").POST(request("/reanalyze", { ...scope, ...options }), { params: Promise.resolve({ videoId }) });
  return { ...f, scope, projectId, otherProjectId, submit, claim, finish, reanalyze, request };
}

test("transcript-review migration retains historical jobs and restricts boolean values", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE analysis_jobs(id TEXT PRIMARY KEY); INSERT INTO analysis_jobs VALUES('historical')");
    db.exec(readFileSync(new URL("../drizzle/0052_analysis_transcript_review.sql", import.meta.url), "utf8"));
    assert.equal(db.prepare("SELECT transcript_review_enabled FROM analysis_jobs").get().transcript_review_enabled, 1);
    assert.throws(() => db.exec("INSERT INTO analysis_jobs(id,transcript_review_enabled) VALUES('invalid',2)"), /CHECK constraint failed/);
  } finally { db.close(); }
});

test("URL submissions persist explicit false, true and legacy default and claims deliver booleans", async t => {
  const f = await fixture(t);
  for (const [index, option] of [false, true, undefined].entries()) {
    const response = await f.submit({ url: `https://www.douyin.com/video/123456789012345678${index}`, ...(option === undefined ? {} : { transcriptReviewEnabled: option }) });
    assert.equal(response.status, 202);
    const created = await response.json();
    assert.equal(created.job.transcript_review_enabled, option !== false);
    assert.equal(f.sqlite.prepare("SELECT transcript_review_enabled FROM analysis_jobs WHERE id=?").get(created.job.id).transcript_review_enabled, option === false ? 0 : 1);
    const claimed = await f.claim();
    assert.equal(claimed.status, 200);
    assert.equal((await claimed.json()).job.source.transcript_review_enabled, option !== false);
    f.finish(created.job.id);
  }
});

test("URL and reanalysis APIs reject non-boolean review values before creating jobs", async t => {
  const f = await fixture(t);
  for (const value of ["false", 0, null, {}]) {
    const response = await f.submit({ transcriptReviewEnabled: value });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "INVALID_TRANSCRIPT_REVIEW_OPTION");
  }
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM analysis_jobs").get().n, 0);
  const created = await (await f.submit({ transcriptReviewEnabled: false })).json();
  f.finish(created.job.id);
  assert.equal((await f.reanalyze(created.video.id, { transcriptReviewEnabled: "false" })).status, 400);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM analysis_jobs").get().n, 1);
});

test("cross-project reuse requires the same review option and does not create references on mismatch", async t => {
  const f = await fixture(t);
  const original = await (await f.submit({ transcriptReviewEnabled: false })).json();
  const mismatch = await f.submit({ projectId: f.otherProjectId, transcriptReviewEnabled: true });
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).error.code, "TRANSCRIPT_REVIEW_OPTION_MISMATCH");
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM project_video_references").get().n, 0);
  const reused = await f.submit({ projectId: f.otherProjectId, transcriptReviewEnabled: false });
  assert.equal(reused.status, 200);
  const body = await reused.json();
  assert.equal(body.reused, true);
  assert.equal(body.job.id, original.job.id);
  assert.equal(body.job.transcript_review_enabled, false);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM analysis_jobs").get().n, 1);
});

test("a new pending review choice cannot silently reuse an older report made with another choice", async t => {
  const f = await fixture(t);
  const original = await (await f.submit({ transcriptReviewEnabled: true })).json();
  f.finish(original.job.id);
  const now = new Date().toISOString();
  f.sqlite.prepare("INSERT INTO video_analyses (id,organization_id,project_id,video_id,analysis_job_id,schema_version,report_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,'analysis.v12','{}',?,?,?)")
    .run(crypto.randomUUID(), f.scope.organizationId, f.projectId, original.video.id, original.job.id, f.identity.userId, now, now);
  const next = await f.reanalyze(original.video.id, { transcriptReviewEnabled: false });
  assert.equal(next.status, 201);
  const reuse = await f.submit({ projectId: f.otherProjectId, transcriptReviewEnabled: false });
  assert.equal(reuse.status, 409);
  assert.equal((await reuse.json()).error.code, "TRANSCRIPT_REVIEW_OPTION_MISMATCH");
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM project_video_references").get().n, 0);
});

test("retry retains review choice while reanalysis inherits it and permits an explicit override", async t => {
  const f = await fixture(t);
  const original = await (await f.submit({ transcriptReviewEnabled: false })).json();
  f.sqlite.prepare("UPDATE analysis_jobs SET status='failed' WHERE id=?").run(original.job.id);
  const retry = await f.load("app/api/analysis-jobs/[jobId]/retry/route.ts").POST(f.request("/retry", {}), { params: Promise.resolve({ jobId: original.job.id }) });
  assert.equal(retry.status, 200);
  assert.equal(f.sqlite.prepare("SELECT transcript_review_enabled FROM analysis_jobs WHERE id=?").get(original.job.id).transcript_review_enabled, 0);
  f.finish(original.job.id);
  const inherited = await f.reanalyze(original.video.id);
  assert.equal(inherited.status, 201);
  const inheritedBody = await inherited.json();
  assert.equal(inheritedBody.job.transcript_review_enabled, false);
  f.finish(inheritedBody.job.id);
  const overridden = await f.reanalyze(original.video.id, { transcriptReviewEnabled: true });
  assert.equal(overridden.status, 201);
  assert.equal((await overridden.json()).job.transcript_review_enabled, true);
});

test("manual reanalysis preserves corrected text and inherits disabled AI review through claim", async t => {
  const f = await fixture(t);
  const original = await (await f.submit({ transcriptReviewEnabled: false })).json();
  f.finish(original.job.id);
  const correctedText = "人工确认的版本号与专有名称";
  const saved = await f.load("app/api/videos/[videoId]/transcript/route.ts").POST(f.request("/transcript", {
    ...f.scope, segments: [{ startMs: 0, endMs: 1000, text: correctedText }], reanalyze: true,
  }), { params: Promise.resolve({ videoId: original.video.id }) });
  assert.equal(saved.status, 201);
  const body = await saved.json();
  assert.equal(body.job.transcript_review_enabled, false);
  assert.equal(f.sqlite.prepare("SELECT input_transcript_id FROM analysis_jobs WHERE id=?").get(body.job.id).input_transcript_id, body.transcript.id);
  const claimed = await f.claim();
  assert.equal(claimed.status, 200);
  const job = (await claimed.json()).job;
  assert.equal(job.source.transcript_review_enabled, false);
  assert.equal(job.source.manual_transcript.id, body.transcript.id);
  assert.equal(job.source.manual_transcript.segments[0].text, correctedText);
  f.finish(body.job.id);
  const reanalysis = await f.reanalyze(original.video.id);
  const reanalysisBody = await reanalysis.json();
  assert.equal(reanalysis.status, 201);
  assert.equal(f.sqlite.prepare("SELECT input_transcript_id FROM analysis_jobs WHERE id=?").get(reanalysisBody.job.id).input_transcript_id, body.transcript.id);
});

async function manualArchiveFixture(t) {
  const f = await fixture(t);
  const original = await (await f.submit()).json();
  f.finish(original.job.id);
  const now = new Date().toISOString(), videoId = original.video.id;
  const addArchive = (name, video = videoId) => {
    const id = crypto.randomUUID();
    f.sqlite.prepare(`INSERT INTO media_assets(id,organization_id,project_id,video_id,kind,r2_key,filename,content_type,size_bytes,sha256,status,created_by,updated_by,created_at,updated_at)
      VALUES(?,?,?,?,'source_video',?,?,'video/mp4',8,?,'active',?,?,?,?)`)
      .run(id, f.scope.organizationId, f.projectId, video, name, name, "a".repeat(64), f.identity.userId, f.identity.userId, now, now);
    return id;
  };
  const archiveId = addArchive("inspected.mp4"), otherAsset = addArchive("current.mp4");
  f.sqlite.prepare("UPDATE videos SET media_asset_id=? WHERE id=?").run(otherAsset, videoId);
  f.runtime.getMediaBucket = () => ({ head: async () => ({ size: 8 }) });
  const correct = (options = {}) => f.load("app/api/videos/[videoId]/transcript/route.ts").POST(f.request("/transcript", {
    ...f.scope, segments: [{ startMs: 0, endMs: 1000, text: "人工核对后的文本" }], reanalyze: true,
    mediaAssetId: archiveId, expectedTranscriptVersion: 0, ...options,
  }), { params: Promise.resolve({ videoId }) });
  return { ...f, videoId, archiveId, otherAsset, addArchive, correct, now };
}

test("manual reanalysis uses the inspected archive and the new transcript through claim, source and report", async t => {
  const f = await manualArchiveFixture(t);
  const result = await f.correct({ collectionMode: "cookie" });
  assert.equal(result.status, 201);
  const { transcript, job } = await result.json();
  const workerJob = (await (await f.claim()).json()).job;
  assert.equal(workerJob.id, job.id);
  assert.equal(workerJob.source_type, "upload");
  assert.equal(workerJob.source.media_asset_id, f.archiveId);
  assert.equal(workerJob.source.collection_mode, "anonymous");
  assert.equal(workerJob.source.manual_transcript.id, transcript.id);
  assert.equal(workerJob.source.manual_transcript.segments[0].text, "人工核对后的文本");
  const readKeys = [];
  f.runtime.getMediaObject = async key => {
    readKeys.push(key);
    return { source: "primary", object: { body: "original", size: 8, httpEtag: '"synthetic"', writeHttpMetadata: headers => headers.set("content-type", "video/mp4") } };
  };
  const download = suffix => f.load("app/api/internal/analysis-jobs/[jobId]/source/route.ts").GET(new Request("http://localhost/source" + suffix, { headers: {
    authorization: "Bearer synthetic-service-token", "x-worker-id": "test-worker", "x-worker-attempt": "1",
  } }), { params: Promise.resolve({ jobId: job.id }) });
  const whole = await download("");
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), "original");
  assert.equal((await download("?assetId=" + f.archiveId)).status, 200);
  assert.equal((await download("?assetId=" + f.otherAsset)).status, 409);
  assert.deepEqual(readKeys, ["inspected.mp4", "inspected.mp4"]);
  const analysisId = crypto.randomUUID();
  f.sqlite.prepare("INSERT INTO video_analyses(id,organization_id,project_id,video_id,analysis_job_id,schema_version,report_json,created_by,created_at,updated_at) VALUES(?,?,?,?,?,'analysis.v12','{}',?,?,?)")
    .run(analysisId, f.scope.organizationId, f.projectId, f.videoId, job.id, f.identity.userId, f.now, f.now);
  const readReport = () => f.load("lib/analysis-media.ts").readScopedAnalysisMedia(f.db, { ...f.scope, videoId: f.videoId }, analysisId);
  assert.equal((await readReport()).media.id, f.archiveId);
  f.sqlite.prepare("UPDATE media_assets SET status='deleted' WHERE id=?").run(f.archiveId);
  assert.equal((await readReport()).media, null);
});

test("stale and concurrent corrections leave no new transcript, task or audit entry", async t => {
  const f = await manualArchiveFixture(t);
  assert.equal((await f.correct({ reanalyze: false, expectedTranscriptVersion: 5 })).status, 409);
  const competitor = crypto.randomUUID();
  f.runtime.getMediaBucket = () => ({ head: async () => {
    f.sqlite.prepare("INSERT INTO video_transcripts(id,organization_id,project_id,video_id,version,language,source,full_text,segments_json,created_by,created_at,updated_at) VALUES(?,?,?,?,1,'zh','manual','别处已确认','[]',?,?,?)")
      .run(competitor, f.scope.organizationId, f.projectId, f.videoId, f.identity.userId, f.now, f.now);
    return { size: 8 };
  } });
  const response = await f.correct();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "TRANSCRIPT_VERSION_CHANGED");
  assert.deepEqual(f.sqlite.prepare("SELECT id FROM video_transcripts").all().map(t => t.id), [competitor]);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM analysis_jobs WHERE input_transcript_id IS NOT NULL").get().n, 0);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action IN ('analysis_job.manual_reanalysis_created','video.transcript_corrected')").get().n, 0);
});

test("an inaccessible or missing inspected archive prevents a manual job from using other media", async t => {
  const f = await manualArchiveFixture(t);
  const other = await (await f.submit({ url: "https://www.douyin.com/video/1234567890123456890" })).json();
  const otherArchive = f.addArchive("other-video.mp4", other.video.id);
  assert.equal((await f.correct({ mediaAssetId: otherArchive })).status, 409);
  f.runtime.getMediaBucket = () => ({ head: async () => ({ size: 7 }) });
  assert.equal((await f.correct()).status, 409);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM video_transcripts").get().n, 0);
});

test("a leased subtitle inspection blocks ordinary claims only while it runs", async t => {
  const f = await manualArchiveFixture(t);
  assert.equal((await f.correct()).status, 201);
  const future = new Date(Date.now() + 120000).toISOString();
  f.sqlite.prepare(`INSERT INTO subtitle_inspections(id,organization_id,project_id,video_id,media_asset_id,start_ms,end_ms,status,lease_expires_at,created_at,expires_at)
    VALUES(?,?,?,?,?,0,1000,'running',?,?,?)`).run(crypto.randomUUID(), f.scope.organizationId, f.projectId, f.videoId, f.archiveId, future, f.now, future);
  assert.equal((await f.claim()).status, 204);
  f.sqlite.prepare("UPDATE subtitle_inspections SET lease_expires_at='2000-01-01T00:00:00.000Z'").run();
  assert.equal((await f.claim()).status, 200);
});
