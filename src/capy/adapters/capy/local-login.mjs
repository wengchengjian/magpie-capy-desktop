import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapyError } from "../../domain/errors.mjs";
import { coerceAesKey, decryptChromiumAesGcm, dpapiUnprotect } from "../platform/dpapi.mjs";

const DPAPI_PREFIX = "DPAPI";

function capyDir() {
  const appData = String(process.env.APPDATA ?? "").trim();
  return path.join(appData || path.join(os.homedir(), "AppData", "Roaming"), "Capy");
}

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new CapyError("sign_in_required", `未找到 Capy 的 ${label}，请先在 Capy 桌面端登录，或改用「浏览器登录」/「粘贴 Cookie 登录」`);
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("not object");
    return value;
  } catch {
    throw new CapyError("invalid_request", `Capy 的 ${label} 不是有效 JSON`);
  }
}

function readOptionalJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function stringOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function jwtPayload(token) {
  const part = token.split(".")[1];
  if (!part)
    throw new CapyError("sign_in_required", "Capy 登录凭据不是有效 JWT");
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("not object");
    return value;
  } catch {
    throw new CapyError("sign_in_required", "Capy 登录凭据的 JWT payload 无法解析");
  }
}

export async function readCapyInstall(dir = capyDir()) {
  if (process.platform !== "win32") {
    throw new CapyError("invalid_request", "本机导入只支持 Windows（Capy 本地凭据用 DPAPI 加密）；请用浏览器登录");
  }
  const session = readJson(path.join(dir, "session-credential.json"), "session-credential.json");
  const localState = readJson(path.join(dir, "Local State"), "Local State");
  const device = readOptionalJson(path.join(dir, "device-credentials.json"));
  const sessionId = stringOf(session.sessionId);
  const userId = stringOf(session.userId);
  const ciphertext = stringOf(session.ciphertext);
  if (!sessionId || !userId || !ciphertext) {
    throw new CapyError("invalid_request", "Capy 的 session-credential.json 缺少字段");
  }
  let orgId = "";
  const orgs = device?.orgs;
  if (orgs && typeof orgs === "object" && !Array.isArray(orgs)) {
    const keys = Object.keys(orgs);
    if (keys.length === 1)
      orgId = keys[0] ?? "";
  }
  const osCrypt = localState.os_crypt;
  const encryptedKey = osCrypt && typeof osCrypt === "object" && !Array.isArray(osCrypt) ? stringOf(osCrypt.encrypted_key) : "";
  if (!encryptedKey) {
    throw new CapyError("invalid_request", "Capy 的 Local State 缺少 os_crypt.encrypted_key");
  }
  const raw = Buffer.from(encryptedKey, "base64");
  if (raw.subarray(0, DPAPI_PREFIX.length).toString("latin1") !== DPAPI_PREFIX) {
    throw new CapyError("invalid_request", "Capy 的本地密钥不是 DPAPI 格式");
  }
  let clientJwt = "";
  try {
    const key = coerceAesKey(await dpapiUnprotect(raw.subarray(DPAPI_PREFIX.length)));
    clientJwt = decryptChromiumAesGcm(ciphertext, key);
  } catch (error) {
    throw new CapyError("sign_in_required", "无法解密 Capy 本地登录态，请确认当前 Windows 用户就是登录 Capy 的用户，或重新登录", { cause: error });
  }
  jwtPayload(clientJwt);
  return {
    clientJwt,
    sessionId,
    userId,
    ...orgId ? { orgId } : {},
    source: "local"
  };
}
