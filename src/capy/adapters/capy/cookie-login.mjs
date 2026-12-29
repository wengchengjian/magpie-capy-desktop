import { CapyError } from "../../domain/errors.mjs";

function looksLikeJson(text) {
  return text.startsWith("[") || text.startsWith("{");
}

function dedupe(pairs) {
  const seen = new Set;
  const out = [];
  for (const pair of pairs) {
    if (seen.has(pair[0]))
      continue;
    seen.add(pair[0]);
    out.push(pair);
  }
  return out;
}

function serialize(pairs) {
  return pairs.map(([name, value]) => `${name}=${value}`).join("; ");
}

function sessionPairsOf(text) {
  if (!text.includes("=")) {
    const isJwt = text.startsWith("eyJ") || text.split(".").length === 3;
    return [[isJwt ? "__session" : "sessionId", text]];
  }
  return [...pairsOf(text)];
}

function looksLikeJwt(text) {
  const parts = String(text ?? "").trim().split(".");
  return parts.length === 3 && parts[0].startsWith("eyJ") && Boolean(parts[1]) && Boolean(parts[2]);
}

function unwrapQuotes(text) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))))
    return trimmed.slice(1, -1).trim();
  return trimmed;
}

function extractCookieHeader(raw) {
  const text = unwrapQuotes(raw);
  if (!text)
    return "";
  // Copy as cURL (bash / cmd): -b '...' or -H 'cookie: ...' / --cookie '...'
  const curlFlag = /(?:^|\s)(?:-b|--cookie)\s+(?:'([^']+)'|"([^"]+)")/iu.exec(text);
  if (curlFlag)
    return (curlFlag[1] ?? curlFlag[2] ?? "").trim();
  const curlHeader = /(?:^|\s)(?:-H|--header)\s+(?:'\s*cookie\s*:\s*([^']+)'|"\s*cookie\s*:\s*([^"]+)")/iu.exec(text);
  if (curlHeader)
    return (curlHeader[1] ?? curlHeader[2] ?? "").trim();
  // Multi-line DevTools Request Headers block
  if (/[\r\n]/u.test(text)) {
    const lineMatch = /^\s*cookie\s*:\s*(.+)$/imu.exec(text);
    if (lineMatch)
      return unwrapQuotes(lineMatch[1]);
  }
  return text;
}

function pairsOf(input) {
  const text = extractCookieHeader(input);
  if (!text)
    throw new CapyError("invalid_request", "Cookie 输入不能为空");
  if (!text.includes("=") && !looksLikeJson(text) && looksLikeJwt(text))
    return new Map([["__client", text]]);
  let value = text;
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      value = JSON.parse(text);
    } catch {
      throw new CapyError("invalid_request", "Cookie JSON 格式无效");
    }
  }
  const pairs = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!item || typeof item !== "object")
        continue;
      const record = item;
      if (typeof record.name === "string" && typeof record.value === "string")
        pairs.push([record.name, record.value]);
    }
  } else if (value && typeof value === "object") {
    const record = value;
    if (typeof record.name === "string" && typeof record.value === "string") {
      return new Map([[record.name, record.value]]);
    }
    if (typeof record.cookie === "string")
      return pairsOf(record.cookie);
    if (Array.isArray(record.cookies)) {
      for (const item of record.cookies) {
        if (!item || typeof item !== "object")
          continue;
        const cookie = item;
        if (typeof cookie.name === "string" && typeof cookie.value === "string")
          pairs.push([cookie.name, cookie.value]);
      }
    }
    for (const [name, val] of Object.entries(record))
      if (typeof val === "string")
        pairs.push([name, val]);
  } else {
    for (const part of text.replace(/^cookie\s*:\s*/iu, "").split(";")) {
      const at = part.indexOf("=");
      if (at > 0)
        pairs.push([part.slice(0, at).trim(), part.slice(at + 1).trim()]);
    }
  }
  return new Map(pairs.filter(([name, val]) => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(name) && val));
}

function jwtPayload(token, label) {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1])
    throw new CapyError("sign_in_required", `Cookie 的 ${label} 不是有效 JWT`);
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("payload");
    return parsed;
  } catch (error) {
    throw new CapyError("sign_in_required", `Cookie 的 ${label} JWT payload 无法解析`, { cause: error });
  }
}

export function combineCookieInputs(clerkCookie, sessionCookie) {
  const first = extractCookieHeader(clerkCookie);
  const second = unwrapQuotes(sessionCookie);
  if (!first)
    return second;
  if (!second)
    return first;
  if (looksLikeJson(first) || looksLikeJson(second)) {
    const firstPairs = looksLikeJson(first) ? [...pairsOf(first)] : sessionPairsOf(first);
    const secondPairs = looksLikeJson(second) ? [...pairsOf(second)] : sessionPairsOf(second);
    return serialize(dedupe([...firstPairs, ...secondPairs]));
  }
  const normalizedFirst = !first.includes("=") && looksLikeJwt(first) ? `__client=${first}` : first;
  if (!second.includes("=")) {
    const isJwt = second.startsWith("eyJ") || second.split(".").length === 3;
    return isJwt ? `${normalizedFirst}; __session=${second}` : `${normalizedFirst}; sessionId=${second}`;
  }
  return `${normalizedFirst}; ${second}`;
}

export function cookieCredentialOf(input) {
  const cookies = new Map(dedupe([...pairsOf(input)]));
  const clientEntry = [...cookies].find(([name]) => name === "__client");
  const clientJwt = clientEntry?.[1] ?? "";
  if (!clientJwt)
    throw new CapyError("sign_in_required", "Cookie 缺少 __client；请在第一框粘贴发往 clerk.capy.ai 的请求的完整 cookie 请求头（F12 → Network（网络）→ clerk.capy.ai 请求 → Request Headers（请求标头））");
  jwtPayload(clientJwt, "__client");
  const active = [...cookies].find(([name]) => name === "clerk_active_context")?.[1] ?? "";
  let sessionId = active.split(":", 1)[0]?.trim() ?? "";
  let opaqueSession = "";
  for (const sessionJwt of [cookies.get("__session"), ...[...cookies].filter(([name]) => /^__session_[A-Za-z0-9_]+$/u.test(name)).map(([, value]) => value)]) {
    if (sessionId || !sessionJwt)
      continue;
    if (sessionJwt.split(".").length !== 3) {
      opaqueSession ||= sessionJwt;
      continue;
    }
    try {
      const session = jwtPayload(sessionJwt, "__session");
      sessionId = typeof session.sid === "string" ? session.sid.trim() : "";
    } catch {}
  }
  if (!sessionId)
    sessionId = cookies.get("sessionId")?.trim() ?? "";
  if (!sessionId && opaqueSession)
    sessionId = opaqueSession;
  return { clientJwt, sessionId, userId: "", source: "cookie" };
}

export async function resolveCookieCredential(input, options = {}) {
  const credential = cookieCredentialOf(input);
  if (!credential.sessionId) {
    if (!options.clerk) {
      throw new CapyError("sign_in_required", "Cookie 缺少会话信息：请在第二框粘贴 __session 的值（或 Clerk session id），或在第一框的 Cookie 串末尾追加 ; sessionId=…");
    }
    credential.sessionId = await options.clerk.discoverSessionId(credential.clientJwt, options.signal);
  }
  return credential;
}
