import { readApiError } from "./client-format.ts";
import { isScopeCancellation, scopedFetch, type ClientScope } from "./client-scope-request.ts";
import type { ProductionPack } from "./content-production";

export type DraftFields = { fullScript: string; shortScript: string; changeSummary: string };
export type LocalDraft = DraftFields & { version: number };

export function draftKey(userId: string, organizationId: string, projectId: string, contentId: string) {
  return userId && organizationId && projectId && contentId
    ? "liming.draft." + JSON.stringify([userId, organizationId, projectId, contentId]) : "";
}

// Keep the base version with the text so an outdated draft can be recovered
// for comparison, but never silently applied to a newer version.
export function readLocalDraft(key: string): LocalDraft | null {
  if (!key) return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const draft = JSON.parse(raw) as LocalDraft;
    if (Number.isSafeInteger(draft.version) && draft.version > 0 && typeof draft.fullScript === "string"
      && typeof draft.shortScript === "string" && typeof draft.changeSummary === "string") return draft;
  } catch { /* Private browsing or invalid data must not block the editor. */ }
  return null;
}

export function storeLocalDraft(key: string, draft: LocalDraft | null) {
  if (!key) return false;
  try {
    if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
    return true;
  } catch { return false; }
}

type SavedVersion = {
  id: string; current_version: number; status: string; generation_mode: "manual";
  pack_json: string; full_script: string; short_script: string; updated_at: string;
};
type EditRequest = ClientScope & {
  contentId: string;
  expectedVersion: number;
  save?: { pack: ProductionPack; changeSummary: string };
  review: boolean;
};

async function write<T>(scope: ClientScope, url: string, method: "PATCH" | "POST", data: object): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Cover a stalled response body too. A timeout does not establish whether
  // the server committed the write, so never replay a request here.
  try {
    const request = async () => {
      const response = await scopedFetch(url, { method, signal: controller.signal,
        headers: { "content-type": "application/json" }, body: JSON.stringify({ ...scope, ...data }) }, scope);
      if (!response.ok) throw new Error(await readApiError(response));
      const body = await response.json() as { item: T };
      return body.item;
    };
    return await Promise.race([request(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("请求超时，请刷新核对最新版本和审核状态。"));
        controller.abort();
      }, 30_000);
    })]);
  } finally { clearTimeout(timer); }
}

export async function commitContentEdit(input: EditRequest, onSaved: (item: SavedVersion) => void) {
  const { organizationId, projectId, contentId, save, review } = input;
  const scope = { organizationId, projectId };
  const url = `/api/content-items/${encodeURIComponent(contentId)}`;
  let expectedVersion = input.expectedVersion;
  let saving = Boolean(save);
  try {
    if (save) {
      const item: SavedVersion = await write(scope, url, "PATCH", { expectedVersion, ...save });
      const pack = item?.pack_json && JSON.parse(item.pack_json);
      if (item?.id !== contentId || item.current_version !== expectedVersion + 1 || item.generation_mode !== "manual"
        || item.full_script !== save.pack.fullScript.trim() || item.short_script !== save.pack.shortScript.trim()
        || pack?.fullScript !== item.full_script || pack.shortScript !== item.short_script) {
        throw new Error("返回的版本或正文不符，请刷新核对。");
      }
      expectedVersion = item.current_version;
      onSaved(item);
      saving = false;
    }
    if (!review) return;
    const result = await write<Pick<SavedVersion, "id" | "status" | "current_version">>(scope, url + "/transition", "POST", {
      expectedVersion, toStatus: "internal_review", note: "从内容生产提交内部审核",
    });
    if (result?.id !== contentId || result.status !== "internal_review" || result.current_version !== expectedVersion) {
      throw new Error("审核回执与当前版本不符，请刷新核对。");
    }
  } catch (reason) {
    if (isScopeCancellation(reason)) throw reason;
    const detail = reason instanceof Error && !(reason instanceof TypeError || reason instanceof SyntaxError)
      ? reason.message : "未收到有效回执，请刷新核对最新版本和审核状态。";
    const prefix = saving ? "未确认保存成功，已保留编辑内容。" : save ? `稿件已保存为 v${expectedVersion}，未确认送审成功。` : "未确认送审成功。";
    throw new Error(prefix + detail);
  }
}
