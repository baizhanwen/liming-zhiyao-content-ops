import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";

export async function runBrowserChecks({ origin, users, password, runDir, nextUrl, requests }) {
  let injectUploadDisconnect = false;
  const { chromium } = await import(pathToFileURL(process.env.LAN_TEST_PLAYWRIGHT_MODULE).href);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.LAN_TEST_BROWSER || undefined });
  const contexts = [], errors = [], failedRequests = [];
  try {
    const pages = await Promise.all(users.slice(0, 10).map(async (user, index) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } }); contexts.push(context);
      const page = await context.newPage();
      page.on("pageerror", error => errors.push({ index, message: error.message }));
      page.on("requestfailed", request => failedRequests.push({ index, url: new URL(request.url()).pathname, message: request.failure()?.errorText, injectedUploadDisconnect: injectUploadDisconnect && index === 0 && new URL(request.url()).pathname === '/api/videos/upload' }));
      page.on("response", response => { if (response.url().startsWith(origin) && new URL(response.url()).pathname.startsWith("/api/")) requests.push({ scenario: "10 个独立浏览器会话", method: response.request().method(), route: new URL(response.url()).pathname, status: response.status(), ms: Math.max(0, Math.round(response.request().timing().responseStart)) }); });
      await page.goto(new URL("/login?returnTo=/analysis", origin).href);
      await page.locator('input[name="email"]').fill(user.email);
      await page.locator('input[name="password"]').fill(password);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      await page.waitForURL("**/analysis", { timeout: 20000 });
      const textarea = page.locator('textarea[name="url"]'); await textarea.waitFor();
      const title = `浏览器并发测试-${index}`;
      await textarea.fill(nextUrl());
      const settings = page.locator("details.analysis-intake-settings");
      if (!await settings.evaluate(element => element.open)) await settings.locator(":scope > summary").click();
      assert.equal(await settings.getByRole("checkbox", { name: "用 AI 整理口播稿" }).isChecked(), true);
      await page.getByLabel("内部备注", { exact: false }).fill(title);
      return { page, user, index, title };
    }));
    // Real browser connection reuse: rejection followed by another POST.
    const uploadInput = pages[0].page.locator('input[name="file"]');
    await uploadInput.setInputFiles(Array.from({ length: 11 }, (_, index) => ({ name: `limit-${index}.mp4`, mimeType: "video/mp4", buffer: Buffer.from(`synthetic-${index}`) })));
    await pages[0].page.getByText(/^每批最多选择 10 个文件，请分批提交/).waitFor();
    assert.equal(await uploadInput.evaluate(input => input.files.length), 0, "Oversized batch is cleared before any upload");
    // The actual upload UI must stop its batch and preserve file selection when
    // the result is unknown or an authorization/capacity/storage guard rejects it.
    const uploadPage = pages[0].page, uploadChecks = [];
    for (const failure of [
      { code: 'MEDIA_UPLOAD_STATUS_UNKNOWN', status: 503, uncertain: 1 },
      { code: 'PROJECT_WRITE_ACCESS_CHANGED', status: 403, uncertain: 0 },
      { code: 'ANALYSIS_HOST_QUEUE_FULL', status: 429, uncertain: 0 },
      { code: 'MEDIA_UPLOAD_CLEANUP_PENDING', status: 503, uncertain: 0 },
      { code: 'SYNTHETIC_NETWORK_DISCONNECT', uncertain: 1 },
    ]) {
      let attempts = 0;
      injectUploadDisconnect = !failure.status;
      await uploadPage.route('**/api/videos/upload', route => {
        attempts++;
        return failure.status ? route.fulfill({ status: failure.status, contentType: 'application/json', body: JSON.stringify({ error: { code: failure.code, message: `Synthetic upload guard: ${failure.code}` } }) }) : route.abort('connectionreset');
      });
      await uploadInput.setInputFiles(['first', 'remaining'].map(name => ({ name: `${name}.mp4`, mimeType: 'video/mp4', buffer: Buffer.from('synthetic media; not decoded') })));
      const button = uploadPage.locator('form:has(input[name="file"]) button');
      await button.click();
      const expected = `批量上传结束：已提交 0 个，未提交 ${failure.uncertain ? 0 : 1} 个，待核对 ${failure.uncertain} 个，未尝试 1 个。`;
      await uploadPage.getByText(expected, { exact: true }).waitFor();
      assert.equal(attempts, 1, failure.code);
      assert.equal(await uploadInput.evaluate(input => input.files.length), 2, 'Incomplete selection stays available');
      assert.equal(await button.isEnabled(), true);
      uploadChecks.push(failure.code);
      injectUploadDisconnect = false;
      await uploadPage.unroute('**/api/videos/upload');
    }
    assert.equal(failedRequests.filter(r => r.injectedUploadDisconnect).length, 1);
    await uploadInput.setInputFiles([]);
    await uploadPage.screenshot({ path: path.join(runDir, 'browser-upload-recovery.png') });
    await Promise.all(pages.map(async ({ page }) => {
      const rejected = await page.evaluate(async () => (await fetch("/api/internal/analysis-jobs/claim", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workerId: "unauthorized-browser" }) })).status);
      assert.equal(rejected, 401);
    }));
    await Promise.all(pages.map(async ({ page, title }) => {
      const response = page.waitForResponse(r => r.url().endsWith("/api/videos/from-url") && r.request().method() === "POST");
      await page.locator('form:has(textarea[name="url"]) button').click();
      assert.equal((await response).status(), 202);
      const row = page.locator(".analysis-row").filter({ hasText: title });
      await row.waitFor();
      assert.doesNotMatch(await row.innerText(), /匿名采集\s*·\s*标准模式|纯视觉模式\s*·\s*省时\s*·\s*受控并行/);
    }));
    await pages[0].page.screenshot({ path: path.join(runDir, "browser-analysis.png"), fullPage: true });
    await Promise.all(pages.map(async ({ page, title }) => {
      await page.reload();
      const row = page.locator(".analysis-row").filter({ hasText: title }); await row.waitFor();
      await row.getByRole("button", { name: "取消", exact: true }).click();
      await row.getByRole("button", { name: "重试", exact: true }).waitFor();
    }));

    // Exercise the shared initialization hook with two accessible projects.
    // These reads use only synthetic data; no model or real business state is involved.
    const workspaceChecks = [
      ["/knowledge", "/api/knowledge"], ["/topics", "/api/inspiration-cards"],
      ["/content", "/api/content-items"], ["/workflow", "/api/workflow"],
      ["/memory", "/api/project-memory"], ["/inspiration", "/api/inspiration-cards"],
      ["/insights", "/api/analytics/accounts"],
    ];
    const workspacePage = pages[0].page;
    // The project selector now lives on the shared Projects page. Switch
    // there, then verify all seven entry points against the selected scope.
    let previous;
    for (const projectId of ["project-a", "project-b", "project-a"]) {
      if (previous) {
        await workspacePage.goto(new URL(`/projects?organizationId=org-team&projectId=${previous}`, origin).href);
        const project = workspacePage.locator(".project-card").filter({
          has: workspacePage.getByRole("heading", { name: projectId, exact: true }),
        });
        await project.locator(".project-enter-button").click();
        await workspacePage.waitForURL(url => url.pathname === "/" && url.searchParams.get("projectId") === projectId);
      }
      for (const [route, endpoint] of workspaceChecks) {
        console.log("Checking workspace", projectId, route, endpoint);
        const loaded = workspacePage.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === endpoint && response.request().method() === "GET" &&
            url.searchParams.get("organizationId") === "org-team" && url.searchParams.get("projectId") === projectId;
        });
        await workspacePage.goto(new URL(`${route}?organizationId=org-team&projectId=${projectId}`, origin).href);
        assert.equal((await loaded).status(), 200, `${route} loads ${projectId}`);
        if (route === "/topics") assert.equal(new URL(workspacePage.url()).searchParams.get("view"), "inspiration");
      }
      previous = projectId;
    }
    assert.deepEqual(errors, [], "浏览器未处理异常");
    assert.deepEqual(failedRequests.filter(r => !r.message?.includes("ERR_ABORTED") && !r.injectedUploadDisconnect), [], "浏览器网络请求失败");

    // A recoverable login network error must restore the form, not leave it busy.
    const context = await browser.newContext(); contexts.push(context);
    const page = await context.newPage();
    const loginErrors = []; page.on("pageerror", error => loginErrors.push(error.message));
    await page.goto(new URL("/login", origin).href);
    await page.locator('input[name="email"]').fill(users[0].email);
    await page.locator('input[name="password"]').fill(password);
    await page.route("**/api/auth/session", route => route.request().method() === "POST" ? route.abort("connectionreset") : route.continue());
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.getByRole("alert").waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole("button", { name: "登录", exact: true }).isEnabled(), true);
    assert.deepEqual(loginErrors, [], "登录断网后应显示错误并允许重试");
    await page.screenshot({ path: path.join(runDir, "browser-login-recovery.png") });
    await page.unroute("**/api/auth/session");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL(origin, { timeout: 20000 });
    return { contexts: 11, uploadRecoveryChecks: uploadChecks, workspaceInitializationChecks: workspaceChecks.length, projectSwitchChecks: workspaceChecks.length * 2, unhandledErrors: errors.length + loginErrors.length, artifacts: ["browser-analysis.png", "browser-login-recovery.png", "browser-upload-recovery.png"] };
  } catch (error) {
    writeFileSync(path.join(runDir, "browser-errors.json"), JSON.stringify({ errors, failedRequests, failure: error.message }, null, 2));
    const page = contexts.at(-1)?.pages()[0];
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(runDir, "browser-failure.png") }).catch(() => {});
      writeFileSync(path.join(runDir, "browser-failure.html"), await page.content().catch(() => ""));
    }
    throw error;
  } finally {
    await Promise.all(contexts.map(context => context.close()));
    await browser.close();
  }
}
