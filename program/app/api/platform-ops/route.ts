import { env } from "cloudflare:workers";
import { getOrganizationAccess } from "../../../db/runtime";
import { apiError, errorResponse } from "../../../lib/api-response";
import { readRequestIdentity } from "../../../lib/request-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const identity = await readRequestIdentity(request);
    if (!identity) return apiError("AUTH_REQUIRED", "请先登录工作台。", 401);
    const organizationId = new URL(request.url).searchParams.get("organizationId")?.trim();
    if (!organizationId) return apiError("ORGANIZATION_REQUIRED", "请先选择公司。", 400);
    const access = await getOrganizationAccess(identity.authSubject, organizationId);
    if (access?.organizationRole !== "admin") return apiError("ADMIN_REQUIRED", "仅公司管理员可查看平台运维。", 403);

    // This binding returns the shared metrics sample only. No operator session or proxy is involved.
    const runtime = env as typeof env & { SERVER_OPERATIONS_OVERVIEW?: () => unknown };
    const overview = runtime.SERVER_OPERATIONS_OVERVIEW?.();
    if (!overview) return apiError("STATUS_UNAVAILABLE", "暂时无法读取运维数据。", 503);
    return Response.json(overview, { headers: { "cache-control": "private, no-store", vary: "Cookie" } });
  } catch (error) { return errorResponse(error); }
}
