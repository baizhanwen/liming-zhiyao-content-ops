import { resetClientScope, isCurrentClientScope, ScopeChangedError, scopedFetch } from "./client-scope-request.ts";
import { readApiError } from "./client-format.ts";
export { scopedFetch, ScopeChangedError, runScopedAction } from "./client-scope-request.ts";

export const scopeChangeEvent = "liming:scope-change";

const organizationKey = "liming.currentOrganizationId";
const projectKey = "liming.currentProjectId";

function stored(key: string) {
  if (typeof window === "undefined") return "";
  try { return window.localStorage.getItem(key) ?? ""; } catch { return ""; }
}

export function preferredOrganizationId(items: Array<{ id: string }>, requested = "") {
  const remembered = stored(organizationKey);
  return items.some((item) => item.id === requested) ? requested : items.some((item) => item.id === remembered) ? remembered : items[0]?.id ?? "";
}

export function preferredProjectId(items: Array<{ id: string }>, requested = "") {
  const remembered = stored(projectKey);
  return items.some((item) => item.id === requested) ? requested : items.some((item) => item.id === remembered) ? remembered : items[0]?.id ?? "";
}

type Reader = "shell" | "workspace";
type NavigationScopeRequest = {
  href: string;
  organizationId: string;
  organizations: Promise<Response | null>;
  projects: Promise<Response | null>;
  stage: Record<Reader, "organizations" | "projects" | "done">;
};
let navigation: NavigationScopeRequest | undefined;

export function clearNavigationScope() { navigation = undefined; }

// Start fresh authenticated reads at click time, alongside the route. Each
// consumer can claim its own copy once, only on that exact destination.
export function prepareNavigationScope(href: string, organizationId: string, userId: string) {
  clearNavigationScope();
  const target = new URL(href, window.location.href);
  if (!organizationId || !userId || target.origin !== window.location.origin
    || target.searchParams.get("organizationId") !== organizationId) return;
  const organizations = fetch("/api/organizations").then(async response => {
    if (!response.ok) return response;
    const body = await response.clone().json() as { currentUser?: { id: string } };
    return body.currentUser?.id === userId ? response : null;
  }).catch(() => null);
  const projects = fetch(`/api/projects?organizationId=${encodeURIComponent(organizationId)}`).catch(() => null);
  const request: NavigationScopeRequest = {
    href: target.href, organizationId, organizations, projects,
    stage: { shell: "organizations", workspace: "organizations" },
  };
  navigation = request;
  window.setTimeout(() => { if (navigation === request) clearNavigationScope(); }, 6000);
}

export async function fetchClientOrganizations(reader: Reader, signal?: AbortSignal) {
  const request = navigation;
  if (request && request.href === window.location.href && request.stage[reader] === "organizations") {
    request.stage[reader] = "done";
    const response = await request.organizations;
    signal?.throwIfAborted();
    if (response && navigation === request && request.href === window.location.href) {
      if (response.ok) request.stage[reader] = "projects";
      return response.clone();
    }
  }
  return fetch("/api/organizations", { signal });
}

export async function fetchClientProjects(organizationId: string, reader: Reader, signal?: AbortSignal) {
  const url = `/api/projects?organizationId=${encodeURIComponent(organizationId)}`;
  const request = navigation;
  if (request && request.href === window.location.href && request.organizationId === organizationId
    && request.stage[reader] === "projects") {
    request.stage[reader] = "done";
    const response = await request.projects;
    signal?.throwIfAborted();
    if (response && navigation === request && request.href === window.location.href) return response.clone();
  }
  return reader === "workspace" && !signal ? scopedFetch(url) : fetch(url, { signal });
}

export async function loadClientOrganizations<T extends { id: string }>(requested = "") {
  const response = await fetchClientOrganizations("workspace");
  if (!response.ok) throw new Error(await readApiError(response));
  const body = await response.json() as { organizations: T[] };
  return { ...body, selected: preferredOrganizationId(body.organizations, requested) };
}

export async function loadClientProjects<T extends { id: string }>(organizationId: string, requested = "") {
  const scope = { organizationId, projectId: "" };
  const epoch = rememberCurrentScope(organizationId, "");
  const response = await fetchClientProjects(organizationId, "workspace");
  if (!isCurrentClientScope(scope, epoch)) throw new ScopeChangedError();
  if (!response.ok) throw new Error(await readApiError(response));
  const body = await response.json() as { projects: T[] };
  if (!isCurrentClientScope(scope, epoch)) throw new ScopeChangedError();
  return { ...body, selected: preferredProjectId(body.projects, requested) };
}

export function rememberCurrentScope(organizationId: string, projectId = "") {
  if (typeof window === "undefined") return;
  const previousOrganizationId = stored(organizationKey);
  const epoch = resetClientScope({ organizationId, projectId });
  try {
    if (organizationId) window.localStorage.setItem(organizationKey, organizationId);
    if (projectId) window.localStorage.setItem(projectKey, projectId);
  } catch { /* Keep current-page behavior when browser storage is unavailable. */ }
  if (previousOrganizationId && previousOrganizationId !== organizationId) {
    try { window.sessionStorage.removeItem(`liming.scope.cache.${previousOrganizationId}`); } catch { /* Storage is optional. */ }
  }
  window.dispatchEvent(new CustomEvent(scopeChangeEvent, { detail: { organizationId, projectId } }));
  return epoch;
}
