import { startTransition } from "react";
import { navigateClientSide } from "vinext/shims/navigation";

export const WORKBENCH_NAVIGATION_TIMEOUT_MS = 2_500;
// A cold module on public HTTP can take several waves of requests. Avoid
// throwing that progress away by reloading the entire document too early.
const MODULE_NAVIGATION_TIMEOUT_MS = 6_000;
const DOCUMENT_NAVIGATION_TIMEOUT_MS = 10_000;

type NavigationOptions = {
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  moduleNavigation?: boolean;
  onNavigationStart?: () => void;
  onNavigationEnd?: () => void;
};

type NavigationAttempt = { finish: () => void; documentNavigation: boolean };
let pendingNavigation: NavigationAttempt | null = null;

export function workbenchLinkDestination(href: string, current: URL) {
  try {
    const destination = new URL(href, current);
    return destination.origin === current.origin && /^https?:$/u.test(destination.protocol) && !destination.username && !destination.password
      ? destination : null;
  } catch {
    return null;
  }
}

export function navigateWorkbench(href: string, options: NavigationOptions = {}) {
  const current = new URL(window.location.href);
  const destination = workbenchLinkDestination(href, current);
  if (!destination) return;
  const targetHref = destination.href;
  const previousNavigation = pendingNavigation;
  const sameDestination = targetHref === current.href;
  if (sameDestination && !previousNavigation) {
    options.onNavigationStart?.();
    options.onNavigationEnd?.();
    return;
  }

  previousNavigation?.finish();
  const mode = options.replace ? "replace" : "push";
  options.onNavigationStart?.();
  // Only callers whose view reads client URL state can opt into a query-only
  // update. A new router request must supersede any previous flight still in progress.
  if (options.shallow && !previousNavigation && current.pathname === destination.pathname
    && current.search !== destination.search && current.hash === destination.hash) {
    window.history[options.replace ? "replaceState" : "pushState"](window.history.state, "", targetHref);
    if (options.scroll === true) window.scrollTo(0, 0);
    options.onNavigationEnd?.();
    return;
  }

  let attemptTimer: number | undefined;
  const attempt: NavigationAttempt = { finish, documentNavigation: false };
  pendingNavigation = attempt;
  function finish() {
    if (pendingNavigation !== attempt) return;
    pendingNavigation = null;
    window.clearTimeout(attemptTimer);
    window.removeEventListener("popstate", finish);
    window.removeEventListener("pagehide", finish);
    options.onNavigationEnd?.();
  }
  function openDocument() {
    if (pendingNavigation !== attempt || attempt.documentNavigation) return;
    if (window.location.href !== current.href) {
      finish();
      return;
    }
    attempt.documentNavigation = true;
    window.clearTimeout(attemptTimer);
    // A beforeunload handler can cancel the document request without pagehide.
    attemptTimer = window.setTimeout(finish, DOCUMENT_NAVIGATION_TIMEOUT_MS);
    if (sameDestination) window.location.reload();
    else if (options.replace) window.location.replace(targetHref);
    else window.location.assign(targetHref);
  }
  window.addEventListener("popstate", finish);
  window.addEventListener("pagehide", finish);
  // The client build also supports Vinext's HTTP-compatible RSC cache key.
  if (sameDestination || previousNavigation?.documentNavigation) {
    openDocument();
    return;
  }

  attemptTimer = window.setTimeout(openDocument, options.moduleNavigation ? MODULE_NAVIGATION_TIMEOUT_MS : WORKBENCH_NAVIGATION_TIMEOUT_MS);
  startTransition(() => {
    const path = destination.pathname + destination.search + destination.hash;
    void navigateClientSide(path, mode, options.scroll !== false, true).then(() => {
      if (window.location.href !== current.href) finish();
    }, openDocument);
  });
}
