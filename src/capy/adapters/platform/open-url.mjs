import { spawn } from "node:child_process";

const SAFE_JAM_ID = /^[A-Za-z0-9_-]+$/u;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_TRACKED_JAMS = 64;

export function createThreadOpener({ isEnabled, clock, logger, spawnImpl = spawn, platform = process.platform, cooldownMs = DEFAULT_COOLDOWN_MS } = {}) {
  const openedAt = new Map();
  return ({ jamId, url } = {}) => {
    if (!isEnabled?.() || !jamId || !url || !SAFE_JAM_ID.test(jamId))
      return false;
    const now = clock?.now?.() ?? Date.now();
    const last = openedAt.get(jamId);
    if (last !== undefined && now - last < cooldownMs)
      return false;
    openedAt.delete(jamId);
    openedAt.set(jamId, now);
    while (openedAt.size > MAX_TRACKED_JAMS) {
      const oldest = openedAt.keys().next().value;
      if (oldest === undefined)
        break;
      openedAt.delete(oldest);
    }
    try {
      const child = platform === "win32"
        ? spawnImpl("cmd.exe", ["/c", "start", "", url], { windowsHide: true, stdio: "ignore", detached: true })
        : platform === "darwin"
          ? spawnImpl("open", [url], { stdio: "ignore", detached: true })
          : spawnImpl("xdg-open", [url], { stdio: "ignore", detached: true });
      child?.on?.("error", (error) => {
        logger?.warn?.("自动打开 Capy 线程网页失败", {
          jamId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
      child?.unref?.();
      logger?.event?.("ads_thread_opened", { jamId, url });
      return true;
    } catch (error) {
      logger?.warn?.("自动打开 Capy 线程网页失败", {
        jamId,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
}
