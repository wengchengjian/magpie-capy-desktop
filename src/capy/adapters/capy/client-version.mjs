export const CAPY_DOWNLOAD_URL = "https://capy.ai/download";
export const FALLBACK_DESKTOP_VERSION = "0.14.1";
export const DESKTOP_CHROME_VERSION = "156.0.8078.100";
export const DESKTOP_ELECTRON_VERSION = "45.3.3";
export const DEVICE_OS = ["win32", "darwin"].includes(process.platform) ? process.platform : "linux";
export const DEVICE_ARCH = process.arch === "arm64" ? "arm64" : "x86_64";
// Chromium 在 Apple Silicon 上也使用固定的 macOS UA，设备注册单独报告实际架构。
const platform = {
  win32: { name: "Windows", ua: "Windows NT 10.0; Win64; x64" },
  darwin: { name: "macOS", ua: "Macintosh; Intel Mac OS X 10_15_7" },
  linux: { name: "Linux", ua: DEVICE_ARCH === "arm64" ? "X11; Linux aarch64" : "X11; Linux x86_64" }
}[DEVICE_OS];
export const SEC_CH_UA_PLATFORM = JSON.stringify(platform.name);
export const UA = desktopUserAgent(FALLBACK_DESKTOP_VERSION);
export const DEFAULT_VERSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_VERSION_TIMEOUT_MS = 1500;
export const VERSION_FAILURE_TTL_MS = 5 * 60 * 1000;
const VERSION_RE = /Version\s+(\d+\.\d+\.\d+)/;

export function parseDesktopVersion(html) {
  const match = VERSION_RE.exec(html);
  const version = match?.[1];
  return version ? version : null;
}

export function desktopUserAgent(version) {
  return `Mozilla/5.0 (${platform.ua}) AppleWebKit/537.36 (KHTML, like Gecko) Capy/${version} Chrome/${DESKTOP_CHROME_VERSION} Electron/${DESKTOP_ELECTRON_VERSION} Safari/537.36`;
}

export function desktopSecChUa() {
  const major = DESKTOP_CHROME_VERSION.split(".")[0] ?? "";
  return `"Not:A-Brand";v="8", "Chromium";v="${major}"`;
}

export function createDesktopVersionProbe(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const downloadUrl = options.downloadUrl ?? CAPY_DOWNLOAD_URL;
  const ttlMs = options.ttlMs ?? DEFAULT_VERSION_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let cached = null;
  let inFlight = null;
  let negativeUntil = 0;
  let warned = false;

  function fallbackVersion() {
    return cached?.version ?? FALLBACK_DESKTOP_VERSION;
  }

  function noteFailure(reason) {
    negativeUntil = now() + VERSION_FAILURE_TTL_MS;
    if (warned)
      return;
    warned = true;
    try {
      options.onWarn?.(`Capy 桌面版本探测失败，回退 ${fallbackVersion()}：${reason}`);
    } catch {}
  }

  async function probe() {
    const controller = new AbortController;
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new DOMException("Timed out", "TimeoutError"));
      }, Math.max(1, timeoutMs));
    });
    try {
      const response = await Promise.race([
        fetchImpl(downloadUrl, {
          signal: controller.signal,
          headers: { "user-agent": UA }
        }),
        timeout
      ]);
      if (!response.ok) {
        noteFailure(`HTTP ${response.status}`);
        return fallbackVersion();
      }
      const html = await response.text();
      const version = parseDesktopVersion(html);
      if (!version) {
        noteFailure("下载页没有版本号");
        return fallbackVersion();
      }
      cached = { version, atMs: now() };
      negativeUntil = 0;
      return version;
    } catch (error) {
      noteFailure(error instanceof Error ? error.message : String(error));
      return fallbackVersion();
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return {
    async currentVersion() {
      if (cached && now() - cached.atMs < ttlMs)
        return cached.version;
      if (now() < negativeUntil)
        return fallbackVersion();
      if (!inFlight) {
        inFlight = probe()
          .catch(() => fallbackVersion())
          .finally(() => {
            inFlight = null;
          });
      }
      return fallbackVersion();
    }
  };
}
