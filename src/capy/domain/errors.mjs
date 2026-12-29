export const ACCOUNT_SUSPENDED_TAG = "capy/AccountSuspended";

const STATUS = {
  invalid_request: 400,
  not_found: 404,
  model_not_found: 404,
  sign_in_required: 401,
  session_expired: 401,
  insufficient_quota: 402,
  region_unsupported: 403,
  device_pair_failed: 403,
  rate_limited: 429,
  upstream_unavailable: 503,
  upstream_timeout: 504,
  not_implemented: 501,
  upstream_error: 502,
  internal_error: 502
};

const RETRYABLE = new Set([
  "rate_limited",
  "upstream_unavailable",
  "upstream_timeout"
]);

const PUBLIC_CODES = new Set([
  "sign_in_required",
  "session_expired",
  "audit_blocked",
  "invalid_request",
  "model_not_found",
  "concurrency_conflict",
  "rate_limited",
  "upstream_unavailable",
  "upstream_timeout",
  "upstream_error",
  "internal_error",
  "not_implemented"
]);

const PUBLIC_STATUS = {
  invalid_request: 400,
  model_not_found: 404,
  sign_in_required: 401,
  session_expired: 401,
  audit_blocked: 400,
  concurrency_conflict: 409,
  rate_limited: 429,
  upstream_unavailable: 503,
  upstream_timeout: 504,
  not_implemented: 501,
  upstream_error: 502,
  internal_error: 502,
  not_found: 502,
  insufficient_quota: 402,
  region_unsupported: 403,
  device_pair_failed: 403
};

export class CapyError extends Error {
  kind;
  status;
  retryable;
  detail;
  retryAfterMs;
  constructor(kind, message, options = {}) {
    super(message, { cause: options.cause });
    this.name = "CapyError";
    this.kind = kind;
    this.status = options.status ?? STATUS[kind];
    this.retryable = options.retryable ?? RETRYABLE.has(kind);
    this.detail = options.detail;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function isCapyError(value) {
  return value instanceof CapyError;
}

export function accountSuspendedError() {
  return new CapyError(
    "upstream_error",
    "Capy 账号已被暂停（capy/AccountSuspended）：登录仍有效，但 App 接口和设备隧道会被拒；请到 capy.ai 查看提示或申诉",
    { status: 403, detail: ACCOUNT_SUSPENDED_TAG }
  );
}

export function isAccountSuspended(value) {
  return isCapyError(value) && value.detail === ACCOUNT_SUSPENDED_TAG;
}

export function isAuthError(value) {
  return isCapyError(value) && (value.kind === "sign_in_required" || value.kind === "session_expired");
}

const ADS_GATE_CODE_RE = /ads[_-]?(?:required|blocked|limit|gate)/iu;
const ADS_GATE_MESSAGE_RE = /ads pay for this free model/iu;

export function isAdsGateMatch(code, message) {
  return ADS_GATE_CODE_RE.test(String(code ?? "")) || ADS_GATE_MESSAGE_RE.test(String(message ?? ""));
}

export function isAdsGateError(error) {
  if (!error)
    return false;
  return isAdsGateMatch(
    typeof error.detail === "string" ? error.detail : typeof error.code === "string" ? error.code : "",
    typeof error.message === "string" ? error.message : "",
  );
}

export function mapUpstream(status, body, fallback = "", retryAfterMs) {
  const tag = tagOf(body);
  const code = codeOf(body);
  const message = messageOf(body) || fallback || `Capy upstream error (HTTP ${status})`;
  if (tag === ACCOUNT_SUSPENDED_TAG || code === ACCOUNT_SUSPENDED_TAG || code === "AccountSuspended") {
    return accountSuspendedError();
  }
  if (status === 401 || tag === "capy/Unauthorized") {
    return new CapyError("session_expired", "Capy 登录已失效，请重新登录", { detail: message });
  }
  if (status === 402 || tag === "capy/PaidFeatureUnavailable") {
    return new CapyError("insufficient_quota", message || "Capy 额度不足", { detail: tag });
  }
  if (status === 403 || tag === "capy/Forbidden") {
    if (/region_unsupported|RegionUnsupported/iu.test(`${tag} ${code} ${message}`)) {
      return new CapyError("region_unsupported", message || "Capy 在当前地区不可用", { detail: code || tag });
    }
    return new CapyError("upstream_error", message || "Capy 拒绝了这个请求", { status: 403, detail: tag });
  }
  if (status === 429 || tag === "capy/RateLimited") {
    return new CapyError("rate_limited", message || "Capy 限流", {
      detail: tag,
      ...typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}
    });
  }
  if (status === 404 || status === 410 || tag.endsWith("NotFound")) {
    if (/model/iu.test(tag) || /model/iu.test(code)) {
      return new CapyError("model_not_found", message || "Capy 模型不存在", { detail: tag });
    }
    return new CapyError("upstream_error", message || "Capy 资源不存在", { status: 502, detail: tag || "NotFound" });
  }
  if (status === 400 && /ModelSelection/iu.test(tag)) {
    return new CapyError("model_not_found", message || "Capy 不接受这个模型", { detail: tag });
  }
  if (status === 400 && /AuditFailed|audit/iu.test(`${tag} ${code} ${message}`)) {
    return new CapyError("audit_blocked", message || "内容被 Capy 风控拦截", { detail: tag });
  }
  if (status === 400) {
    return new CapyError("invalid_request", message || "Capy 认为请求不合法", { detail: tag });
  }
  if (status === 409) {
    return new CapyError("concurrency_conflict", message || "Capy 并发冲突", { detail: tag });
  }
  if (status === 503 || tag === "capy/StreamUnavailable") {
    return new CapyError("upstream_unavailable", message || "Capy 流服务不可用", { detail: tag });
  }
  if (status >= 500) {
    return new CapyError("upstream_unavailable", message || `Capy 上游错误（HTTP ${status}）`, { detail: tag });
  }
  return new CapyError("upstream_error", message, { detail: tag });
}

function tagOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const tag = body._tag;
  return typeof tag === "string" ? tag : "";
}

function codeOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const record = body;
  if (typeof record.code === "string")
    return record.code;
  const nested = record.error;
  if (nested && typeof nested === "object" && typeof nested.code === "string")
    return nested.code;
  return "";
}

export function retryAfterSeconds(error) {
  if (!isCapyError(error))
    return null;
  const ms = error.retryAfterMs;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
    return null;
  return Math.ceil(ms / 1000);
}

function messageOf(body) {
  if (!body || typeof body !== "object")
    return "";
  const message = body.message;
  return typeof message === "string" ? message.trim() : "";
}

export function toOpenAiError(error) {
  const kind = isCapyError(error) ? error.kind : "internal_error";
  const status = publicStatusOf(error, kind);
  const message = error instanceof Error ? error.message : String(error);
  return {
    error: {
      message,
      type: openAiErrorType(status),
      code: publicCodeOf(kind),
      status
    }
  };
}

function publicCodeOf(kind) {
  return PUBLIC_CODES.has(kind) ? kind : "upstream_error";
}

function publicStatusOf(error, kind) {
  if (kind === "not_found")
    return 502;
  if (kind === "insufficient_quota")
    return 402;
  if (kind === "region_unsupported" || kind === "device_pair_failed")
    return 403;
  if (kind === "upstream_error")
    return isCapyError(error) && error.status && error.status !== 404 ? error.status : 502;
  if (kind === "invalid_request")
    return isCapyError(error) && error.status ? error.status : 400;
  return PUBLIC_STATUS[kind] ?? 502;
}

function openAiErrorType(status) {
  if (status === 401)
    return "authentication_error";
  if (status === 400 || status === 404 || status === 422)
    return "invalid_request_error";
  if (status === 429)
    return "rate_limit_error";
  return "upstream_error";
}
