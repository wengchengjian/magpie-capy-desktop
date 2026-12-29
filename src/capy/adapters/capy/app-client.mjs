import os from "node:os";
import { randomUUID } from "node:crypto";
import { ACCOUNT_SUSPENDED_TAG, CapyError, isAccountSuspended, mapUpstream } from "../../domain/errors.mjs";
import { MAX_429_RETRIES, requestJson } from "../platform/http.mjs";
import { ClerkClient } from "./clerk-client.mjs";
import { createDesktopVersionProbe, desktopUserAgent } from "./client-version.mjs";
import { CAPY_APP, clientHeaders, storeHeaders } from "./endpoints.mjs";
import { modelContext } from "./static-catalog.mjs";

function isExplicitZeroPrice(value) {
  if (typeof value === "number")
    return value === 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed !== "" && Number(trimmed) === 0;
  }
  return false;
}

function deviceOs() {
  if (process.platform === "win32")
    return "win32";
  if (process.platform === "darwin")
    return "darwin";
  return "linux";
}

function deviceArch() {
  return process.arch === "arm64" ? "arm64" : "x86_64";
}

export class CapyAppClient {
  fetchImpl;
  clerk;
  versionProbe;
  constructor(fetchImpl = fetch, clerk = new ClerkClient(fetchImpl), versionProbe) {
    this.fetchImpl = fetchImpl;
    this.clerk = clerk;
    this.versionProbe = versionProbe ?? createDesktopVersionProbe({ fetchImpl });
  }

  async sessionJwt(clerk, signal) {
    return this.clerk.sessionJwt(clerk, signal);
  }

  async discoverSessionId(clientJwt, signal) {
    return this.clerk.discoverSessionId(clientJwt, signal);
  }

  async me(jwt, signal, clientId = "") {
    const body = await this.json(jwt, "/me", { method: "GET", ...signal ? { signal } : {} }, {}, undefined, clientId);
    const record = body;
    const preferences = record.preferences;
    return {
      id: String(record.id ?? ""),
      ...typeof record.email === "string" ? { email: record.email } : {},
      ...typeof record.firstName === "string" ? { firstName: record.firstName } : {},
      ...typeof record.lastName === "string" ? { lastName: record.lastName } : {},
      ...preferences && typeof preferences === "object" && !Array.isArray(preferences) && typeof preferences.preferredOrgId === "string" ? { preferredOrgId: String(preferences.preferredOrgId) } : {}
    };
  }

  async accountStatus(jwt, signal, clientId = "") {
    try {
      await this.me(jwt, signal, clientId);
      return { ok: true };
    } catch (error) {
      if (isAccountSuspended(error))
        return { ok: false, status: 403, tag: ACCOUNT_SUSPENDED_TAG, suspended: true };
      if (error instanceof CapyError)
        return { ok: false, status: error.status, tag: typeof error.detail === "string" && error.detail.startsWith("capy/") ? error.detail : "", suspended: false };
      throw error;
    }
  }

  async organizations(jwt, signal, clientId = "") {
    const body = await this.json(jwt, "/organizations", { method: "GET", ...signal ? { signal } : {} }, {}, undefined, clientId);
    const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray(body.items) ? body.items : [];
    return list.flatMap((item) => {
      if (!item || typeof item !== "object")
        return [];
      const record = item;
      const id = typeof record.id === "string" ? record.id : "";
      if (!id)
        return [];
      return [{ id, ...typeof record.name === "string" ? { name: record.name } : {} }];
    });
  }

  async mintApiKey(jwt, orgId, name, signal, clientId = "") {
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/api-keys`, {
      method: "POST",
      body: JSON.stringify({ name }),
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const record = body;
    const key = record.key;
    const plaintext = typeof record.plaintext === "string" ? record.plaintext.trim() : "";
    if (!plaintext.startsWith("capy_")) {
      throw new CapyError("upstream_error", "Capy 没有返回 API Key 明文");
    }
    return {
      plaintext,
      ...key && typeof key === "object" && !Array.isArray(key) && typeof key.id === "string" ? { keyId: String(key.id) } : {}
    };
  }

  async listModels(jwt, orgId, signal, clientId = "") {
    const query = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
    const body = await this.json(jwt, `/models${query}`, {
      method: "GET",
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray(body.items) ? body.items : [];
    const items = list.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return [];
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id)
        return [];
      const efforts = Array.isArray(item.efforts)
        ? item.efforts.filter((mode) => typeof mode === "string" && mode.trim())
        : Array.isArray(item.reasoningModes)
          ? item.reasoningModes.filter((mode) => typeof mode === "string" && mode.trim())
          : undefined;
      const limitContext = Number(item.limits?.context);
      const context = Number.isFinite(limitContext) && limitContext > 0 ? limitContext : modelContext(item);
      const pricing = item.pricing && typeof item.pricing === "object" && !Array.isArray(item.pricing) ? item.pricing : null;
      const routeKind = typeof item.route?.kind === "string" ? item.route.kind : "";
      const zeroCapyPricing = Boolean(
        pricing
        && isExplicitZeroPrice(pricing.input)
        && isExplicitZeroPrice(pricing.output)
        && (!routeKind || routeKind === "capy")
      );
      const ads = item.ads === true;
      const free = ads || zeroCapyPricing;
      return [{
        id,
        ...typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {},
        ...efforts ? { reasoningModes: efforts } : {},
        ...context ? { context } : {},
        ...ads ? { ads: true } : {},
        ...free ? { free: true } : {}
      }];
    });
    return { items };
  }

  async listDevices(jwt, orgId, signal, clientId = "") {
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/devices`, {
      method: "GET",
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray(body.items) ? body.items : [];
    return list.flatMap((item) => {
      if (!item || typeof item !== "object")
        return [];
      const record = item;
      const id = typeof record.id === "string" ? record.id : "";
      if (!id)
        return [];
      return [{
        id,
        name: typeof record.name === "string" ? record.name : "",
        connected: record.connected === true
      }];
    });
  }

  async listProjects(jwt, orgId, signal, clientId = "") {
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/projects`, {
      method: "GET",
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray(body.items) ? body.items : [];
    return list.flatMap((item) => {
      if (!item || typeof item !== "object")
        return [];
      const id = typeof item.id === "string" ? item.id : "";
      if (!id)
        return [];
      const repos = Array.isArray(item.repos) ? item.repos.flatMap((repo) => {
        if (typeof repo === "string")
          return repo ? [repo] : [];
        if (repo && typeof repo === "object" && typeof repo.repoFullName === "string" && repo.repoFullName)
          return [repo.repoFullName];
        return [];
      }) : [];
      return [{
        id,
        name: typeof item.name === "string" ? item.name : "",
        code: typeof item.code === "string" ? item.code : "",
        repos
      }];
    });
  }

  async listDeviceWorkspaces(jwt, orgId, signal, clientId = "") {
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/devices`, {
      method: "GET",
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray(body.items) ? body.items : [];
    return list.flatMap((item) => {
      if (!item || typeof item !== "object")
        return [];
      const id = typeof item.id === "string" ? item.id : "";
      if (!id)
        return [];
      const workspaces = Array.isArray(item.workspaces) ? item.workspaces.flatMap((workspace) => {
        if (!workspace || typeof workspace !== "object" || typeof workspace.root !== "string" || !workspace.root)
          return [];
        const repos = Array.isArray(workspace.repos) ? workspace.repos.filter((repo) => typeof repo === "string" && repo) : [];
        return [{ root: workspace.root, repos }];
      }) : [];
      return [{
        id,
        name: typeof item.name === "string" ? item.name : "",
        connected: item.connected === true,
        workspaces
      }];
    });
  }

  async renameDevice(jwt, orgId, deviceId, name, signal, clientId = "") {
    await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
  }

  async startDeviceCode(jwt, input, signal, clientId = "") {
    const body = await this.json(jwt, "/devices/code", {
      method: "POST",
      body: JSON.stringify({
        hostname: input.hostname || os.hostname(),
        os: input.os || deviceOs(),
        arch: input.arch || deviceArch()
      }),
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const record = body;
    const userCode = String(record.userCode ?? "").trim();
    const deviceCode = String(record.deviceCode ?? "").trim();
    if (!userCode || !deviceCode) {
      throw new CapyError("upstream_error", "Capy 设备码接口没有返回 userCode/deviceCode");
    }
    return {
      userCode,
      deviceCode,
      verificationUrl: typeof record.verificationUrl === "string" ? record.verificationUrl : "",
      expiresInSeconds: Number(record.expiresInSeconds) || 300,
      pollIntervalSeconds: Math.max(1, Number(record.pollIntervalSeconds) || 5)
    };
  }

  async approveDeviceCode(jwt, orgId, userCode, name, signal, clientId = "") {
    await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/devices/code/approve`, {
      method: "POST",
      body: JSON.stringify({ userCode, name }),
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
  }

  async pollDeviceCode(jwt, deviceCode, signal, clientId = "") {
    const body = await this.json(jwt, "/devices/code/poll", {
      method: "POST",
      body: JSON.stringify({ deviceCode }),
      ...signal ? { signal } : {}
    }, {}, undefined, clientId);
    const record = body;
    const status = String(record.status ?? "");
    if (status === "pending" || status === "slow_down")
      return { status };
    if (status === "denied" || status === "expired")
      return { status };
    if (status === "approved") {
      const enrolled = record.enrolled;
      if (!enrolled || typeof enrolled !== "object" || Array.isArray(enrolled)) {
        throw new CapyError("upstream_error", "Capy 设备码批准了，但没有 enrolled");
      }
      const e = enrolled;
      const device = e.device;
      const deviceId = device && typeof device === "object" && !Array.isArray(device) ? String(device.id ?? "") : "";
      const token = String(e.token ?? "").trim();
      if (!deviceId || !token.startsWith("capyd_")) {
        throw new CapyError("upstream_error", "Capy 设备码批准了，但没有 deviceId/token");
      }
      return {
        status,
        enrolled: {
          orgId: String(e.orgId ?? ""),
          deviceId,
          name: device && typeof device === "object" && !Array.isArray(device) ? String(device.name ?? "") : "",
          token
        }
      };
    }
    return { status: "pending" };
  }

  async createJam(jwt, orgId, input, signal, clientId = "") {
    const workspace = input.workspace && typeof input.workspace === "object" && !Array.isArray(input.workspace)
      ? input.workspace
      : { kind: "worktree" };
    const payload = {
      jamId: input.jamId,
      requestId: input.requestId,
      ...input.title ? { title: input.title } : {},
      message: input.message,
      ...input.files && input.files.length > 0 ? { files: input.files } : {},
      clientKey: input.clientKey ?? input.requestId,
      ...input.mentions && input.mentions.length > 0 ? { mentions: input.mentions } : {},
      model: {
        modelId: input.modelId,
        ...input.reasoningMode ? { reasoningMode: input.reasoningMode } : {},
        ...input.modes && Object.keys(input.modes).length > 0 ? { modes: input.modes } : {}
      },
      ...input.machineSize ? { machineSize: input.machineSize } : {},
      ...input.promptVariant ? { promptVariant: input.promptVariant } : {},
      ...input.deviceId ? { device: { deviceId: input.deviceId, workspace } } : {},
      ...input.dock ? { dock: input.dock } : {},
      ...input.cloud === true ? { cloud: true } : {},
      ...input.branches ? { branches: input.branches } : {},
      ...input.environmentVariables ? { environmentVariables: input.environmentVariables } : {},
      ...input.slackChannelId ? { slackChannelId: input.slackChannelId } : {},
      ...input.personal === true ? { personal: true } : {},
      ...input.memberIds && input.memberIds.length > 0 ? { memberIds: input.memberIds } : {}
    };
    const path = input.projectId
      ? `/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(input.projectId)}/jams`
      : `/orgs/${encodeURIComponent(orgId)}/jams`;
    const body = await this.json(jwt, path, {
      method: "POST",
      body: JSON.stringify(payload),
      ...signal ? { signal } : {}
    }, {}, { maxRetries: MAX_429_RETRIES }, clientId);
    const record = body;
    const id = String(record.id ?? "").trim();
    if (!id)
      throw new CapyError("upstream_error", "Capy 创建线程没有返回 id");
    const machine = record.primaryMachine;
    if (!machine || typeof machine !== "object" || Array.isArray(machine)) {
      throw new CapyError("upstream_error", "Capy 创建线程没有返回 primaryMachine");
    }
    const kind = String(machine.kind ?? "");
    if (kind !== "device" && kind !== "cloud") {
      throw new CapyError("upstream_error", `Capy 创建线程返回了未知的 primaryMachine kind：${kind || "（空）"}`);
    }
    return {
      id,
      primaryMachine: {
        kind,
        ...machine && typeof machine === "object" && !Array.isArray(machine) && typeof machine.name === "string" ? { name: String(machine.name) } : {}
      },
      ...record.ask === null || record.ask && typeof record.ask === "object" ? { ask: record.ask } : {},
      ...record.modelDefault && typeof record.modelDefault === "object" ? { modelDefault: record.modelDefault } : {}
    };
  }

  async sendMessage(jwt, orgId, jamId, input, signal, clientId = "") {
    const payload = {
      text: input.text,
      mentions: input.mentions && input.mentions.length > 0 ? input.mentions : [],
      model: input.modelId ? {
        modelId: input.modelId,
        ...input.reasoningMode ? { reasoningMode: input.reasoningMode } : {},
        ...input.modes && Object.keys(input.modes).length > 0 ? { modes: input.modes } : {}
      } : null,
      delivery: input.delivery ?? "queue",
      files: input.files && input.files.length > 0 ? input.files : null,
      clientKey: input.clientKey || randomUUID(),
      editOf: null,
      switchTo: null,
      retryOf: null
    };
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/message`, {
      method: "POST",
      body: JSON.stringify(payload),
      ...signal ? { signal } : {}
    }, {}, { maxRetries: MAX_429_RETRIES }, clientId);
    const record = body;
    return {
      id: typeof record.id === "string" ? record.id : "",
      deduped: record.deduped === true
    };
  }

  async getJam(jwt, orgId, jamId, signal, clientId = "") {
    const { body, text } = await this.request(jwt, `/orgs/${encodeURIComponent(orgId)}/jams/by-id`, {
      method: "POST",
      body: JSON.stringify({ shapes: { detail: [jamId] } }),
      ...signal ? { signal } : {}
    }, { accept: "application/x-ndjson" }, { maxRetries: MAX_429_RETRIES }, clientId, true);
    const frames = framesFromByIdResponse(body, text);
    let missing = false;
    for (const frame of frames) {
      const shape = typeof frame.shape === "string" ? frame.shape : "";
      if (shape && shape !== "detail")
        continue;
      if (frame.type === "error")
        throw frameError(frame);
      const records = Array.isArray(frame.records) ? frame.records : [];
      for (const record of records) {
        if (!record || typeof record !== "object" || Array.isArray(record))
          continue;
        if (typeof record.id === "string" && record.id && record.id !== jamId)
          continue;
        const servedModelId = typeof record.servedModel === "string"
          ? record.servedModel.trim()
          : record.servedModel && typeof record.servedModel === "object" && !Array.isArray(record.servedModel) && typeof record.servedModel.modelId === "string"
            ? record.servedModel.modelId.trim()
            : "";
        return {
          id: String(record.id ?? jamId),
          status: String(record.status ?? ""),
          ...typeof record.runStatus === "string" ? { runStatus: record.runStatus } : {},
          ...record.ask === null || record.ask && typeof record.ask === "object" ? { ask: record.ask } : {},
          ...servedModelId ? { servedModelId } : {}
        };
      }
      if (Array.isArray(frame.missing) && frame.missing.includes(jamId))
        missing = true;
    }
    if (missing)
      throw new CapyError("upstream_error", "Capy 线程不存在或无权访问", { status: 502, detail: "missing" });
    throw new CapyError("upstream_error", "Capy 线程详情响应为空", { status: 502, detail: "empty" });
  }

  async getJamEvents(jwt, orgId, jamId, signal, clientId = "") {
    const body = await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/events?limit=500`, {
      method: "GET",
      ...signal ? { signal } : {}
    }, {}, { maxRetries: MAX_429_RETRIES }, clientId, true);
    const record = body;
    const items = Array.isArray(record.items) ? record.items : [];
    return items.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return [];
      const value = item;
      const id = typeof value.id === "string" ? value.id : "";
      const kind = typeof value.kind === "string" ? value.kind : "";
      if (!id || !kind)
        return [];
      const payload = value.payload && typeof value.payload === "object" && !Array.isArray(value.payload) ? value.payload : {};
      return [{
        id,
        kind,
        ...typeof value.state === "string" ? { state: value.state } : {},
        payload: {
          ...typeof payload.code === "string" ? { code: payload.code } : {},
          ...typeof payload.message === "string" ? { message: payload.message } : {},
          ...typeof payload.retryable === "boolean" ? { retryable: payload.retryable } : {}
        }
      }];
    });
  }

  async interruptJam(jwt, orgId, jamId, signal, clientId = "") {
    await this.json(jwt, `/orgs/${encodeURIComponent(orgId)}/jams/${encodeURIComponent(jamId)}/interrupt`, {
      method: "POST",
      body: "{}",
      ...signal ? { signal } : {}
    }, {}, { maxRetries: MAX_429_RETRIES }, clientId);
  }

  async request(jwt, route, init, extraHeaders = {}, retry, clientId = "", store = false) {
    const version = await this.versionProbe.currentVersion();
    const userAgent = desktopUserAgent(version);
    const bodyHeaders = {
      ...init.body !== undefined ? { "content-type": "application/json" } : {},
      ...extraHeaders
    };
    const headers = store
      ? storeHeaders(jwt, bodyHeaders, userAgent)
      : clientHeaders(jwt, clientId, bodyHeaders, userAgent);
    const result = await requestJson(this.fetchImpl, `${CAPY_APP}${route}`, {
      ...init,
      headers
    }, 30000, retry);
    if (!result.response.ok)
      throw mapUpstream(result.response.status, result.body, result.text.slice(0, 300));
    return result;
  }

  async json(jwt, route, init, extraHeaders = {}, retry, clientId = "", store = false) {
    return (await this.request(jwt, route, init, extraHeaders, retry, clientId, store)).body;
  }
}

function parseNdjsonFrames(text) {
  const frames = [];
  for (const line of String(text ?? "").split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed)
      continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value))
        frames.push(value);
    } catch {}
  }
  return frames;
}

function framesFromByIdResponse(body, text) {
  if (Array.isArray(body))
    return body.filter((item) => item && typeof item === "object" && !Array.isArray(item));
  if (body && typeof body === "object") {
    if (Array.isArray(body.frames))
      return body.frames.filter((item) => item && typeof item === "object" && !Array.isArray(item));
    if (typeof body.shape === "string" || typeof body.type === "string" || Array.isArray(body.records) || Array.isArray(body.missing))
      return [body];
    if (typeof body.id === "string" || typeof body.status === "string")
      return [{ shape: "detail", type: "records", records: [body], missing: [] }];
  }
  return parseNdjsonFrames(text);
}

function frameStatus(code) {
  const text = String(code ?? "");
  if (/AccountSuspended/iu.test(text))
    return 403;
  if (/Unauthorized|SessionExpired|Authentication/iu.test(text))
    return 401;
  if (/PaidFeatureUnavailable|Quota/iu.test(text))
    return 402;
  if (/Forbidden|RegionUnsupported/iu.test(text))
    return 403;
  if (/RateLimited|RateLimit/iu.test(text))
    return 429;
  if (/ModelNotFound/iu.test(text))
    return 404;
  if (/NotFound/iu.test(text))
    return 404;
  if (/InvalidArgument|InvalidRequest|ModelSelection|AuditFailed/iu.test(text))
    return 400;
  if (/Conflict/iu.test(text))
    return 409;
  if (/StreamUnavailable|Unavailable|Overloaded/iu.test(text))
    return 503;
  if (/Internal|ServerError/iu.test(text))
    return 500;
  return 0;
}

function frameError(frame) {
  const code = typeof frame.code === "string" ? frame.code : "";
  const message = typeof frame.message === "string" && frame.message.trim()
    ? frame.message.trim()
    : `Capy 线程详情返回错误：${code || "unknown"}`;
  const status = frameStatus(code);
  if (status === 0) {
    return new CapyError("upstream_error", message, {
      status: 502,
      detail: code,
      ...frame.retryable === true ? { retryable: true } : {}
    });
  }
  const error = mapUpstream(status, { _tag: code, code, message }, message);
  if (frame.retryable === true && !error.retryable)
    return new CapyError(error.kind, error.message, { status: error.status, retryable: true, detail: error.detail });
  return error;
}
