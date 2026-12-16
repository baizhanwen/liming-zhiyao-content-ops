import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { zipSync, strToU8, unzipSync } from "fflate";

// Real browser/component, synthetic intercepted API only. No business state.
const root = fileURLToPath(new URL("..", import.meta.url));
const fixtureRoot = path.join(root, ".local/library-browser", Date.now().toString());
await mkdir(fixtureRoot, { recursive: true });
await writeFile(path.join(fixtureRoot, "index.html"), '<html lang="zh-CN"><meta charset="utf-8"><div id="root"></div><script type="module" src="/entry.tsx"></script></html>');
await writeFile(path.join(fixtureRoot, "entry.tsx"), 'import React from "react";import {createRoot} from "react-dom/client";import {VideoLibraryWorkspace} from "../../../components/VideoLibraryWorkspace";import {AnalysisWorkspace} from "../../../components/AnalysisWorkspace";import {AnalysisDetail} from "../../../components/AnalysisDetail";import "../../../app/globals.css";createRoot(document.getElementById("root")!).render(new URLSearchParams(location.search).get("view")==="queue"?<AnalysisWorkspace/>:new URLSearchParams(location.search).get("view")==="detail"?<AnalysisDetail videoId="video" organizationId="org" projectId="project"/>:<VideoLibraryWorkspace mode="assets"/>);');
await writeFile(path.join(fixtureRoot, "link.tsx"), 'import React from "react";export default function Link(props){return <a {...props}/>;}');
const { chromium } = await import(pathToFileURL(process.env.LAN_TEST_PLAYWRIGHT_MODULE || path.join(root, ".local/ecommerce-browser/node_modules/playwright/index.mjs")).href);
const server = await createServer({ configFile: false, root: fixtureRoot, plugins: [react()], resolve: { alias: { "next/navigation": path.join(root, "tests/helpers/browser-navigation.mjs"), "vinext/shims/navigation": path.join(root, "tests/helpers/browser-navigation.mjs"), "next/link": path.join(fixtureRoot, "link.tsx") } }, server: { host: "127.0.0.1", port: 0, fs: { allow: [root] } } });
let browser;
const checks = [], requests = [], transferAttempts = [];
const check = async (name, action) => { await action(); checks.push(name); console.log(`PASS ${name}`); };
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, executablePath: process.env.LAN_TEST_BROWSER || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" });
  const page = await browser.newPage(); page.setDefaultTimeout(8000); const errors = []; page.on("pageerror", error => errors.push(error.message));
  let canManage = true, transfers = 0, partialReport = false, writableDetail = true, historicalCompleted = false;
  let successfulTransfer = false, assetDownloads = 0, receivedMedia = null, exportManifest = null;
  let entry = { id: "entry", video_id: "video", category: "other", tags: ["existing"], notes: null, updated_at: "2026-10-12T01:00:00.000Z", title: "合成素材", platform: "douyin", source_type: "url", status: "ready", source_project_name: "合成项目", reference_count: 0 };
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url()), method = route.request().method(); let body, status = 200;
    if (url.pathname === "/api/organizations") body = { organizations: [{ id: "org", name: "合成公司" }] };
    else if (url.pathname === "/api/projects") body = { projects: [{ id: "project", name: "合成项目" }] };
    else if (url.pathname === "/api/videos") {
      const qa={analysis_id:partialReport?"report":null,analysis_schema_version:partialReport?"analysis.v7":null,analysis_quality_status:"degraded",analysis_acceptance_passed:0,analysis_completion_status:"partial",is_imported_job:1};
      body={videos:[{id:"video",source_type:"url",title:"合成素材",status:partialReport?"ready":"pending",analysis_id:qa.analysis_id,error_message:"迁移包未包含分析报告",created_at:new Date().toISOString()}],jobs:partialReport?[{...qa,id:"job",video_id:"video",status:"partial",analysis_profile:"standard",progress:100,current_stage:"已迁入部分报告",error_code:"ANALYSIS_PARTIAL",error_message:"缺少视觉证据",checkpoint_stage:null,checkpoint_json:null,lease_expires_at:null,retry_count:0,resume_count:0,created_at:new Date().toISOString(),updated_at:new Date().toISOString()}]:[],canWrite:true,queue:{sampleCount:0,averageSeconds:null,waitingCount:0,runningCount:0,stoppingCount:0,ownCount:0,outstandingCount:0,userLimit:10,hostLimit:50},service:{credentialConfigured:true,modelConfigured:true,publicLinkCookieConfigured:true,analyzerOnline:true,canManageCookies:false}};
    }
    else if (url.pathname === "/api/videos/video") {
      const analysis=partialReport?{id:"report",schema_version:"analysis.v7",report:{analysis_meta:{quality_audit:{status:"degraded",acceptance_passed:false,completion_status:"partial",issues:["缺少视觉证据"]}}},confidence:null,created_at:"2024-01-01T00:00:00.000Z"}:null;
      body={video:{id:"video",source_type:"url",source_url:"https://example.invalid/fixture",media_url:null,title:"合成素材",status:partialReport?"ready":"pending",is_shared_reference:!writableDetail},job:partialReport?{id:"job",idempotency_key:"material-import:fixture",status:historicalCompleted?"completed":"partial",analysis_profile:"standard",progress:100,current_stage:"已迁入部分报告",error_code:"ANALYSIS_PARTIAL",error_message:"缺少视觉证据"}:null,transcript:null,analysis,analyses:analysis?[analysis]:[],metrics:[],assets:[],events:[],canWrite:writableDetail};
    }
    else if (url.pathname === "/api/video-library" && method === "GET") {
      body = { entries: [entry], canManage, canImportToProject: canManage, filterOptions: { tags: entry.tags, topicCategories: [], contentForms: [], durationBuckets: [] } };
    } else if (url.pathname === "/api/video-library/references" && method === "POST") { requests.push(route.request().postDataJSON()); status = 404; body = { error: { code: "LIBRARY_ENTRY_NOT_FOUND", message: "所选素材已删除，本批未导入。请刷新后重新选择。" } }; }
    else if (url.pathname === "/api/video-library/transfer" && method === "GET") body = exportManifest;
    else if (url.pathname === "/api/video-library/entry/assets/asset") { assetDownloads += 1;await route.fulfill({status:200,body:Buffer.from([0,255,42]),contentType:"application/octet-stream"});return; }
    else if (url.pathname === "/api/video-library/transfer" && method === "POST") {
      transferAttempts.push({bytes:route.request().postDataBuffer()?.length ?? 0});
      if (successfulTransfer) {
        transfers += 1;const form=await new Request("http://fixture",{method:"POST",headers:{"content-type":route.request().headers()["content-type"]},body:route.request().postDataBuffer()}).formData();
        receivedMedia=await Promise.all(form.getAll("media").map(async file=>({name:file.name,bytes:Array.from(new Uint8Array(await file.arrayBuffer()))})));
        await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({imported:1,skipped:0})});return;
      }
      transfers += 1;
      status = transfers === 1 ? 500 : 503;
      body = { error: { code: transfers === 1 ? "INTERNAL_ERROR" : "MATERIAL_IMPORT_STATUS_UNKNOWN", message: transfers === 1 ? "合成第二条保存失败" : "素材保存结果暂时无法核对，文件已保留。请恢复数据服务并刷新核对后再决定重试。" }, progress: { imported: transfers === 1 ? 1 : 0, skipped: 0, failedEntry: transfers === 1 ? 2 : 1, remaining: transfers === 1 ? 1 : 2 } };
    }
    else throw new Error(`Unexpected fixture API: ${method} ${url.pathname}`);
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
  await page.goto(server.resolvedUrls.local[0]); await page.getByRole("heading", { name: "合成素材" }).waitFor();
  await check("library-filters-by-existing-tag-without-editing-metadata", async () => {
    assert.equal(await page.getByRole("textbox", { name: "素材标签" }).count(), 0);
    await page.locator(".library-filter-disclosure summary").click();
    const filtered = page.waitForResponse(response => new URL(response.url()).searchParams.get("tag") === "existing");
    await page.getByRole("combobox", { name: "标签", exact: true }).selectOption("existing");
    const query = new URL((await filtered).url()).searchParams;
    assert.equal(query.get("organizationId"), "org");
    assert.equal(query.get("projectId"), "project");
    await page.getByRole("button", { name: "刷新", exact: true }).waitFor();
  });
  await check("refresh-clears-stale-selection-and-reflects-synced-state", async () => {
    await page.getByRole("checkbox").check();
    entry = { ...entry, imported_to_project: true };
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    const synced = page.getByRole("button", { name: "已同步到对标内容库" });
    await synced.waitFor();
    assert.equal(await synced.isDisabled(), true);
    assert.equal(await page.getByRole("checkbox").count(), 0);
    assert.equal(await page.locator(".library-import-button").isDisabled(), true);
    entry = { ...entry, imported_to_project: false };
    await page.getByRole("button", { name: "刷新", exact: true }).click();
  });
  await check("failed-import-retains-selection-and-no-success-notice", async () => {
    await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "同步到对标内容库（1）", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "本批未导入" }).waitFor(); assert.equal(await page.getByRole("checkbox").isChecked(), true);
    assert.deepEqual(requests, [{ organizationId: "org", projectId: "project", entryIds: ["entry"] }]);
    assert.equal(await page.getByRole("status").count(), 0);
  });
  await check("read-only-library-hides-transfer-and-disables-sync", async () => {
    canManage = false; await page.getByRole("button", { name: "刷新", exact: true }).click();
    await page.getByText("当前角色不能向所选企业空间同步素材。", { exact: true }).waitFor();
    assert.equal(await page.locator(".library-more-actions").count(), 0);
    assert.equal(await page.getByRole("checkbox").isDisabled(), true);
    assert.equal(requests.length, 1); assert.deepEqual(errors, []);
  });
  const importZip = zipSync({ "manifest.json": strToU8(JSON.stringify({ format: "liming-video-library-package", version: 1, entries: [{ assets: [] }, { assets: [] }] })) });
  await check("partial-material-import-displays-saved-count-and-no-automatic-retry", async () => {
    canManage = true; await page.getByRole("button", { name: "刷新", exact: true }).click(); await page.locator(".library-more-actions summary").click();
    await page.locator('input[type="file"]').setInputFiles({ name: "synthetic-material.zip", mimeType: "application/zip", buffer: Buffer.from(importZip) });
    await page.getByRole("alert").filter({ hasText: "合成第二条保存失败" }).waitFor();
    await page.getByRole("status").filter({ hasText: "本次已导入 1 条" }).waitFor(); assert.equal(transfers, 1);
    assert.match(await page.getByRole("status").innerText(), /从第 2 条起还有 1 条/);
  });
  await check("unknown-material-result-explains-preserved-files-and-reconciliation", async () => {
    await page.locator('input[type="file"]').setInputFiles({ name: "synthetic-material.zip", mimeType: "application/zip", buffer: Buffer.from(importZip) });
    await page.getByRole("alert").filter({ hasText: "文件已保留" }).waitFor();
    assert.match(await page.getByRole("status").innerText(), /本次已导入 0 条/); assert.equal(transfers, 2); assert.deepEqual(errors, []);
  });
  function forgedSize(bytes,name,size) {
    const copy=bytes.slice(),view=new DataView(copy.buffer);for(let i=0;i<copy.length-46;i++){
      const signature=view.getUint32(i,true);if(![0x02014b50,0x04034b50].includes(signature))continue;
      const length=view.getUint16(i+(signature===0x02014b50?28:26),true),offset=signature===0x02014b50?46:30;
      if(new TextDecoder().decode(copy.subarray(i+offset,i+offset+length))===name)view.setUint32(i+(signature===0x02014b50?24:22),size,true);
    }return copy;
  }
  const archiveManifest={format:"liming-video-library-package",version:1,entries:[{assets:[{blobName:"a"}]}]};
  const archive=zipSync({"manifest.json":strToU8(JSON.stringify(archiveManifest)),"media/a":new Uint8Array(2*1024*1024)});
  for(const [name,bytes,message] of [
    ["oversized-manifest-refused-before-decompression",forgedSize(importZip,"manifest.json",20000001),"清单超过"],
    ["oversized-declared-media-refused-without-output-allocation",forgedSize(archive,"media/a",750*1024*1024+1),"媒体超过 750 MiB"],
    ["forged-small-output-size-refused-before-upload",forgedSize(archive,"media/a",1),"实际展开量超过声明大小"],
    ["invalid-manifest-count-refused-without-upload",zipSync({"manifest.json":strToU8(JSON.stringify({format:"liming-video-library-package",version:1,entries:Array.from({length:101},()=>({assets:[]}))}))}),"1 到 100"],
    ["unlisted-media-refused-without-upload",zipSync({"manifest.json":strToU8(JSON.stringify({format:"liming-video-library-package",version:1,entries:[{assets:[]}]})),"media/unlisted":new Uint8Array(1)}),"清单以外"],
  ]) await check(name,async()=>{
    await page.locator('input[type="file"]').setInputFiles({name:"synthetic-budget.zip",mimeType:"application/zip",buffer:Buffer.from(bytes)});
    await page.getByRole("alert").filter({hasText:message}).waitFor({timeout:2000});assert.equal(transfers,2);assert.equal(await page.getByRole("status").count(),0);assert.deepEqual(errors,[]);
  });
  await check("bounded-valid-archive-uploads-exact-binary-once",async()=>{
    successfulTransfer=true;const valid=zipSync({"manifest.json":strToU8(JSON.stringify(archiveManifest)),"media/a":Uint8Array.from([0,255,42])});
    await page.locator('input[type="file"]').setInputFiles({name:"synthetic-valid.zip",mimeType:"application/zip",buffer:Buffer.from(valid)});
    await page.getByRole("status").filter({hasText:"已导入 1 条素材"}).waitFor();assert.equal(transfers,3);assert.deepEqual(receivedMedia,[{name:"a",bytes:[0,255,42]}]);successfulTransfer=false;
  });
  await check("oversized-export-selection-stops-before-media-download",async()=>{
    exportManifest={...archiveManifest,entries:[{assets:[{blobName:"a",sizeBytes:750*1024*1024+1,downloadUrl:"/api/video-library/entry/assets/asset",filename:"synthetic.bin"}]}]};
    await page.getByRole("button",{name:"导出全部",exact:true}).click();await page.getByRole("alert").filter({hasText:"750 MiB"}).waitFor();assert.equal(assetDownloads,0);
  });
  await check("bounded-export-downloads-a-portable-archive",async()=>{
    exportManifest={...archiveManifest,entries:[{assets:[{blobName:"a",sizeBytes:3,downloadUrl:"/api/video-library/entry/assets/asset",filename:"synthetic.bin"}]}]};
    const downloaded=page.waitForEvent("download");await page.getByRole("button",{name:"导出全部",exact:true}).click();const download=await downloaded;assert.match(download.suggestedFilename(),/素材中心.*\.zip$/);assert.equal(assetDownloads,1);const exported=unzipSync(await readFile(await download.path()));assert.deepEqual(Array.from(exported["media/a"]),[0,255,42]);assert.equal(JSON.parse(new TextDecoder().decode(exported["manifest.json"])).format,"liming-video-library-package");await page.getByRole("status").filter({hasText:"已导出 1 条素材"}).waitFor();assert.deepEqual(errors,[]);
  });
  await check("material-without-report-shows-unanalysed-and-owned-source-link", async () => {
    entry={...entry,analysis_id:null,job_status:null,current_stage:null,source_project_id:"project"};
    await page.goto(server.resolvedUrls.local[0]); await page.locator(".library-cover em").filter({hasText:"尚未分析"}).waitFor();
    const action=page.getByRole("link",{name:"查看分析",exact:true}); assert.match(await action.getAttribute("href"), /projectId=project(&|$)/); assert.doesNotMatch(await action.getAttribute("href"), /libraryEntryId/);
  });
  await check("old-import-quality-failure-is-not-displayed-as-full-success", async () => {
    entry={...entry,analysis_id:"report",analysis_schema_version:"analysis.v7",analysis_quality_status:"degraded",analysis_acceptance_passed:0,analysis_completion_status:"partial",is_imported_job:1,job_status:"completed"};
    await page.getByRole("button",{name:"刷新",exact:true}).click();await page.locator(".library-cover em").filter({hasText:"报告部分完成"}).waitFor();assert.equal(await page.locator(".library-cover em.success").count(),0);
  });
  await check("queue-without-report-offers-inspection-not-a-fake-completed-task", async () => {
    partialReport=false;await page.goto(server.resolvedUrls.local[0]+"?view=queue");await page.getByRole("link",{name:"查看素材并分析",exact:true}).waitFor();assert.equal(await page.getByRole("button",{name:"重试",exact:true}).count(),0);
    assert.equal(await page.locator(".analysis-row .status").innerText(),"尚未分析");
  });
  await check("imported-partial-queue-opens-new-analysis-instead-of-resuming-import", async () => {
    partialReport=true;await page.goto(server.resolvedUrls.local[0]+"?view=queue");await page.getByRole("link",{name:"重新分析",exact:true}).waitFor();assert.equal(await page.getByRole("button",{name:"重试",exact:true}).count(),0);assert.equal(await page.locator(".analysis-row .status").innerText(),"报告部分完成");
  });
  await check("historical-completed-import-detail-still-shows-v7-partial-quality", async () => {
    partialReport=true;historicalCompleted=true;await page.goto(server.resolvedUrls.local[0]+"?view=detail");await page.getByRole("status").filter({hasText:"历史报告未完整通过质量检查"}).waitFor();
    assert.equal(await page.locator(".report-status.partial").innerText(), "报告部分完成");
    assert.equal(await page.locator(".report-status.complete").count(), 0); historicalCompleted=false;
  });
  await check("owned-unanalysed-detail-explains-explicit-quota-checked-analysis", async () => {
    partialReport=false;await page.goto(server.resolvedUrls.local[0]+"?view=detail");await page.locator(".report-empty").waitFor();
    assert.equal(await page.locator(".report-status").innerText(), "尚未分析");
    assert.match(await page.locator(".report-empty").innerText(), /新任务会核对分析额度/);
    await page.locator(".report-rerun summary").click();
    await page.getByRole("button",{name:"创建新分析",exact:true}).waitFor();
  });
  await check("shared-unanalysed-detail-remains-read-only", async () => {
    writableDetail=false;await page.reload();await page.locator(".report-empty").filter({hasText:"当前是只读视图"}).waitFor();
    assert.equal(await page.locator(".report-rerun").count(), 0);
    assert.equal(await page.getByRole("button",{name:"创建新分析",exact:true}).count(),0);assert.deepEqual(errors,[]);
  });
} catch (error) { process.exitCode = 1; console.error(error.stack); }
finally {
  if (browser) await browser.close(); await server.close();
  await writeFile(path.join(fixtureRoot, "report.json"), JSON.stringify({ passed: !process.exitCode, checks, transferAttempts, syncRequests: requests, synthetic: true, boundary: "Actual Edge and component; intercepted APIs, no real database, accounts or model calls" }, null, 2));
  console.log(`Evidence: ${fixtureRoot}`);
}
