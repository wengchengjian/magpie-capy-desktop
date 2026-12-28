import { createHash, randomUUID } from "node:crypto";
import { desktopSecChUa, desktopUserAgent, FALLBACK_DESKTOP_VERSION, UA } from "./client-version.mjs";

export const CAPY_ORIGIN = "https://capy.ai";
export const CAPY_SIGN_IN_URL = "https://capy.ai/sign-in";
export function threadUrl(jamId) {
  const id = String(jamId ?? "").trim();
  return id ? `${CAPY_ORIGIN}/thread/${encodeURIComponent(id)}` : CAPY_ORIGIN;
}
export const CAPY_FAPI = "https://clerk.capy.ai";
export const CAPY_APP = "https://api.capy.ai/app";
export const CAPY_PUBLIC = "https://api.capy.ai/api/v1";
export const CAPY_REALTIME = "wss://realtime-production.cloud.capy.ai/realtime";
export const DEVICE_TUNNEL = "wss://device-tunnel-production.cloud.capy.ai/tunnel";
export const CONTRACT_VERSION = 2;
export const CAPY_APP_ORIGIN = "capy://app";

export const CAPY_CLIENT_FEATURES = "message-edit,visual,ads-models,needs-you,tolerant-models";
export const CAPY_CLIENT_FEATURES_BASE = CAPY_CLIENT_FEATURES;
export const CLIENT_ID_RE = /^[0-9a-f]{32}$/iu;

export function clientFeatures(_ads) {
  return CAPY_CLIENT_FEATURES;
}

export function newClientId() {
  return randomUUID().replaceAll("-", "").toLowerCase();
}

export function normalizeClientId(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return CLIENT_ID_RE.test(text) ? text : "";
}

export function deriveClientId(seed) {
  return createHash("sha256").update(String(seed ?? "")).digest("hex").slice(0, 32);
}

function traceparent() {
  return `00-${randomUUID().replaceAll("-", "")}-${randomUUID().replaceAll("-", "").slice(0, 16)}-01`;
}

function appHeaders(jwt, extra = {}, userAgent = desktopUserAgent(FALLBACK_DESKTOP_VERSION)) {
  return {
    authorization: `Bearer ${jwt}`,
    accept: "*/*",
    "accept-language": "en-US",
    origin: CAPY_APP_ORIGIN,
    priority: "u=1, i",
    "sec-ch-ua": desktopSecChUa(),
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
    "traceparent": traceparent(),
    "user-agent": userAgent,
    "x-capy-client-surface": "desktop",
    "x-capy-client-features": CAPY_CLIENT_FEATURES,
    "x-capy-client-timezone": timezone(),
    ...extra
  };
}

export function clientHeaders(jwt, clientId, extra = {}, userAgent = desktopUserAgent(FALLBACK_DESKTOP_VERSION)) {
  const normalized = normalizeClientId(clientId);
  return appHeaders(jwt, {
    ...normalized ? { "x-capy-client-id": normalized } : {},
    ...extra
  }, userAgent);
}

export function storeHeaders(jwt, extra = {}, userAgent = desktopUserAgent(FALLBACK_DESKTOP_VERSION)) {
  return {
    authorization: `Bearer ${jwt}`,
    accept: "application/json",
    "accept-language": "en-US",
    origin: CAPY_APP_ORIGIN,
    priority: "u=1, i",
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "cross-site",
    "traceparent": traceparent(),
    "user-agent": userAgent,
    "x-capy-client-surface": "desktop",
    "x-capy-client-features": CAPY_CLIENT_FEATURES,
    "x-capy-timezone": timezone(),
    ...extra
  };
}

export function publicHeaders(apiKey, extra = {}) {
  return {
    authorization: `Bearer ${apiKey}`,
    accept: "application/json",
    "user-agent": UA,
    ...extra
  };
}

export function clientTimezone() {
  return timezone();
}

function timezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
