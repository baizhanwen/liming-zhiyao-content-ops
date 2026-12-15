export const VIDEO_PAGE_SIZE = 20;
export const VIDEO_LIST_REFRESH_MS = 60_000;

export type VideoListQuery = { page?: number; poll?: boolean };

export function videoListParams(organizationId: string, projectId: string,
  state: { page: number; activeIds: string[]; lastFullAt: number }, query?: VideoListQuery, now = Date.now()) {
  const params = new URLSearchParams({ organizationId, projectId, page: String(query?.page ?? state.page) });
  if (query?.poll && !query.page && state.lastFullAt && now - state.lastFullAt < VIDEO_LIST_REFRESH_MS) {
    for (const id of state.activeIds) params.append("activeId", id);
  }
  return params;
}

// A background tab has no timer. Reconcile the whole page once on return.
export function watchVisibleRefresh(visibility: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">,
  schedule: (tick: () => void) => () => void, refresh: (query?: VideoListQuery) => void) {
  let stop: (() => void) | undefined;
  function sync(resume: boolean) {
    stop?.();
    stop = undefined;
    if (visibility.hidden) return;
    if (resume) refresh();
    stop = schedule(() => { if (!visibility.hidden) refresh({ poll: true }); });
  }
  const onChange = () => sync(true);
  visibility.addEventListener("visibilitychange", onChange);
  sync(false);
  return () => { stop?.(); visibility.removeEventListener("visibilitychange", onChange); };
}
