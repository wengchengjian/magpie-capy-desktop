import { CapyError } from "../../domain/errors.mjs";
import { parseRetryAfterMs, requestJson } from "../platform/http.mjs";
import { UA } from "./client-version.mjs";
import { CAPY_APP_ORIGIN, CAPY_FAPI, CAPY_ORIGIN } from "./endpoints.mjs";

const CLERK_JS_VERSION = "6.43.1";
const CLERK_API_VERSION = "2026-08-20";

function clerkHeaders(clientJwt, extra = {}) {
  return {
    authorization: `Bearer ${clientJwt}`,
    "accept-language": "en-US",
    origin: CAPY_APP_ORIGIN,
    priority: "u=4, i",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
    "user-agent": UA,
    ...extra
  };
}

function clerkQuery() {
  return `_is_native=1&__clerk_api_version=${CLERK_API_VERSION}&_clerk_js_version=${CLERK_JS_VERSION}`;
}

export class ClerkClient {
  fetchImpl;
  constructor(fetchImpl = fetch) {
    this.fetchImpl = fetchImpl;
  }

  async sessionJwt(clerk, signal) {
    if (!clerk.clientJwt) {
      throw new CapyError("sign_in_required", "Capy 登录凭据不完整，请重新登录");
    }
    const sessionId = clerk.sessionId || await this.discoverSessionId(clerk.clientJwt, signal);
    const url = `${CAPY_FAPI}/v1/client/sessions/${encodeURIComponent(sessionId)}/tokens?${clerkQuery()}`;
    const { response, body, text } = await requestJson(this.fetchImpl, url, {
      method: "POST",
      headers: clerkHeaders(clerk.clientJwt, { "content-type": "application/x-www-form-urlencoded" }),
      body: "",
      ...signal ? { signal } : {}
    }, 20000);
    const rotated = response.headers.get("authorization")?.replace(/^Bearer\s+/iu, "").trim();
    if (rotated && clerk && typeof clerk === "object")
      clerk.clientJwt = rotated;
    if (!response.ok) {
      const detail = text.slice(0, 200);
      if (response.status === 429) {
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new CapyError("rate_limited", "Clerk 限流（HTTP 429），请稍后重试", {
          detail,
          ...retryAfter !== null ? { retryAfterMs: retryAfter } : {}
        });
      }
      if (response.status >= 500 || response.status === 408) {
        throw new CapyError("upstream_unavailable", `Clerk 服务异常（HTTP ${response.status}），请稍后重试`, { detail });
      }
      if (response.status === 401 || response.status === 404 || response.status === 422) {
        throw new CapyError("session_expired", `Capy 会话换票失败（HTTP ${response.status}），请重新登录`, { detail });
      }
      throw new CapyError("upstream_error", `Clerk 拒绝了会话换票请求（HTTP ${response.status}）`, { status: response.status, detail });
    }
    const record = body;
    const jwt = typeof record?.jwt === "string" ? record.jwt : typeof record?.response?.jwt === "string" ? record.response.jwt : "";
    if (!jwt)
      throw new CapyError("upstream_error", "Capy 会话换票没有返回 JWT");
    const payload = decodeJwtPayload(jwt);
    const azp = typeof payload?.azp === "string" ? payload.azp : "";
    if (azp !== CAPY_APP_ORIGIN && azp !== CAPY_ORIGIN) {
      throw new CapyError("session_expired", "Capy 会话换票没有拿到 azp，请重新登录", {
        detail: `azp=${azp || "missing"}`
      });
    }
    return jwt;
  }

  async discoverSessionId(clientJwt, signal) {
    if (!clientJwt) {
      throw new CapyError("sign_in_required", "Capy Cookie 缺少 __client，请重新登录");
    }
    const url = `${CAPY_FAPI}/v1/client?${clerkQuery()}`;
    const { response, body, text } = await requestJson(this.fetchImpl, url, {
      method: "GET",
      headers: clerkHeaders(clientJwt),
      ...signal ? { signal } : {}
    }, 20000);
    if (!response.ok) {
      const detail = text.slice(0, 200);
      if (response.status === 429) {
        const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new CapyError("rate_limited", "Clerk 限流（HTTP 429），请稍后重试", {
          detail,
          ...retryAfter !== null ? { retryAfterMs: retryAfter } : {}
        });
      }
      if (response.status >= 500 || response.status === 408) {
        throw new CapyError("upstream_unavailable", `Clerk 服务异常（HTTP ${response.status}），请稍后重试`, { detail });
      }
      if (response.status === 401 || response.status === 404 || response.status === 422) {
        throw new CapyError("session_expired", `读取 Clerk 会话失败（HTTP ${response.status}），请重新登录`, { detail });
      }
      throw new CapyError("upstream_error", `Clerk 拒绝了会话读取请求（HTTP ${response.status}）`, { status: response.status, detail });
    }
    const record = body;
    const sessions = Array.isArray(record?.response?.sessions)
      ? record.response.sessions
      : Array.isArray(record?.sessions)
        ? record.sessions
        : [];
    const active = sessions.find((item) => item && typeof item === "object" && item.status === "active" && typeof item.id === "string" && item.id.trim());
    if (!active) {
      throw new CapyError("session_expired", "Cookie 里没有 active 的 Clerk 会话，请重新登录");
    }
    return active.id.trim();
  }
}

function decodeJwtPayload(token) {
  const part = token.split(".")[1];
  if (!part)
    return null;
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
