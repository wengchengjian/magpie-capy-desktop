import { accountKey } from "../domain/account.mjs";
import { describeModel } from "../domain/model.mjs";
import { CapyError, isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";
const DEFAULT_TTL_MS = 10 * 60000;

export class CatalogUseCase {
  options;
  constructor(options) {
    this.options = options;
  }
  async load(apiKey, signal, session) {
    const scope = session?.orgId ? `${accountKey(session)}:${session.orgId}` : "";
    const cacheKey = `catalog:${await keyHash(scope ? `${apiKey}:${scope}` : apiKey)}`;
    const hit = this.options.cache?.get(cacheKey);
    if (hit)
      return hit;
    const snapshot = await this.loadSnapshot(apiKey, signal, session);
    this.options.cache?.set(cacheKey, snapshot, this.options.cacheTtlMs ?? DEFAULT_TTL_MS);
    return snapshot;
  }
  async loadDesktopItems(session, signal) {
    if (!session?.clerk || !session?.orgId || typeof this.options.appPort?.listModels !== "function")
      return null;
    try {
      const jwt = typeof this.options.getJwt === "function"
        ? await this.options.getJwt(session, signal)
        : await this.options.appPort.sessionJwt(session.clerk, signal);
      const desktop = await this.options.appPort.listModels(jwt, session.orgId, signal, session.clientId);
      if (Array.isArray(desktop?.items) && desktop.items.length > 0)
        return desktop.items;
    } catch {
      return null;
    }
    return null;
  }
  async loadSnapshot(apiKey, signal, session) {
    const desktopItems = await this.loadDesktopItems(session, signal);
    if (desktopItems) {
      return {
        models: this.describe(desktopItems)
      };
    }
    try {
      const live = await this.options.publicPort.listModels(apiKey, signal);
      return {
        models: this.describe(live.items),
        ...live.default ? { default: live.default } : {}
      };
    } catch (error) {
      if (isAuthError(error))
        throw error;
      if (this.options.fallback.length === 0) {
        throw new CapyError("upstream_unavailable", "Capy 模型目录不可用", { cause: error });
      }
      return {
        models: this.describe(this.options.fallback)
      };
    }
  }
  describe(raw) {
    return raw.map((item) => describeModel(item, { toolsEnabled: this.options.toolsEnabled }));
  }
}
