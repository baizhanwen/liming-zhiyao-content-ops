import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";

const initialUrl = "https://workbench.test/analysis?organizationId=org&projectId=space";

function compile(path) {
  const url = new URL(`../${path}`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(url, "utf8"), {
    fileName: url.pathname,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  return new Function("require", "exports", "window", `${outputText}\nreturn exports;`);
}

const loadNavigation = compile("lib/workbench-navigation.ts");
const loadLink = compile("components/WorkbenchLink.tsx");

function fixture({ url = initialUrl, secure = true } = {}) {
  const documentRequests = [], routerRequests = [], historyRequests = [], scrolls = [];
  const timers = new Map(), listeners = new Map();
  let timerId = 0;
  function recordHistory(mode, state, title, destination) {
    historyRequests.push({ mode, state, title, destination });
    url = new URL(destination, url).href;
  }
  const browser = {
    location: {
      get href() { return url; },
      assign(destination) { documentRequests.push({ mode: "push", destination }); },
      replace(destination) { documentRequests.push({ mode: "replace", destination }); },
      reload() { documentRequests.push({ mode: "reload", destination: url }); },
    },
    crypto: secure ? { subtle: {} } : {},
    history: {
      state: { __vinext: { historyIndex: 4 }, draft: "preserve" },
      pushState: recordHistory.bind(null, "push"),
      replaceState: recordHistory.bind(null, "replace"),
    },
    scrollTo(...args) { scrolls.push(args); },
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    addEventListener(name, callback) { listeners.set(name, callback); },
    removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
  };
  function navigateClientSide(path, mode, scroll, transition) {
    const { promise, resolve, reject } = Promise.withResolvers();
    routerRequests.push({ path, mode, scroll, transition, resolve, reject });
    return promise;
  }
  const navigation = loadNavigation(name => {
    if (name === "react") return { startTransition(callback) { callback(); } };
    assert.equal(name, "vinext/shims/navigation");
    return { navigateClientSide };
  }, {}, browser);
  const { WorkbenchLink } = loadLink(name => {
    if (name === "react/jsx-runtime") return jsx;
    assert.equal(name, "../lib/workbench-navigation");
    return navigation;
  }, {}, browser);
  return {
    ...navigation, WorkbenchLink, browser, routerRequests, documentRequests, historyRequests, scrolls, timers,
    commit(destination) { url = new URL(destination, url).href; },
    fire(name) { listeners.get(name)?.(); },
    expireTimers() {
      for (const [id, { callback }] of [...timers]) {
        if (timers.delete(id)) callback();
      }
    },
  };
}

test("a healthy page change uses the router and a repeat click stays on the current page", async () => {
  const f = fixture(), events = [];
  const options = {
    replace: true, scroll: false,
    onNavigationStart: () => events.push("start"),
    onNavigationEnd: () => events.push("end"),
  };
  const destination = "/analysis/video?organizationId=org&projectId=space";
  f.navigateWorkbench(destination, options);
  assert.equal(f.routerRequests.length, 1);
  const { resolve, reject, ...request } = f.routerRequests[0];
  assert.equal(typeof reject, "function");
  assert.deepEqual(request, { path: destination, mode: "replace", scroll: false, transition: true });
  assert.deepEqual(events, ["start"]);
  f.commit(destination);
  resolve();
  await Promise.resolve();
  assert.deepEqual(events, ["start", "end"]);
  assert.equal(f.timers.size, 0);
  f.navigateWorkbench(destination, options);
  assert.equal(f.routerRequests.length, 1);
  assert.deepEqual(f.documentRequests, []);
});

test("a stalled navigation switches to the document after a bounded wait only once", async () => {
  const f = fixture(), events = [];
  f.navigateWorkbench("/analysis/video?projectId=space#report", { onNavigationEnd: () => events.push("end") });
  assert.deepEqual([...f.timers.values()].map(timer => timer.delay), [f.WORKBENCH_NAVIGATION_TIMEOUT_MS]);
  const request = f.routerRequests[0];
  request.resolve();
  await Promise.resolve();
  f.expireTimers();
  assert.deepEqual(f.documentRequests, [{ mode: "push", destination: "https://workbench.test/analysis/video?projectId=space#report" }]);
  assert.deepEqual(events, []);
  f.fire("pagehide");
  assert.deepEqual(events, ["end"]);
  assert.equal(f.timers.size, 0);
});

test("only the most recent pending navigation can open a document", async () => {
  const f = fixture();
  f.navigateWorkbench("/analysis/first");
  f.navigateWorkbench("/analysis/second", { replace: true });
  f.routerRequests[0].reject(new Error("Superseded request"));
  await Promise.resolve();
  assert.deepEqual(f.documentRequests, []);
  f.routerRequests[1].reject(new Error("Request failed"));
  await Promise.resolve();
  f.expireTimers();
  assert.deepEqual(f.documentRequests, [{ mode: "replace", destination: "https://workbench.test/analysis/second" }]);
});

test("selecting the current page stops a pending navigation and adds no history entry", async () => {
  const f = fixture();
  f.navigateWorkbench("/studio");
  f.navigateWorkbench(initialUrl);
  f.routerRequests[0].reject(new Error("Superseded request"));
  await Promise.resolve();
  f.expireTimers();
  assert.deepEqual(f.documentRequests, [{ mode: "reload", destination: initialUrl }]);
});

test("native Back supersedes a pending timeout", () => {
  const f = fixture();
  f.navigateWorkbench("/studio");
  f.fire("popstate");
  f.expireTimers();
  assert.deepEqual(f.documentRequests, []);
});

test("plain HTTP uses the router and falls back only on a failed transition", async () => {
  const f = fixture({ url: "http://workbench.test/analysis", secure: false });
  f.navigateWorkbench("/studio?projectId=space");
  assert.deepEqual(f.documentRequests, []);
  assert.equal(f.routerRequests[0].path, "/studio?projectId=space");
  f.routerRequests[0].reject(new Error("Offline"));
  await Promise.resolve();
  assert.deepEqual(f.documentRequests, [{ mode: "push", destination: "http://workbench.test/studio?projectId=space" }]);
});

test("a canceled document request clears its pending state without issuing a retry", () => {
  const f = fixture({ url: "http://workbench.test/analysis", secure: false }), events = [];
  f.navigateWorkbench("/studio", { onNavigationEnd: () => events.push("end") });
  assert.deepEqual(events, []);
  f.expireTimers(); // Router timeout starts the document request.
  f.expireTimers();
  assert.deepEqual(events, ["end"]);
  f.fire("pagehide");
  assert.deepEqual(events, ["end"]);
  assert.equal(f.documentRequests.length, 1);
  assert.equal(f.timers.size, 0);
});

test("client-driven query links update history and preserve the scroll position", () => {
  const f = fixture(), events = [];
  const destination = `https://workbench.test/analysis?organizationId=org&projectId=space&panel=comments`;
  f.navigateWorkbench(destination, {
    shallow: true, replace: true, scroll: false,
    onNavigationStart: () => events.push("start"), onNavigationEnd: () => events.push("end"),
  });
  assert.deepEqual(f.historyRequests, [{ mode: "replace", state: f.browser.history.state, title: "", destination }]);
  assert.deepEqual(events, ["start", "end"]);
  assert.deepEqual(f.routerRequests, []);
  assert.deepEqual(f.scrolls, []);
  f.navigateWorkbench("/studio?panel=comments", { shallow: true });
  assert.equal(f.routerRequests[0].path, "/studio?panel=comments");
});

test("standard anchor gestures, destinations and event handlers keep their native behavior", () => {
  const f = fixture(), fHref = "/analysis/video";
  function click({ href = fHref, target = "", download = false, setup, onClick } = {}) {
    const link = f.WorkbenchLink({ href, target, download, onClick, className: "entry", "aria-label": "View report" });
    assert.equal(link.type, "a");
    assert.equal(link.props.href, href);
    assert.equal(link.props.className, "entry");
    assert.equal(link.props["aria-label"], "View report");
    const event = {
      currentTarget: { href: new URL(href, initialUrl).href, target, hasAttribute: name => name === "download" && download },
      button: 0,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...setup,
    };
    link.props.onClick(event);
    return event.defaultPrevented;
  }
  assert.equal(click({ setup: { button: 1 } }), false);
  for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) assert.equal(click({ setup: { [key]: true } }), false);
  assert.equal(click({ target: "_blank" }), false);
  assert.equal(click({ download: true }), false);
  assert.equal(click({ href: "https://other.test/video" }), false);
  assert.equal(click({ href: "#report" }), false);
  assert.equal(click({ onClick: event => event.preventDefault() }), true);
  assert.deepEqual(f.routerRequests, []);
  assert.equal(click({ target: "_self" }), true);
  assert.equal(f.routerRequests[0].path, fHref);
});

test("a slow sidebar module gets time to finish and cancels its fallback on commit", async () => {
  const f = fixture();
  f.navigateWorkbench("/space", { moduleNavigation: true });
  assert.equal([...f.timers.values()][0].delay, 6000);
  f.commit("/space");
  f.routerRequests[0].resolve();
  await Promise.resolve();
  f.expireTimers();
  assert.deepEqual(f.documentRequests, []);
});
