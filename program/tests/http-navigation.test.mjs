import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { httpNavigation } from "../build/http-navigation-plugin.ts";
import {
  clearNavigationScope, prepareNavigationScope, fetchClientOrganizations, fetchClientProjects,
} from "../lib/client-scope.ts";

test("Vinext accepts HTTP route keys without redirects and HTTPS still uses SHA-256", async () => {
  const plugin = httpNavigation();
  assert.equal(plugin.applyToEnvironment({ name: "rsc" }), false);
  assert.equal(plugin.applyToEnvironment({ name: "client" }), true);
  const url = new URL("../server/app-rsc-cache-busting.js", import.meta.resolve("vinext/shims/navigation"));
  const server = await import(url.href);
  const source = readFileSync(url, "utf8");
  const transformed = plugin.transform(source, url.pathname).code.replace(/from "(.+?)"/g,
    (_, specifier) => 'from "' + new URL(specifier, url).href + '"');
  const load = code => import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const http = await load("const globalThis = { crypto: {} };\n" + transformed);
  const https = await load(transformed);
  const headers = new Headers({ RSC: "1", "Next-Url": "/analysis", "Next-Router-State-Tree": "[]" });
  const hash = await http.computeRscCacheBustingSearchParam(headers);
  const secure = await https.computeRscCacheBustingSearchParam(headers);
  assert.notEqual(hash, secure);
  assert.equal(secure, await server.computeRscCacheBustingSearchParam(headers));
  const request = new Request("http://workbench.test/studio?_rsc=" + hash, { headers });
  assert.equal(await server.resolveInvalidRscCacheBustingRequest({ request, isRscRequest: true }), null);
});

test("only matching navigation readers share fresh membership and project responses", async t => {
  const previous = globalThis.window;
  const url = new URL("http://workbench.test/studio?organizationId=a&projectId=1");
  let expire;
  globalThis.window = { location: url, setTimeout(fn) { expire = fn; } };
  t.after(() => { clearNavigationScope(); globalThis.window = previous; });
  const calls = [];
  let user = "u";
  t.mock.method(globalThis, "fetch", async path => {
    calls.push(path);
    return Response.json({ currentUser: { id: user }, seq: calls.length });
  });
  const prepare = () => prepareNavigationScope(url.href, "a", "u");
  prepare();
  assert.equal(calls.length, 2);
  for (const reader of ["workspace", "shell"]) {
    assert.equal((await (await fetchClientOrganizations(reader)).json()).seq, 1);
    assert.equal((await (await fetchClientProjects("a", reader)).json()).seq, 2);
  }
  assert.equal(calls.length, 2);
  await fetchClientOrganizations("shell");
  assert.equal(calls.length, 3);
  prepare();
  await fetchClientOrganizations("shell");
  await fetchClientProjects("b", "shell");
  assert.equal(calls.at(-1), "/api/projects?organizationId=b");
  prepare();
  url.searchParams.set("projectId", "2");
  assert.equal((await (await fetchClientOrganizations("workspace")).json()).seq, 9);
  user = "new";
  prepare();
  assert.equal((await (await fetchClientOrganizations("shell")).json()).seq, 12);
  assert.equal((await (await fetchClientProjects("a", "shell")).json()).seq, 13);
  user = "u";
  prepare();
  expire();
  assert.equal((await (await fetchClientOrganizations("shell")).json()).seq, 16);
});
