import os from "node:os";
import { accountKey } from "../domain/account.mjs";
import { detectGitRepo, isLocalWorkspaceRoot, matchProject, matchWorkspaceRoot, normalizePathForMatch } from "../domain/workspace.mjs";
import { SharedInflight } from "./shared-inflight.mjs";

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 128;

export class WorkspaceResolver {
  app;
  clock;
  cache = new Map;
  inflight = new SharedInflight();
  constructor(options) {
    this.app = options.app;
    this.clock = options.clock;
  }
  now() {
    return this.clock?.now?.() ?? Date.now();
  }
  remember(key, value) {
    this.cache.delete(key);
    while (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined)
        break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, value);
  }
  async load(session, jwt, signal) {
    const key = accountKey(session);
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > this.now())
      return hit;
    return await this.inflight.run(key, async (sharedSignal) => {
      const current = this.cache.get(key);
      const now = this.now();
      if (current && current.expiresAt > now)
        return current;
      const [projects, devices] = await Promise.all([
        typeof this.app.listProjects === "function"
          ? this.app.listProjects(jwt, session.orgId, sharedSignal, session.clientId).catch(() => null)
          : Promise.resolve(null),
        typeof this.app.listDeviceWorkspaces === "function"
          ? this.app.listDeviceWorkspaces(jwt, session.orgId, sharedSignal, session.clientId).catch(() => null)
          : Promise.resolve(null),
      ]);
      const failed = projects === null && devices === null;
      const value = {
        expiresAt: this.now() + (failed ? 5000 : CACHE_TTL_MS),
        projects: projects ?? current?.projects ?? [],
        devices: devices ?? current?.devices ?? [],
      };
      this.remember(key, value);
      return value;
    }, signal);
  }
  async resolve(session, jwt, workDir, signal, options = {}) {
    if (typeof workDir !== "string" || !workDir.trim())
      return undefined;
    const { projects, devices } = await this.load(session, jwt, signal);
    const candidates = [];
    for (const device of devices) {
      for (const workspace of device.workspaces ?? []) {
        candidates.push({
          deviceId: device.id,
          name: device.name ?? "",
          connected: device.connected === true,
          root: workspace.root,
          repos: workspace.repos ?? [],
        });
      }
    }
    const matched = matchWorkspaceRoot(workDir, candidates);
    if (!matched)
      return undefined;
    const rootKey = normalizePathForMatch(matched.root);
    const headlessId = options.headlessDeviceId ?? "";
    const localHost = os.hostname().toLowerCase().split(".")[0];
    const preferred = candidates
      .filter((candidate) => normalizePathForMatch(candidate.root) === rootKey)
      .sort((a, b) => {
        const aLocal = a.name.toLowerCase().split(".")[0] === localHost;
        const bLocal = b.name.toLowerCase().split(".")[0] === localHost;
        if (aLocal !== bLocal)
          return aLocal ? -1 : 1;
        const aExternal = a.deviceId !== headlessId && a.connected;
        const bExternal = b.deviceId !== headlessId && b.connected;
        if (aExternal !== bExternal)
          return aExternal ? -1 : 1;
        if (a.connected !== b.connected)
          return a.connected ? -1 : 1;
        return 0;
      })[0];
    if (!preferred.connected && !isLocalWorkspaceRoot(preferred.root))
      return undefined;
    const repos = preferred.repos.length > 0 ? preferred.repos : [detectGitRepo(preferred.root)].filter(Boolean);
    const project = matchProject(projects, repos, preferred.root);
    if (!project)
      return undefined;
    return {
      projectId: project.id,
      deviceId: preferred.connected ? preferred.deviceId : undefined,
      workspace: { kind: "linked", root: preferred.root },
    };
  }
  clear() {
    this.cache.clear();
  }
}
