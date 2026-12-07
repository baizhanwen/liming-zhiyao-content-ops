import { getD1, getProjectAccess } from "../../../../../db/runtime";
import { apiError, errorResponse } from "../../../../../lib/api-response";
import { readRequestIdentity } from "../../../../../lib/request-auth";
import { fetchTikHubPlayback } from "../../../../../lib/tikhub-metadata";
import { readEffectiveTikHubKey } from "../../../../../lib/tikhub-settings";
import { cachedPlaybackSource, readPlaybackArchive } from "../../../../../lib/video-playback-source";

function result(url: string | null) {
  return Response.json({ url }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: Request, context: { params: Promise<{ videoId: string }> }) {
  const identity = await readRequestIdentity(request);
  if (!identity) return apiError("AUTH_REQUIRED", "请先登录后再播放视频。", 401);
  const query = new URL(request.url).searchParams;
  const organizationId = query.get("organizationId")?.trim() ?? "";
  const projectId = query.get("projectId")?.trim() ?? "";
  const mediaAssetId = query.get("mediaAssetId")?.trim() ?? "";
  const analysisId = query.get("analysisId")?.trim() ?? "";
  if (!organizationId || !projectId || !mediaAssetId || analysisId.length > 200 || mediaAssetId.length > 200) {
    return apiError("INVALID_PLAYBACK_SOURCE", "请选择要播放的归档视频和所属空间。", 400);
  }
  try {
    if (!await getProjectAccess(identity.authSubject, organizationId, projectId)) return apiError("ACCESS_DENIED", "无权访问当前空间的视频。", 403);
    const { videoId } = await context.params;
    const archive = await readPlaybackArchive(getD1(), { organizationId, projectId, videoId, mediaAssetId, analysisId });
    if (!archive) return result(null);
    const cacheKey = JSON.stringify([organizationId, projectId, videoId, mediaAssetId, archive.platformWorkId, archive.durationMs]);
    return result(await cachedPlaybackSource(cacheKey, async () => {
      const apiKey = await readEffectiveTikHubKey(organizationId);
      return apiKey ? fetchTikHubPlayback({ ...archive, apiKey }) : null;
    }));
  } catch (error) { return errorResponse(error); }
}
