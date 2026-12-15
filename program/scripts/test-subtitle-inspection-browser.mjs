import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("..", import.meta.url));
const playwright = process.env.LAN_TEST_PLAYWRIGHT_MODULE || path.join(root, ".local/ecommerce-browser/node_modules/playwright/index.mjs");
const { chromium } = await import(pathToFileURL(playwright).href);
const scratch = path.join(root, ".local");
await mkdir(scratch, { recursive: true });
const fixture = await mkdtemp(path.join(scratch, "subtitle-inspection-browser-"));
const rows = [
  { start_ms: 0, end_ms: 2_000, text: "第一句原稿" },
  { start_ms: 2_000, end_ms: 38_000, text: "第二句原稿" },
  { start_ms: 40_000, end_ms: 40_000, text: "没有有效时长" },
];
const day = "2026-01-10T00:00:00Z";
let server, browser;
try {
  await writeFile(path.join(fixture, "index.html"), '<meta charset="utf-8"><main id="root"></main><script src="/entry.tsx" type="module"></script>');
  await writeFile(path.join(fixture, "entry.tsx"), `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { AnalysisDetail } from "../../components/AnalysisDetail";
    const query = new URLSearchParams(location.search);
    createRoot(document.getElementById("root")).render(<AnalysisDetail organizationId="org" projectId="project" videoId="clip" initialAnalysisId={query.get("analysisId") || undefined} />);
  `);
  await writeFile(path.join(fixture, "header.tsx"), "export function ModuleHeader() { return null; }");
  await writeFile(path.join(fixture, "navigation.ts"), `
    export function usePathname() { return location.pathname; }
    export function useSearchParams() { return new URLSearchParams(location.search); }
    export function navigateClientSide(url) { location.assign(url); }
  `);
  server = await createServer({ root: fixture, configFile: false, plugins: [react(), {
    name: "isolated-detail-header",
    resolveId(id) { if (id === "./ModuleHeader") return path.join(fixture, "header.tsx"); },
  }], resolve: { alias: {
    "next/navigation": path.join(fixture, "navigation.ts"),
    "vinext/shims/navigation": path.join(fixture, "navigation.ts"),
  } },
  server: { host: "127.0.0.1", port: 0, fs: { allow: [root] } } });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.LAN_TEST_CHROMIUM_PATH || undefined, headless: true });
  const page = await browser.newPage({ viewport: { width: 920, height: 900 } });
  page.setDefaultTimeout(10_000);
  const imageBase64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    return canvas.toDataURL("image/jpeg").split(",")[1];
  });
  let version = 4, segments = [...rows], mode = "current", failRead = true, framesEmpty = false;
  let lastJob, invalidVersion = false;
  const posts = [], reads = [], writes = [], errors = [];
  page.on("pageerror", reason => errors.push(reason.message));
  await page.route("**/api/**", async route => {
    const req = route.request(), url = new URL(req.url());
    const reply = (json, status = 200) => route.fulfill({ json, status });
    if (url.pathname.endsWith("/transcript")) {
      const data = req.postDataJSON(); writes.push(data);
      if (invalidVersion) return reply({ error: { message: "稿件已更新，请刷新后重新核对。" } }, 409);
      segments = data.segments.map(row => ({ start_ms: row.startMs, end_ms: row.endMs, text: row.text }));
      version++;
      return reply({}, 201);
    }
    if (url.pathname.endsWith("/subtitle-inspection")) {
      if (req.method() === "POST") {
        const data = req.postDataJSON(); posts.push(data);
        lastJob = { id: "inspection-" + posts.length, startMs: data.startMs, endMs: data.endMs };
        return reply({ ...lastJob, status: "queued" });
      }
      reads.push(Object.fromEntries(url.searchParams));
      if (failRead) { failRead = false; return reply({ error: { message: "状态暂不可用" } }, 503); }
      return reply({ ...lastJob, status: "completed", frames: [{
        timestampMs: lastJob.startMs + 20, imageBase64, lines: framesEmpty ? [] : ["核对到的字幕"],
      }] });
    }
    if (url.pathname.endsWith("/manuscript")) return reply({ version: "manuscript.v1", basis: "audio", segments: rows });
    const historic = url.searchParams.has("analysisId");
    return reply({
      video: { id: "clip", title: "字幕核对", media_url: mode === "no-archive" ? null : "/media.mp4", content_type: "video/mp4", platform: "upload", is_shared_reference: mode === "shared",
        subtitle_inspection_media_id: mode === "no-archive" ? null : "archive-17" },
      canWrite: mode !== "readonly", job: null, analysis: historic ? { id: "old", created_at: day, analysis_job_id: "job", schema_version: "legacy", report: {} } : null,
      transcript: { version, language: "zh-CN", full_text: "", created_at: day, source: "manual", segments },
      original_asr_segments: rows.map(row => ({ ...row, text: row.text + "转写" })),
      assets: historic ? [{ id: "asset", analysis_job_id: "job", created_at: day, kind: "subtitle", filename: "manuscript.json", url: "/api/manuscript" }] : [],
    });
  });

  const open = async (search = "") => {
    await page.goto(server.resolvedUrls.local[0] + search);
    await page.getByText("按句核对画面字幕", { exact: true }).click();
    return page.locator(".subtitle-inspection");
  };
  const panel = await open();
  const choose = panel.getByLabel("选择要核对的句子");
  const draft = panel.getByLabel("校正后的句子");
  const request = panel.getByRole("button", { name: "提取这段画面字幕" });
  await choose.selectOption("1");
  await panel.getByLabel("核对时段").selectOption("1");
  assert.equal(posts.length, 0);
  assert.equal(await choose.locator("option").count(), 3);
  await request.click();
  await panel.getByRole("button", { name: "重新读取" }).click();
  const insert = panel.getByRole("button", { name: "插入到校正稿" });
  await insert.click();
  assert.deepEqual(posts, [{ organizationId: "org", projectId: "project", mediaAssetId: "archive-17", startMs: 32_000, endMs: 38_000 }]);
  assert.deepEqual(reads[1], { organizationId: "org", projectId: "project", inspectionId: "inspection-1" });
  assert.equal(await draft.inputValue(), "第二句原稿核对到的字幕");
  assert.deepEqual(await panel.locator(".subtitle-inspection-original p").allTextContents(), ["第二句原稿", "第二句原稿转写"]);
  assert.equal(await panel.getByRole("button", { name: "播放原声 · 00:32" }).isVisible(), true);
  await panel.locator("figure img").evaluate(image => image.decode());
  assert.equal(writes.length, 0);
  await panel.getByRole("button", { name: "保留原句" }).click();
  assert.equal(await draft.inputValue(), "第二句原稿");
  assert.equal(await panel.getByRole("button", { name: "保存校正版", exact: true }).isDisabled(), true);
  await draft.focus();
  await draft.evaluate(field => field.setSelectionRange(3, 5));
  await insert.click();
  assert.equal(await draft.inputValue(), "第二句核对到的字幕");
  await draft.fill("人工选择的内容");
  await panel.getByRole("button", { name: "保存校正版", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "人工校正版已保存" }).waitFor();
  assert.equal(writes[0].reanalyze, false);
  assert.equal(writes[0].expectedTranscriptVersion, 4);
  assert.equal(writes[0].segments[0].text, rows[0].text);
  assert.equal(writes[0].segments[1].text, "人工选择的内容");
  assert.equal(writes[0].segments[2].text, rows[2].text);
  assert.equal(Object.hasOwn(writes[0], "mediaAssetId"), false);

  await open();
  await choose.selectOption("0");
  framesEmpty = true;
  await request.click();
  await panel.getByText("未识别到文字").waitFor();
  assert.equal(await insert.count(), 0);
  await draft.fill("另一个校正");
  invalidVersion = true;
  await panel.getByRole("button", { name: "保存并重新分析" }).click();
  await panel.getByRole("alert").waitFor();
  assert.equal(await draft.inputValue(), "另一个校正");
  assert.equal(writes.at(-1).expectedTranscriptVersion, 5);
  invalidVersion = false;
  await panel.getByRole("button", { name: "保存并重新分析" }).click();
  await page.getByRole("status").filter({ hasText: "分析已进入队列" }).waitFor();
  assert.equal(writes.at(-1).mediaAssetId, "archive-17");
  assert.equal(writes.at(-1).reanalyze, true);

  await open("?analysisId=old");
  await choose.selectOption("0");
  assert.equal(await draft.count(), 0);
  assert.equal(await request.isVisible(), true);
  const readsBefore = reads.length;
  await request.click();
  await panel.getByText("已排队，等候提取原片画面…").waitFor();
  await choose.selectOption("1");
  await page.waitForTimeout(2200);
  assert.equal(reads.length, readsBefore);
  assert.equal(await panel.locator("figure").count(), 0);

  for (mode of ["readonly", "shared", "no-archive"]) {
    await page.goto(server.resolvedUrls.local[0]);
    await page.getByText("核对原始转写", { exact: true }).waitFor();
    assert.equal(await page.locator(".subtitle-inspection").count(), 0);
  }
  assert.deepEqual(errors, []);
  console.log("Passed on-demand OCR, interval selection, polling retry, stale selection, original preservation, scoped save, version conflict, reanalysis, and access checks.");
} finally {
  await browser?.close(); await server?.close(); await rm(fixture, { recursive: true, force: true });
}
