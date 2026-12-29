import { CapyError } from "../domain/errors.mjs";
import { newClientId, normalizeClientId } from "../adapters/capy/endpoints.mjs";

export class LoginUseCase {
  options;
  constructor(options) {
    this.options = options;
  }

  async login(method, signal) {
    const credential = method === "local" ? await this.options.sources.local(signal) : await this.options.sources.browser(signal);
    return this.complete(credential, signal);
  }

  async complete(credential, signal) {
    if (!credential.clientJwt) {
      throw new CapyError("sign_in_required", "Capy 登录凭据不完整，请重新登录");
    }
    const sessionId = String(credential.sessionId ?? "").trim()
      || await this.options.app.discoverSessionId(credential.clientJwt, signal);
    const clerk = { clientJwt: credential.clientJwt, sessionId };
    const clientId = normalizeClientId(credential.clientId) || newClientId();
    const jwt = await this.options.app.sessionJwt(clerk, signal);
    const me = await this.options.app.me(jwt, signal, clientId);
    const orgs = await this.options.app.organizations(jwt, signal, clientId);
    const envOrg = String(this.options.orgId ?? process.env.MAGPIE_CAPY_ORG_ID ?? "").trim();
    const orgId = pickOrg(orgs, credential.orgId, me.preferredOrgId, envOrg);
    if (!orgId) {
      const list = orgs.map((org) => org.name ? `${org.name} (${org.id})` : org.id).join("、");
      throw new CapyError(
        "invalid_request",
        orgs.length > 1
          ? `这个 Capy 账号有多个组织（${list}），请设置环境变量 MAGPIE_CAPY_ORG_ID=<组织ID> 或先在 Capy 网页选中目标组织后重试`
          : "这个 Capy 账号没有组织（org），请先在 Capy 里完成初始化",
      );
    }
    const key = await this.options.app.mintApiKey(jwt, orgId, this.options.apiKeyName ?? "magpie-plugin", signal, clientId);
    const uid = String(me.id || credential.userId).trim();
    const accountId = accountNameOf(me) || credential.accountId || uid;
    return {
      accountId,
      uid,
      orgId,
      clientId,
      accessToken: key.plaintext,
      clerk,
      source: credential.source,
      ...accountId ? { displayName: accountId } : {},
      ...key.keyId ? { apiKeyId: key.keyId } : {}
    };
  }
}

function pickOrg(orgs, fromCredential, preferred, fromEnv = "") {
  const match = (value) => {
    const wanted = String(value ?? "").trim();
    if (!wanted)
      return "";
    const byId = orgs.find((org) => org.id === wanted);
    if (byId)
      return byId.id;
    const lower = wanted.toLowerCase();
    const byName = orgs.filter((org) => typeof org.name === "string" && org.name.trim().toLowerCase() === lower);
    return byName.length === 1 ? byName[0].id : "";
  };
  return match(fromEnv) || match(fromCredential) || match(preferred) || (orgs.length === 1 ? orgs[0]?.id ?? "" : "");
}

function accountNameOf(me) {
  const email = String(me.email ?? "").trim();
  if (email)
    return email;
  const first = String(me.firstName ?? "").trim();
  const last = String(me.lastName ?? "").trim();
  return `${first}${last ? ` ${last}` : ""}`.trim();
}
