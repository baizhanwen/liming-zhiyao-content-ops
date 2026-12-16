import { apiError } from "../../../lib/api-response";
import { readRequestIdentity } from "../../../lib/request-auth";

// A company session may never control the host, even from a loopback browser.
async function deny(request: Request) {
  if (!await readRequestIdentity(request)) return apiError("AUTH_REQUIRED", "请先登录。", 401);
  return apiError("ACCESS_DENIED", "当前账号无权管理主机环境。", 403);
}

export async function GET(request: Request) { return deny(request); }
export async function POST(request: Request) { return deny(request); }
