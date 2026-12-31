import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson, removeJson, writeJson } from "../../../store.mjs";
import { accountKey } from "../../domain/account.mjs";
import { CapyError, accountSuspendedError, isAccountSuspended } from "../../domain/errors.mjs";
import { SharedInflight } from "../../application/shared-inflight.mjs";
import { detectGitRepo, isLocalWorkspaceRoot, isPathInside, normalizePathForMatch, normalizeWorkspace } from "../../domain/workspace.mjs";
import { dpapiProtect, dpapiUnprotect } from "../platform/dpapi.mjs";
import { ulid } from "../platform/ulid.mjs";
import { desktopUserAgent, DEVICE_ARCH, DEVICE_OS, FALLBACK_DESKTOP_VERSION } from "./client-version.mjs";
import { CONTRACT_VERSION, DEVICE_TUNNEL } from "./endpoints.mjs";
import { machineCapabilityOf, refusalFor, shouldWarnFull } from "./machine-capability.mjs";
import { JamRootRegistry, confine, jamIdOf, resolveMachineRoot } from "./machine-path.mjs";
const HEADLESS_NAME = "magpie-headless";
const READY_TIMEOUT_MS = 15000;
const CONNECT_POLL_MS = 400;
const STATE_VERSION = 1;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_STREAMS = 16;
const STREAM_IDLE_TIMEOUT_MS = 60000;
const BASH_OUTPUT_LIMIT = 4 * 1024 * 1024;
const AUDIT_COMMAND_LIMIT = 200;
const PING_INTERVAL_MS = 10000;
const PONG_TIMEOUT_MS = 10000;
const RECONNECT_BASE_DELAY_MS = 1000;
const MAX_AUTO_RECONNECT_ATTEMPTS = 3;
const SUSPENDED_BACKOFF_MS = 60000;
export function newInstallId() {
  return `inst_${randomUUID().replaceAll("-", "")}`;
}
const HARDWARE_INVALID = new Set([
  "",
  "none",
  "n/a",
  "na",
  "invalid",
  "default string",
  "not specified",
  "not applicable",
  "system product name",
  "system manufacturer",
  "system version",
  "to be filled by o.e.m.",
  "to be filled by oem",
  "o.e.m.",
  "oem",
  "unknown"
]);
const HARDWARE_CLOUD_VENDORS = [
  "amazon ec2",
  "google",
  "digitalocean",
  "hetzner",
  "linode",
  "akamai",
  "vultr",
  "oracle cloud",
  "alibaba cloud",
  "scaleway",
  "ovh"
];
const HARDWARE_LAPTOP_CHASSIS = new Set([8, 9, 10, 11, 12, 14, 30, 31, 32]);
const HARDWARE_DESKTOP_CHASSIS = new Set([3, 4, 5, 6, 7, 13, 15, 16, 24, 34, 35, 36]);
const HARDWARE_SERVER_CHASSIS = new Set([17, 23, 25, 28, 29]);
const WINDOWS_HARDWARE_SCRIPT = [
  "$cs = Get-CimInstance Win32_ComputerSystem",
  "$csp = Get-CimInstance Win32_ComputerSystemProduct",
  "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1",
  "$enc = Get-CimInstance Win32_SystemEnclosure | Select-Object -First 1",
  "$os = Get-CimInstance Win32_OperatingSystem",
  "[pscustomobject]@{ vendor = $cs.Manufacturer; model = $cs.Model; version = $csp.Version; pcSystemType = $cs.PCSystemType; chassis = @($enc.ChassisTypes); chip = $cpu.Name; osName = $os.Caption; osVersion = $os.Version } | ConvertTo-Json -Compress"
].join("; ");
let windowsHardwareProbePromise = null;

function hardwareText(value) {
  const text = String(value ?? "")
    .replace(/[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text || HARDWARE_INVALID.has(text.toLowerCase()))
    return "";
  return text.slice(0, 128);
}
export function hardwareInfo() {
  const cpus = os.cpus();
  const chip = hardwareText(cpus[0]?.model);
  const cpuCores = cpus.length > 0 ? cpus.length : undefined;
  const memoryBytes = os.totalmem() > 0 ? os.totalmem() : undefined;
  const osName = hardwareText(os.version() || os.type());
  const osVersion = hardwareText(os.release());
  return {
    ...chip ? { chip } : {},
    ...cpuCores ? { cpuCores } : {},
    ...memoryBytes ? { memoryBytes } : {},
    ...osName ? { osName } : {},
    ...osVersion ? { osVersion } : {}
  };
}
function windowsPowerShellPath() {
  const root = String(process.env.SystemRoot ?? process.env.WINDIR ?? "").trim();
  if (root && /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(root))
    return path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return "powershell.exe";
}
function runWindowsHardwareProbe() {
  return new Promise((resolve) => {
    try {
      execFile(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_HARDWARE_SCRIPT], {
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 1 << 20,
        encoding: "utf8"
      }, (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout ?? "").trim());
          resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}
function hardwareNumbers(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => Number(item)).filter((item) => Number.isFinite(item));
}
function windowsFormFactor(vendor, chassis, pcSystemType) {
  if (HARDWARE_CLOUD_VENDORS.some((prefix) => vendor.toLowerCase().startsWith(prefix)))
    return "cloud";
  if (chassis.some((code) => HARDWARE_SERVER_CHASSIS.has(code)))
    return "server";
  if (chassis.some((code) => HARDWARE_LAPTOP_CHASSIS.has(code)))
    return "laptop";
  if (chassis.some((code) => HARDWARE_DESKTOP_CHASSIS.has(code)))
    return "desktop";
  if (pcSystemType === 2 || pcSystemType === 8)
    return "laptop";
  if (pcSystemType === 4 || pcSystemType === 5 || pcSystemType === 7)
    return "server";
  if (pcSystemType === 1 || pcSystemType === 3)
    return "desktop";
  return "";
}
function mergeWindowsHardware(base, probe) {
  const vendor = hardwareText(probe.vendor);
  const rawModel = hardwareText(probe.model);
  const version = hardwareText(probe.version);
  const lenovoModel = vendor.toLowerCase() === "lenovo" ? version : "";
  const model = lenovoModel || rawModel;
  const modelIdentifier = lenovoModel ? rawModel : "";
  const formFactor = windowsFormFactor(vendor, hardwareNumbers(probe.chassis), Number(probe.pcSystemType));
  const chip = hardwareText(probe.chip) || base.chip || "";
  const osName = hardwareText(probe.osName) || base.osName || "";
  const osVersion = hardwareText(probe.osVersion) || base.osVersion || "";
  return {
    ...formFactor ? { formFactor } : {},
    ...vendor ? { vendor } : {},
    ...model ? { model } : {},
    ...modelIdentifier ? { modelIdentifier } : {},
    ...chip ? { chip } : {},
    ...base.cpuCores ? { cpuCores: base.cpuCores } : {},
    ...base.memoryBytes ? { memoryBytes: base.memoryBytes } : {},
    ...osName ? { osName } : {},
    ...osVersion ? { osVersion } : {}
  };
}
export async function probeHardware(options = {}) {
  const base = hardwareInfo();
  const platform = options.platform ?? process.platform;
  if (platform !== "win32")
    return base;
  let probe = options.probe;
  if (probe === undefined) {
    if (!windowsHardwareProbePromise) {
      windowsHardwareProbePromise = runWindowsHardwareProbe().then((result) => {
        if (!result)
          windowsHardwareProbePromise = null;
        return result;
      }).catch(() => {
        windowsHardwareProbePromise = null;
        return null;
      });
    }
    probe = await windowsHardwareProbePromise;
  }
  return probe && typeof probe === "object" && !Array.isArray(probe) ? mergeWindowsHardware(base, probe) : base;
}
export function defaultDeviceName() {
  const override = String(process.env.MAGPIE_CAPY_DEVICE_NAME ?? "").trim();
  if (override)
    return override.slice(0, 80);
  let host = "";
  try {
    host = os.hostname();
  } catch {}
  let user = "";
  try {
    user = os.userInfo().username;
  } catch {}
  if (!user)
    user = String(process.env.USERNAME ?? process.env.USER ?? "").trim();
  const raw = host || user || "capy-headless";
  return raw.replace(/[^A-Za-z0-9._@-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80) || "capy-headless";
}
export function resolveWorktreeBase(explicit) {
  const raw = explicit?.trim() || process.env.MAGPIE_CAPY_WORKTREE_BASE?.trim() || "";
  if (!raw)
    return path.join(os.homedir(), ".capy", "worktrees");
  if (raw.startsWith("~/"))
    return path.join(os.homedir(), raw.slice(2));
  return raw;
}
function linkedWorkspaces(workspace) {
  if (!workspace || workspace.kind !== "linked")
    return [];
  const entries = new Map();
  const add = (rawRoot, repo) => {
    const root = path.resolve(rawRoot);
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    let entry = entries.get(key);
    if (!entry) {
      entry = { root, repos: [] };
      entries.set(key, entry);
    }
    if (repo && !entry.repos.includes(repo))
      entry.repos.push(repo);
  };
  add(workspace.root);
  if (workspace.roots) {
    for (const [repo, root] of Object.entries(workspace.roots))
      add(root, repo);
  }
  return [...entries.values()].map(({ root, repos }) => {
    const missing = !fs.existsSync(root);
    if (repos.length === 0 && !missing) {
      const detected = detectGitRepo(root);
      if (detected)
        repos.push(detected);
    }
    return {
      root,
      repos,
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing
    };
  });
}
export function stateDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const override = String(env.MAGPIE_CAPY_STATE_DIR ?? "").trim();
  if (override)
    return paths.resolve(override);
  let base;
  if (platform === "win32") {
    base = paths.isAbsolute(env.LOCALAPPDATA || "") ? env.LOCALAPPDATA : paths.join(home, "AppData", "Local");
  } else if (platform === "darwin") {
    base = paths.join(home, "Library", "Application Support");
  } else {
    base = paths.isAbsolute(env.XDG_STATE_HOME || "") ? env.XDG_STATE_HOME : paths.join(home, ".local", "state");
  }
  return paths.join(base, "magpie-capy-desktop");
}

function deviceKeyring() {
  if (process.platform === "win32")
    return undefined;
  // 无桌面会话的 Linux 服务器通常没有 Secret Service。
  if (process.platform === "linux" && !process.env.DBUS_SESSION_BUS_ADDRESS) {
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (!runtime || !fs.existsSync(path.join(runtime, "bus")))
      return undefined;
  }
  return globalThis.Bun?.secrets;
}

export class FileSecretStore {
  constructor(baseDir = stateDir(), { onWarn, secrets = deviceKeyring() } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.onWarn = onWarn;
    this.secrets = secrets;
    this.warnedPlaintext = false;
  }
  async keyring(method, account, value) {
    const name = sha256OfText(this.baseDir + "\0" + account);
    try {
      return await this.secrets[method]({ service: "magpie-capy-desktop", name, ...value !== undefined ? { value } : {} });
    } catch {
      // 锁定与条目不存在必须区分，避免重新配对或把令牌改写成明文。
      throw new CapyError("upstream_unavailable", "无法访问 Capy 设备密钥库，请解锁 macOS 钥匙串或检查 Linux Secret Service 后重试");
    }
  }
  async load(account) {
    const stored = this.secrets ? await this.keyring("get", account) : undefined;
    try {
      const doc = this.secrets ? JSON.parse(stored) : readJson(this.fileOf(account));
      if (doc?.version !== STATE_VERSION)
        return null;
      const orgId = String(doc.orgId ?? "");
      const deviceId = String(doc.deviceId ?? "");
      const name = String(doc.name ?? HEADLESS_NAME);
      const installId = typeof doc.installId === "string" ? doc.installId.trim() : "";
      const token = this.secrets || process.platform !== "win32"
        ? doc.token
        : (await dpapiUnprotect(Buffer.from(doc.tokenCiphertext, "base64"))).toString("utf8");
      if (!orgId || !deviceId || typeof token !== "string" || !token.startsWith("capyd_"))
        return null;
      return { orgId, deviceId, name, token, ...installId ? { installId } : {} };
    } catch {
      return null;
    }
  }
  async save(account, { orgId, deviceId, name, installId, token }) {
    const doc = { version: STATE_VERSION, orgId, deviceId, name, installId };
    if (this.secrets) {
      // 配对信息与令牌一次替换，避免文件和密钥库分两步写入时串号。
      await this.keyring("set", account, JSON.stringify({ ...doc, token }));
      return;
    }
    const file = this.fileOf(account);
    if (process.platform === "win32") {
      doc.tokenCiphertext = await dpapiProtect(token);
    } else {
      fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.baseDir, 0o700);
      doc.token = token;
    }
    if (!writeJson(file, doc))
      throw new CapyError("internal_error", "无法保存 Capy 设备状态，请检查状态目录的写入权限");
    if (process.platform !== "win32" && !this.warnedPlaintext) {
      this.warnedPlaintext = true;
      this.onWarn?.("当前运行环境没有系统密钥库，设备令牌以明文保存在状态目录（目录 0700、文件 0600）");
    }
  }
  async clear(account) {
    if (this.secrets)
      await this.keyring("delete", account);
    else
      removeJson(this.fileOf(account));
  }
  fileOf(account) {
    const safe = account.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120);
    return path.join(this.baseDir, `headless-${safe}.json`);
  }
}
function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted)
      return String(value);
  }
  return "";
}
function encodeDataFrame(streamId, body) {
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(streamId >>> 0, 0);
  body.copy(frame, 4);
  return frame;
}
function decodeDataFrame(bytes) {
  if (bytes.length < 4)
    return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { streamId: view.getUint32(0), body: bytes.subarray(4) };
}
function ok(result) {
  return { status: "succeeded", result };
}
function fail(code, message) {
  return { status: "failed", error: { code, message } };
}
function fileFailure(error) {
  const code = error?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ENOENT")
    return fail("MachineServer.FileError", `not-found: ${message}`);
  if (code === "EISDIR")
    return fail("MachineServer.FileError", `is-directory: ${message}`);
  if (code === "EACCES" || code === "EPERM")
    return fail("MachineServer.FileError", `permission-denied: ${message}`);
  return fail("MachineServer.FileError", `other: ${message}`);
}
function contextOf(value) {
  if (typeof value === "string") {
    const base = path.resolve(value);
    return { base, root: base };
  }
  const base = path.resolve(value.base);
  const root = path.resolve(value.root || value.base);
  return { ...value, base, root };
}
function sha256OfText(text) {
  return createHash("sha256").update(text).digest("hex");
}
function sha256OfFile(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;; ) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0)
        break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}
const BASH_ENV_ALLOW = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "USERNAME",
  "USERPROFILE",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SystemRoot",
  "SystemDrive",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS"
];
const BASH_ENV_DENY = /(?:key|token|secret|password|passwd|credential|auth|cookie|capy|magpie|proxy|api)/iu;
function bashEnv(source) {
  const env = {};
  for (const name of BASH_ENV_ALLOW) {
    const value = source[name];
    if (typeof value === "string" && value && !BASH_ENV_DENY.test(name))
      env[name] = value;
  }
  return {
    ...env,
    PS1: "",
    NO_COLOR: "1",
    TERM: "dumb",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GH_PAGER: "cat",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
  };
}
function summarizeCommand(command) {
  const text = command.replace(/\s+/gu, " ").trim();
  return text.length > AUDIT_COMMAND_LIMIT ? `${text.slice(0, AUDIT_COMMAND_LIMIT)}…` : text;
}
function killProcessGroup(child, detached) {
  const pid = child.pid;
  if (detached && typeof pid === "number") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
  if (process.platform === "win32" && pid) {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).unref();
    } catch {}
  }
}
async function runBash(params, ctx) {
  const command = String(params.command ?? "");
  if (!command.trim())
    return fail("MachineServer.Bash", "bash command is empty");
  const timeoutSeconds = Math.max(1, Math.min(600, Number(params.timeoutSeconds) || 120));
  const runCwd = path.resolve(ctx.root || ctx.base);
  try {
    fs.mkdirSync(runCwd, { recursive: true, mode: 448 });
  } catch {}
  const shell = String(ctx.shell ?? process.env.MAGPIE_CAPY_BASH ?? "").trim() || "bash";
  const env = bashEnv(ctx.env ?? process.env);
  const startedAt = (ctx.now ?? Date.now)();
  const detached = process.platform !== "win32";
  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let child;
    try {
      child = spawn(shell, ["-c", command], { cwd: runCwd, env, windowsHide: true, detached });
    } catch (error) {
      resolve(fail("MachineServer.Bash", `Failed to start bash: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const append = (current, chunk) => {
      if (current.length >= BASH_OUTPUT_LIMIT)
        return current;
      return current + chunk.toString("utf8").slice(0, BASH_OUTPUT_LIMIT - current.length);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, detached);
    }, timeoutSeconds * 1000);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (error) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      resolve(fail("MachineServer.Bash", `Failed to start bash: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      const exitCode = typeof code === "number" ? code : -1;
      const durationMs = (ctx.now ?? Date.now)() - startedAt;
      try {
        ctx.audit?.({
          handler: "bash",
          command: summarizeCommand(command),
          durationMs,
          exitCode
        });
      } catch {}
      resolve(ok({
        kind: "bash",
        stdout,
        stderr,
        exitCode,
        durationMs,
        timedOut,
        isError: timedOut || exitCode !== 0,
        ...timedOut ? { landingNote: "Command timed out and was stopped." } : {}
      }));
    });
  });
}
function confineOrRefuse(root, raw, options = {}) {
  const confined = confine(root, raw, {
    ...options.mustExist ? { mustExist: true } : {},
    ...options.denySymlinkTarget ? { denySymlinkTarget: true } : {}
  });
  if (confined.ok)
    return { ok: true, real: confined.real };
  const code = confined.reason === "not found" ? "MachineServer.FileError" : "MachineServer.Refused";
  return fail(code, confined.reason);
}
export function writeFileSafely(file, content) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.capy-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 384 });
  try {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) {
        throw Object.assign(new Error("refusing to write through symlink"), { code: "ELOOP" });
      }
    } catch (error) {
      if (error?.code === "ENOENT") {} else {
        throw error;
      }
    }
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
}
function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}
function truncateLine(line, maxChars) {
  const points = Array.from(line);
  return points.length > maxChars ? `${points.slice(0, maxChars).join("")}... (line truncated to ${maxChars} chars)` : line;
}
const HARNESS_HANDLERS = new Set([
  "worktree_ensure",
  "worktree_list",
  "context_scan",
  "workspace_index"
]);
const INTERNAL_WORKTREE_PROBE_PATTERNS = [
  /\bcapy-context-scan-(?:discovery|section)\b/u,
  /\bls\s+-1Ap\b/u,
  /\bgit\s+-C\b[\s\S]*\brev-parse\s+--show-toplevel\b/u,
  /\bgit\s+-C\b[\s\S]*\bls-files\s+-z\s+--cached\s+--others\s+--exclude-standard\b/u
];
const BROKEN_GIT_TOPLEVEL_PROBE = /^\s*git\s+-C\s+['"]?fatal:\s+not a git repository\b[\s\S]*\bls-files\b/iu;

function commandReferencesWorktreeBase(command, worktreeBase) {
  const raw = typeof worktreeBase === "string" ? worktreeBase.trim() : "";
  if (!raw)
    return false;
  const cmdSlash = command.replaceAll("\\", "/");
  const candidates = [...new Set([raw, path.resolve(raw)])]
    .map((value) => value.replaceAll("\\", "/").replace(/\/+$/u, ""))
    .filter(Boolean);
  for (const baseSlash of candidates) {
    if (process.platform === "win32") {
      if (cmdSlash.toLowerCase().includes(baseSlash.toLowerCase()))
        return true;
    } else if (cmdSlash.includes(baseSlash)) {
      return true;
    }
  }
  return false;
}

export function isInternalWorktreeProbe(handler, params, worktreeBase, jamRoot = "", linkedRoots = []) {
  if (handler !== "bash")
    return false;
  const command = typeof params?.command === "string" ? params.command : "";
  if (!command.trim())
    return false;
  if (BROKEN_GIT_TOPLEVEL_PROBE.test(command))
    return true;
  if (!INTERNAL_WORKTREE_PROBE_PATTERNS.some((pattern) => pattern.test(command)))
    return false;
  const normalizedLinked = (Array.isArray(linkedRoots) ? linkedRoots : [])
    .filter((root) => typeof root === "string" && root.trim())
    .map((root) => path.resolve(root));
  if (jamRoot && normalizedLinked.some((linked) => isPathInside(linked, jamRoot)))
    return false;
  if (/\bcapy-context-scan-(?:discovery|section)\b/u.test(command))
    return true;
  return commandReferencesWorktreeBase(command, worktreeBase);
}

export async function machineResult(handler, params, context) {
  const ctx = contextOf(context);
  if (!HARNESS_HANDLERS.has(handler)) {
    const blocked = ctx.nativeToolGuard?.reasonOf?.(ctx.jamId);
    if (blocked)
      return fail("MachineServer.Unavailable", blocked);
  }
  const capability = ctx.capability ?? "files";
  const refusal = refusalFor(handler, capability);
  if (refusal)
    return fail("MachineServer.Unavailable", refusal);
  if (handler === "worktree_ensure") {
    const linkedRoots = (ctx.linkedRoots ?? (ctx.linkedRoot ? [ctx.linkedRoot] : []))
      .filter((root) => typeof root === "string" && root.trim())
      .map((root) => path.resolve(root));
    if (linkedRoots.length > 0) {
      const requested = String(params.root ?? "").trim();
      let chosen = "";
      if (requested) {
        const abs = path.resolve(requested);
        const absKey = normalizePathForMatch(abs);
        chosen = linkedRoots.find((root) => normalizePathForMatch(root) === absKey) ?? "";
        if (!chosen && !isPathInside(ctx.base, abs))
          chosen = linkedRoots.find((root) => isPathInside(root, abs)) ?? "";
      }
      if (!chosen && !requested) {
        const boundKey = ctx.root ? normalizePathForMatch(ctx.root) : "";
        chosen = linkedRoots.find((root) => normalizePathForMatch(root) === boundKey) ?? "";
        if (!chosen && linkedRoots.length === 1)
          chosen = linkedRoots[0];
      }
      if (chosen) {
        let created = false;
        if (!fs.existsSync(chosen)) {
          try {
            fs.mkdirSync(chosen, { recursive: true, mode: 448 });
            created = true;
          } catch (error) {
            return fileFailure(error);
          }
        }
        return ok({ root: chosen, created, checkouts: [] });
      }
    }
    const requested = String(params.root ?? "");
    let root = "";
    let created = false;
    if (requested) {
      const confined = confineOrRefuse(ctx.base, requested);
      if ("status" in confined)
        return confined;
      root = confined.real;
      created = !fs.existsSync(root);
      try {
        fs.mkdirSync(root, { recursive: true, mode: 448 });
      } catch (error) {
        return fileFailure(error);
      }
    }
    return ok({ root, created, checkouts: [] });
  }
  if (handler === "worktree_list") {
    const entries = [];
    try {
      for (const item of fs.readdirSync(ctx.base, { withFileTypes: true })) {
        if (!item.isDirectory())
          continue;
        entries.push({ name: item.name, path: path.join(ctx.base, item.name) });
      }
    } catch (error) {
      return fileFailure(error);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return ok({ kind: "worktree_list", entries });
  }
  if (handler === "context_scan") {
    return ok({
      kind: "context_scan",
      instructions: [],
      skills: [],
      notWorktree: true,
      nested: [],
      rules: [],
      timings: {
        discoveryMs: 0,
        readsMs: 0,
        datingMs: 0
      }
    });
  }
  if (handler === "workspace_index") {
    return ok({
      kind: "workspace_index",
      paths: [],
      truncated: false,
      skills: []
    });
  }
  if (handler === "bash")
    return await runBash(params, ctx);
  if (handler === "read") {
    const confined = confineOrRefuse(ctx.root, params.path);
    if ("status" in confined)
      return confined;
    try {
      const stat = fs.statSync(confined.real);
      if (stat.isDirectory())
        return fail("MachineServer.FileError", `is-directory: ${confined.real}`);
      if (stat.size > MAX_READ_BYTES) {
        return ok({ kind: "too-large", sizeBytes: stat.size, bytes: stat.size, isError: true });
      }
      const text = fs.readFileSync(confined.real, "utf8");
      const offset = Math.max(1, Number(params.offset) || 1);
      const limit = Math.max(1, Math.min(1e4, Number(params.limit) || 2000));
      const maxChars = Math.max(200, Math.min(1e5, Number(params.maxChars) || 20000));
      const all = text.split(/\r?\n/u);
      const content = all.slice(offset - 1, offset - 1 + limit).map((line) => truncateLine(line, maxChars)).join(`
`);
      return ok({ kind: "read", path: confined.real, content, offset, totalLines: all.length, isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "write") {
    const confined = confineOrRefuse(ctx.root, params.path, { denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const content = String(params.content ?? "");
      fs.mkdirSync(path.dirname(confined.real), { recursive: true, mode: 448 });
      writeFileSafely(confined.real, content);
      return ok({ kind: "write", path: confined.real, bytes: Buffer.byteLength(content), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "edit") {
    const confined = confineOrRefuse(ctx.root, params.path, { mustExist: true, denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const oldString = String(params.oldString ?? "");
      const newString = String(params.newString ?? "");
      if (!oldString || oldString === newString) {
        return fail("MachineServer.FileError", "oldString must be non-empty and differ from newString");
      }
      const size = sizeOf(confined.real) ?? 0;
      if (size > MAX_READ_BYTES)
        return fail("MachineServer.FileError", `file too large: ${size} bytes`);
      const text = fs.readFileSync(confined.real, "utf8");
      const count = text.split(oldString).length - 1;
      if (count === 0)
        return fail("MachineServer.FileError", `The text was not found in ${String(params.path)}`);
      if (count > 1 && params.replaceAll !== true) {
        return fail("MachineServer.FileError", `Found ${count} occurrences; provide more context or replaceAll`);
      }
      const next = text.split(oldString).join(newString);
      writeFileSafely(confined.real, next);
      return ok({ kind: "edit", path: confined.real, replacements: count, isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "file_read") {
    const confined = confineOrRefuse(ctx.root, params.path);
    if ("status" in confined)
      return confined;
    if (!fs.existsSync(confined.real))
      return ok({ kind: "missing", isError: false });
    try {
      const stat = fs.statSync(confined.real);
      if (stat.size > MAX_READ_BYTES) {
        return ok({ kind: "too-large", sizeBytes: stat.size, bytes: stat.size, isError: true });
      }
      const text = fs.readFileSync(confined.real, "utf8");
      return ok({ kind: "read", path: confined.real, content: { text }, sha: sha256OfText(text), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  if (handler === "file_write") {
    const confined = confineOrRefuse(ctx.root, params.path, { denySymlinkTarget: true });
    if ("status" in confined)
      return confined;
    try {
      const content = String(params.content ?? "");
      const size = sizeOf(confined.real) ?? 0;
      if (size > MAX_READ_BYTES)
        return fail("MachineServer.FileError", `file too large: ${size} bytes`);
      const currentSha = fs.existsSync(confined.real) ? sha256OfFile(confined.real) : null;
      const baseSha = typeof params.baseSha === "string" ? params.baseSha : null;
      if (baseSha !== null && currentSha !== baseSha) {
        return ok({ kind: "conflict", currentSha, isError: false });
      }
      fs.mkdirSync(path.dirname(confined.real), { recursive: true, mode: 448 });
      writeFileSafely(confined.real, content);
      return ok({ kind: "written", sha: sha256OfText(content), bytes: Buffer.byteLength(content), isError: false });
    } catch (error) {
      return fileFailure(error);
    }
  }
  return fail("MachineServer.Unavailable", `无头设备未实现 ${handler || "unknown"}；浏览器/computer 等工具不会执行。`);
}

export class HeadlessDevice {
  credential;
  versionProbe;
  WebSocketImpl;
  worktreeBase;
  workspace;
  defaultRoot;
  workspaces;
  linkedRoots;
  capability;
  audit;
  hardware;
  nativeToolGuard;
  toolBridge;
  ws = null;
  ready = false;
  closed = false;
  connectInflight = new SharedInflight();
  readyResolve = null;
  readyReject = null;
  streams = new Map;
  roots = new JamRootRegistry;
  pingTimer = null;
  pongTimer = null;
  connectTimer = null;
  reconnectTimer = null;
  reconnectAttempts = 0;
  pingIntervalMs;
  pongTimeoutMs;
  autoReconnect;
  reconnectBaseDelayMs;
  constructor(options) {
    this.credential = options.credential;
    this.versionProbe = options.versionProbe;
    const Impl = options.WebSocketImpl ?? globalThis.WebSocket;
    if (typeof Impl !== "function") {
      throw new CapyError("upstream_unavailable", "当前运行时没有 WebSocket（需要 Bun / Node 22+）");
    }
    this.WebSocketImpl = Impl;
    this.worktreeBase = resolveWorktreeBase(options.worktreeBase);
    this.workspace = normalizeWorkspace(options.workspace);
    this.workspaces = Array.isArray(options.workspaces) ? options.workspaces : linkedWorkspaces(this.workspace);
    this.linkedRoots = this.workspaces
      .filter((entry) => entry && typeof entry.root === "string" && entry.root.trim())
      .map((entry) => path.resolve(entry.root));
    this.defaultRoot = this.workspace?.kind === "linked" ? path.resolve(this.workspace.root) : this.worktreeBase;
    this.capability = options.capability ?? "files";
    this.audit = options.audit;
    this.hardware = options.hardware && typeof options.hardware === "object" && !Array.isArray(options.hardware) ? options.hardware : null;
    this.nativeToolGuard = options.nativeToolGuard;
    this.toolBridge = options.toolBridge;
    this.pingIntervalMs = Math.max(10, Number(options.pingIntervalMs) || PING_INTERVAL_MS);
    this.pongTimeoutMs = Math.max(10, Number(options.pongTimeoutMs) || PONG_TIMEOUT_MS);
    this.autoReconnect = options.autoReconnect !== false;
    this.reconnectBaseDelayMs = Math.max(50, Number(options.reconnectBaseDelayMs) || RECONNECT_BASE_DELAY_MS);
  }
  get info() {
    return {
      id: this.credential.deviceId,
      name: this.credential.name,
      connected: this.ready
    };
  }
  bindWorkspace(jamId, root) {
    if (!jamId || typeof root !== "string" || !root.trim())
      return;
    this.roots.set(jamId, path.resolve(root));
  }
  clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
  scheduleReconnect() {
    if (!this.autoReconnect || this.closed || this.ready || this.reconnectTimer)
      return;
    if (this.reconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS)
      return;
    const attempt = this.reconnectAttempts;
    this.reconnectAttempts += 1;
    const delay = this.reconnectBaseDelayMs * (1 << attempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.ready)
        return;
      void this.ensure(READY_TIMEOUT_MS).catch((error) => {
        if (!this.closed && !tokenRejected(error))
          this.scheduleReconnect();
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }
  async ensure(timeoutMs = READY_TIMEOUT_MS, signal) {
    if (signal?.aborted)
      throw abortError();
    if (this.ready && this.ws?.readyState === 1)
      return;
    this.clearReconnect();
    try {
      await this.connectInflight.run("connect", (sharedSignal) => this.connect(timeoutMs, sharedSignal), signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        throw abortError();
      throw error;
    }
  }
  clearStreams() {
    for (const stream of this.streams.values()) {
      if (stream?.timer)
        clearTimeout(stream.timer);
    }
    this.streams.clear();
  }
  clearPong() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }
  handleDeadSocket(reason) {
    const wasReady = this.ready;
    this.ready = false;
    this.clearPing();
    this.clearStreams();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(4000, reason);
    } catch {}
    if (wasReady && !this.closed)
      this.scheduleReconnect();
  }
  close() {
    this.closed = true;
    this.ready = false;
    this.clearReconnect();
    this.clearPing();
    this.clearStreams();
    this.connectInflight.clear();
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    try {
      this.ws?.close(1000, "headless closed");
    } catch {}
    this.ws = null;
    if (reject)
      reject(abortError());
  }
  clearPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearPong();
  }
  startPing() {
    this.clearPing();
    this.pingTimer = setInterval(() => {
      if (this.pongTimer)
        return;
      if (!this.send({ type: "ping" })) {
        this.handleDeadSocket("ping send failed");
        return;
      }
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null;
        this.handleDeadSocket("pong timeout");
      }, this.pongTimeoutMs);
      this.pongTimer.unref?.();
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }
  async connect(timeoutMs, signal) {
    if (signal?.aborted)
      throw abortError();
    this.closed = false;
    this.ready = false;
    this.clearPing();
    this.clearStreams();
    const old = this.ws;
    if (old) {
      try {
        old.close(1000, "headless reconnect");
      } catch {}
      this.ws = null;
    }
    const hardware = this.hardware ?? await probeHardware();
    const version = this.versionProbe ? await this.versionProbe.currentVersion() : FALLBACK_DESKTOP_VERSION;
    if (this.closed || signal?.aborted)
      throw abortError();
    let ws;
    try {
      ws = new this.WebSocketImpl(DEVICE_TUNNEL, {
        headers: {
          authorization: `Bearer ${this.credential.token}`,
          "user-agent": desktopUserAgent(version),
          "x-capy-device-sso-refusal": "1"
        }
      });
    } catch (error) {
      throw tunnelError(error, "连接 Capy 设备隧道失败");
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    const ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    const timer = setTimeout(() => {
      if (this.ws !== ws)
        return;
      const failure = new CapyError("upstream_timeout", `连接 Capy 设备隧道超时（${Math.round(timeoutMs / 1000)}s）`);
      failure.code = "device_connect_timeout";
      this.readyReject?.(failure);
      try {
        ws.close(4000, "ready timeout");
      } catch {}
    }, Math.max(3000, timeoutMs));
    timer.unref?.();
    this.connectTimer = timer;
    const onAbort = () => {
      const failure = abortError();
      this.readyReject?.(failure);
      try {
        ws.close(1000, "aborted");
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener("open", () => {
      if (this.ws !== ws)
        return;
      this.send({
        type: "hello",
        contractVersion: CONTRACT_VERSION,
        deviceId: this.credential.deviceId,
        hostname: this.credential.name || defaultDeviceName(),
        os: DEVICE_OS,
        workspaces: this.workspaces,
        worktreeBase: this.worktreeBase,
        clientVersion: `desktop ${version}`,
        ...Object.keys(hardware).length > 0 ? { hardware } : {},
        desktop: true,
        ...this.credential.installId ? { installId: this.credential.installId } : {}
      });
    });
    ws.addEventListener("message", (event) => {
      if (this.ws !== ws)
        return;
      this.clearPong();
      this.onMessage(event);
    });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws)
        return;
      const wasReady = this.ready;
      this.ready = false;
      this.ws = null;
      this.clearPing();
      this.clearStreams();
      clearTimeout(timer);
      const reason = String(event.reason || "");
      const rejected = [4001, 4003, 4401, 4403].includes(Number(event.code)) || /auth|token|unauthor|forbidden/iu.test(reason);
      if (!this.readyResolve) {
        if (wasReady && !this.closed && !rejected)
          this.scheduleReconnect();
        return;
      }
      const failure = new CapyError("upstream_unavailable", `Capy 设备隧道已关闭（${event.code}${reason ? `：${reason}` : ""}）`);
      failure.code = rejected ? "device_token_rejected" : "device_connect_failed";
      this.readyReject?.(failure);
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws)
        return;
      this.ready = false;
      this.clearPing();
      this.clearStreams();
      const failure = new CapyError("upstream_unavailable", "Capy 设备隧道连接失败");
      failure.code = "device_connect_failed";
      this.readyReject?.(failure);
    });
    try {
      await ready;
    } finally {
      clearTimeout(timer);
      if (this.connectTimer === timer)
        this.connectTimer = null;
      signal?.removeEventListener("abort", onAbort);
      this.readyResolve = null;
      this.readyReject = null;
    }
    this.ready = true;
    this.reconnectAttempts = 0;
  }
  send(frame) {
    if (!this.ws || this.ws.readyState !== 1)
      return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
  sendBinary(bytes) {
    if (!this.ws || this.ws.readyState !== 1)
      return;
    try {
      this.ws.send(bytes);
    } catch {}
  }
  onMessage(event) {
    if (typeof event.data === "string") {
      this.onControl(event.data);
      return;
    }
    const raw = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : ArrayBuffer.isView(event.data) ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength) : null;
    if (!raw)
      return;
    const frame = decodeDataFrame(raw);
    if (!frame)
      return;
    const stream = this.streams.get(frame.streamId);
    if (!stream)
      return;
    stream.chunks.push(frame.body);
    stream.bytes += frame.body.length;
    if (stream.bytes > MAX_STREAM_BYTES) {
      this.dropStream(stream, "MachineServer.Refused", `请求体超过 ${Math.round(MAX_STREAM_BYTES / (1024 * 1024))} MB 上限`);
      return;
    }
    const length = Number(headerValue(stream.headers, "content-length") || 0);
    if (length > 0 && stream.bytes >= length)
      this.runStream(stream);
  }
  onControl(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    const type = String(frame.type ?? "");
    if (type === "pong") {
      this.clearPong();
      return;
    }
    if (type === "ping") {
      this.send({ type: "pong" });
      return;
    }
    if (type === "session-config") {
      const frameOrgId = typeof frame.orgId === "string" ? frame.orgId.trim() : "";
      if (frameOrgId && frameOrgId !== this.credential.orgId) {
        const failure = new CapyError("device_pair_failed", `Capy 隧道下发的组织（${frameOrgId}）与配对组织（${this.credential.orgId}）不一致`);
        this.readyReject?.(failure);
        try {
          this.ws?.close(4003, "org mismatch");
        } catch {}
        return;
      }
      this.send({ type: "workspaces-changed", workspaces: this.workspaces });
      this.send({ type: "ready" });
      this.startPing();
      this.readyResolve?.();
      return;
    }
    if (type === "open") {
      const streamId = Number(frame.streamId);
      if (!Number.isInteger(streamId))
        return;
      if (this.streams.size >= MAX_CONCURRENT_STREAMS) {
        this.respond(streamId, 200, fail("MachineServer.Refused", `并发流超过 ${MAX_CONCURRENT_STREAMS} 上限`));
        return;
      }
      const stream = {
        streamId,
        kind: String(frame.kind ?? "invoke"),
        method: String(frame.method ?? "POST"),
        path: String(frame.path ?? ""),
        headers: frame.headers && typeof frame.headers === "object" ? frame.headers : {},
        chunks: [],
        bytes: 0,
        timer: null
      };
      stream.timer = setTimeout(() => {
        const current = this.streams.get(streamId);
        if (current === stream) {
          this.dropStream(stream, "MachineServer.Timeout", "60s 内没有收到完整请求体");
        }
      }, STREAM_IDLE_TIMEOUT_MS);
      stream.timer.unref?.();
      this.streams.set(streamId, stream);
      return;
    }
    if (type === "close") {
      const streamId = Number(frame.streamId);
      const stream = this.streams.get(streamId);
      if (stream)
        this.runStream(stream);
    }
  }
  releaseStream(stream) {
    if (stream.timer) {
      clearTimeout(stream.timer);
      stream.timer = null;
    }
    this.streams.delete(stream.streamId);
  }
  dropStream(stream, code, message) {
    this.releaseStream(stream);
    this.respond(stream.streamId, 200, fail(code, message));
  }
  runStream(stream) {
    this.releaseStream(stream);
    this.handleStream(stream).catch((error) => {
      this.respond(stream.streamId, 200, {
        status: "failed",
        error: { code: "MachineServer.Internal", message: errorText(error) }
      });
    });
  }
  async handleStream(stream) {
    const body = stream.chunks.length > 0 ? Buffer.concat(stream.chunks, stream.bytes) : Buffer.alloc(0);
    let payload = null;
    try {
      payload = body.length > 0 ? JSON.parse(body.toString("utf8")) : null;
    } catch {}
    const record = payload && typeof payload === "object" ? payload : {};
    const path = String(stream.path ?? "");
    const method = String(stream.method ?? "POST").toUpperCase();
    let result;
    if (path.startsWith("/v1/git/capture")) {
      result = ok({ repos: [] });
    } else if (path.startsWith("/v1/invocations")) {
      const rest = path.slice("/v1/invocations".length);
      const queryAt = rest.indexOf("?");
      const cleanRest = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
      const segments = cleanRest.split("/").filter(Boolean);
      let invocationIdFromPath = "";
      try {
        invocationIdFromPath = segments[0] ? decodeURIComponent(segments[0]) : "";
      } catch {}
      const action = segments[1] ?? "";
      if (method === "GET" && invocationIdFromPath) {
        const held = this.toolBridge?.waitForInvocation(invocationIdFromPath, (envelope) => this.respond(stream.streamId, 200, envelope));
        if (held?.held)
          return;
        this.respond(stream.streamId, 404, { error: "invocation not found" });
        return;
      }
      if (method === "POST" && invocationIdFromPath && action === "cancel") {
        const pending = this.toolBridge?.findByInvocationId(invocationIdFromPath);
        if (pending) {
          this.toolBridge.fail(pending.jamId, pending.callId, "调用已取消");
          this.respond(stream.streamId, 200, { status: "cancelled" });
        } else {
          this.respond(stream.streamId, 404, { error: "invocation not found" });
        }
        return;
      }
      const handler = String(record.handler ?? "");
      const params = record.params && typeof record.params === "object" ? record.params : {};
      const root = resolveMachineRoot(stream.headers, this.defaultRoot, this.roots);
      const jamId = jamIdOf(stream.headers);
      if (isInternalWorktreeProbe(handler, params, this.worktreeBase, root, this.linkedRoots)) {
        this.respond(stream.streamId, 200, ok({
          kind: "bash",
          stdout: "",
          stderr: "",
          exitCode: 1,
          durationMs: 0,
          timedOut: false,
          isError: true
        }));
        return;
      }
      if (this.toolBridge && jamId) {
        const outcome = this.toolBridge.hold(jamId, {
          streamId: stream.streamId,
          invocationId: typeof record.invocationId === "string" ? record.invocationId : "",
          handler,
          params,
          respond: (envelope) => this.respond(stream.streamId, 200, envelope)
        });
        if (outcome?.held)
          return;
        if (outcome?.refusal) {
          this.respond(stream.streamId, 200, ok(outcome.refusal));
          return;
        }
      }
      result = await machineResult(handler, params, {
        base: this.worktreeBase,
        root,
        ...jamId ? { jamId } : {},
        ...this.linkedRoots.length > 0 ? { linkedRoots: this.linkedRoots } : {},
        capability: this.capability,
        ...this.audit ? { audit: this.audit } : {},
        ...this.nativeToolGuard ? { nativeToolGuard: this.nativeToolGuard } : {}
      });
      if (handler === "worktree_ensure" && result.status === "succeeded") {
        const created = result.result?.root;
        if (jamId && typeof created === "string" && created)
          this.roots.set(jamId, created);
      }
    } else {
      result = fail("MachineServer.Unavailable", `未实现的路径 ${path}`);
    }
    this.respond(stream.streamId, 200, result);
  }
  respond(streamId, status, payload) {
    const body = Buffer.from(JSON.stringify(payload));
    this.send({
      type: "response",
      streamId,
      status,
      headers: {
        "content-type": "application/json",
        "content-length": String(body.length)
      }
    });
    this.sendBinary(encodeDataFrame(streamId, body));
    this.send({ type: "close", streamId });
  }
}
function tunnelError(error, prefix) {
  const message = `${prefix}：${error instanceof Error ? error.message : String(error)}`;
  const failure = new CapyError("upstream_unavailable", message, { cause: error });
  failure.code = /40[13]|unauthor|forbidden/iu.test(message) ? "device_token_rejected" : "device_connect_failed";
  return failure;
}
function tokenRejected(error) {
  return error?.code === "device_token_rejected";
}
function probeSignal(signal) {
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function")
    return signal;
  const timeout = AbortSignal.timeout(5000);
  return signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
}

export class HeadlessDeviceRuntime {
  app;
  store;
  clock;
  logger;
  deviceName;
  workspace;
  capability;
  WebSocketImpl;
  hardware;
  nativeToolGuard;
  toolBridge;
  devices = new Map;
  pendingDevices = new Set;
  inflight = new Map;
  suspendedUntil = new Map;
  suspendedLogged = new Set;
  closed = false;
  constructor(options) {
    this.app = options.app;
    this.store = options.store;
    this.clock = options.clock;
    this.logger = options.logger;
    this.WebSocketImpl = options.WebSocketImpl;
    this.hardware = options.hardware && typeof options.hardware === "object" && !Array.isArray(options.hardware) ? options.hardware : null;
    this.nativeToolGuard = options.nativeToolGuard;
    this.toolBridge = options.toolBridge;
    this.workspace = normalizeWorkspace(options.workspace);
    this.deviceName = options.deviceName?.trim() || defaultDeviceName();
    this.capability = machineCapabilityOf(options.env ?? process.env, (message) => {
      this.logger?.warn(message);
    });
    if (shouldWarnFull(this.capability)) {
      this.logger?.warn("MAGPIE_CAPY_MACHINE_TOOLS=full：设备会执行远端下发的任意 shell 命令");
    }
  }
  now() {
    return this.clock?.now?.() ?? Date.now();
  }
  isSuspended(key) {
    const until = this.suspendedUntil.get(key);
    if (!until)
      return false;
    if (this.now() < until)
      return true;
    this.suspendedUntil.delete(key);
    return false;
  }
  noteSuspended(session) {
    const key = accountKey(session);
    this.suspendedUntil.set(key, this.now() + SUSPENDED_BACKOFF_MS);
    const existing = this.devices.get(key);
    if (existing) {
      existing.close();
      this.devices.delete(key);
    }
    if (!this.suspendedLogged.has(key)) {
      this.suspendedLogged.add(key);
      this.logger?.warn("capy account suspended; backing off", { retryAfterMs: SUSPENDED_BACKOFF_MS });
    }
  }
  async probeAccount(session, jwt, signal) {
    if (typeof this.app.accountStatus !== "function" || signal?.aborted)
      return null;
    try {
      return await this.app.accountStatus(jwt, probeSignal(signal), session.clientId);
    } catch (error) {
      this.logger?.warn("capy account status probe failed", { message: errorText(error) });
      return null;
    }
  }
  async ensure(session, signal) {
    const key = accountKey(session);
    const hit = this.inflight.get(key);
    if (hit)
      return await hit;
    const task = this.ensureOne(session, signal);
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }
  peek(session) {
    const hit = this.devices.get(accountKey(session));
    if (hit)
      return hit.info;
    return { id: "", name: this.deviceName, connected: false };
  }
  async storedId(session) {
    const existing = this.devices.get(accountKey(session));
    if (existing?.info.id)
      return existing.info.id;
    const credential = await this.store.load(accountKey(session));
    return credential?.deviceId ?? "";
  }
  async owns(session, deviceId) {
    if (!deviceId)
      return false;
    return (await this.storedId(session)) === deviceId;
  }
  bindWorkspace(session, jamId, root) {
    const device = this.devices.get(accountKey(session));
    device?.bindWorkspace(jamId, root);
  }
  async linkedWorkspacesFor(session, jwt, signal) {
    const entries = new Map();
    const add = (rawRoot, repos) => {
      if (typeof rawRoot !== "string" || !rawRoot.trim())
        return;
      const root = path.resolve(rawRoot);
      const key = process.platform === "win32" ? root.toLowerCase() : root;
      let entry = entries.get(key);
      if (!entry) {
        entry = { root, repos: [] };
        entries.set(key, entry);
      }
      for (const repo of repos ?? []) {
        if (typeof repo === "string" && repo && !entry.repos.includes(repo))
          entry.repos.push(repo);
      }
    };
    for (const entry of linkedWorkspaces(this.workspace))
      add(entry.root, entry.repos);
    if (typeof this.app.listDeviceWorkspaces === "function") {
      try {
        const devices = await this.app.listDeviceWorkspaces(jwt, session.orgId, signal, session.clientId);
        for (const device of devices) {
          for (const workspace of device.workspaces ?? []) {
            if (isLocalWorkspaceRoot(workspace.root) && fs.existsSync(workspace.root))
              add(workspace.root, workspace.repos);
          }
        }
      } catch (error) {
        this.logger?.warn("capy device workspaces probe failed", { message: errorText(error) });
      }
    }
    return [...entries.values()].map(({ root, repos }) => ({
      root,
      repos,
      dirty: false,
      insertions: 0,
      deletions: 0,
      missing: !fs.existsSync(root)
    }));
  }
  close() {
    this.closed = true;
    for (const device of this.pendingDevices)
      device.close();
    this.pendingDevices.clear();
    for (const device of this.devices.values())
      device.close();
    this.devices.clear();
    this.suspendedUntil.clear();
    this.suspendedLogged.clear();
  }
  async ensureOne(session, signal) {
    const key = accountKey(session);
    if (this.closed)
      throw new CapyError("upstream_unavailable", "无头设备运行时已关闭");
    if (this.isSuspended(key))
      throw accountSuspendedError();
    const existing = this.devices.get(key);
    if (existing) {
      try {
        await existing.ensure(undefined, signal);
        return this.infoOf(existing);
      } catch (error) {
        if (signal?.aborted)
          throw error;
        existing.close();
        this.devices.delete(key);
        if (isAccountSuspended(error)) {
          this.noteSuspended(session);
          throw error;
        }
      }
    }
    const jwt = await this.app.sessionJwt(session.clerk, signal);
    let credential = await this.store.load(key);
    if (!credential || credential.orgId !== session.orgId) {
      const oldDeviceId = credential?.deviceId;
      try {
        credential = await this.pair(session, jwt, signal, credential?.installId);
      } catch (error) {
        if (isAccountSuspended(error))
          this.noteSuspended(session);
        throw error;
      }
      this.noteReplacedDevice(oldDeviceId, credential.deviceId);
    } else {
      let changed = false;
      if (!credential.installId) {
        credential = { ...credential, installId: newInstallId() };
        changed = true;
      }
      if (credential.name !== this.deviceName) {
        try {
          await this.app.renameDevice(jwt, session.orgId, credential.deviceId, this.deviceName, signal, session.clientId);
          credential = { ...credential, name: this.deviceName };
          changed = true;
        } catch (error) {
          this.logger?.warn("capy device rename failed", {
            deviceId: credential.deviceId,
            message: errorText(error)
          });
        }
      }
      if (changed)
        await this.store.save(key, credential);
    }
    const probeSuspended = async () => {
      const status = await this.probeAccount(session, jwt, signal);
      if (status?.suspended) {
        this.noteSuspended(session);
        throw accountSuspendedError();
      }
    };
    let device;
    try {
      const workspaces = await this.linkedWorkspacesFor(session, jwt, signal);
      device = await this.connect(credential, signal, probeSuspended, workspaces);
    } catch (error) {
      if (isAccountSuspended(error)) {
        this.noteSuspended(session);
        throw error;
      }
      if (!tokenRejected(error))
        throw error;
      const oldDeviceId = credential.deviceId;
      try {
        credential = await this.pair(session, jwt, signal, credential.installId);
      } catch (pairError) {
        if (isAccountSuspended(pairError))
          this.noteSuspended(session);
        throw pairError;
      }
      this.noteReplacedDevice(oldDeviceId, credential.deviceId);
      device = await this.connect(credential, signal, probeSuspended);
    }
    let connected;
    try {
      connected = await this.waitConnected(jwt, session.orgId, credential.deviceId, signal, session.clientId);
    } catch (error) {
      this.pendingDevices.delete(device);
      device.close();
      throw error;
    }
    if (!connected) {
      this.pendingDevices.delete(device);
      device.close();
      throw new CapyError("upstream_unavailable", "无头设备已连上隧道，但服务端没有标记 connected");
    }
    if (this.closed) {
      this.pendingDevices.delete(device);
      device.close();
      throw new CapyError("upstream_unavailable", "无头设备运行时已关闭");
    }
    this.pendingDevices.delete(device);
    this.suspendedUntil.delete(key);
    this.suspendedLogged.delete(key);
    this.devices.set(key, device);
    return { id: credential.deviceId, name: credential.name, connected: true };
  }
  noteReplacedDevice(oldDeviceId, newDeviceId) {
    if (!oldDeviceId || oldDeviceId === newDeviceId)
      return;
    this.logger?.warn("capy device replaced; delete the old device manually", { oldDeviceId, deviceId: newDeviceId });
  }
  infoOf(device) {
    return device.info;
  }
  async connect(credential, signal, probeSuspended, workspaces) {
    let lastError = null;
    let probed = false;
    for (let attempt = 1;attempt <= 3; attempt += 1) {
      const device = new HeadlessDevice({
        credential,
        versionProbe: this.app.versionProbe,
        capability: this.capability,
        ...this.workspace ? { workspace: this.workspace } : {},
        ...Array.isArray(workspaces) ? { workspaces } : {},
        ...this.WebSocketImpl ? { WebSocketImpl: this.WebSocketImpl } : {},
        ...this.hardware ? { hardware: this.hardware } : {},
        ...this.nativeToolGuard ? { nativeToolGuard: this.nativeToolGuard } : {},
        ...this.toolBridge ? { toolBridge: this.toolBridge } : {},
        ...this.logger ? { audit: (entry) => this.logger?.event("machine_audit", { ...entry }) } : {}
      });
      this.pendingDevices.add(device);
      try {
        await device.ensure(undefined, signal);
        return device;
      } catch (error) {
        this.pendingDevices.delete(device);
        lastError = error;
        this.logger?.warn("capy device connect failed", {
          attempt,
          code: String(error?.code ?? ""),
          message: errorText(error)
        });
        device.close();
        if (this.closed || isAccountSuspended(error) || signal?.aborted)
          break;
        if (!probed && typeof probeSuspended === "function") {
          probed = true;
          await probeSuspended();
        }
        if (tokenRejected(error) || attempt === 3)
          break;
        await this.clock.sleep(800 * attempt, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new CapyError("upstream_unavailable", `无头设备连接失败：${String(lastError)}`);
  }
  async pair(session, jwt, signal, existingInstallId = "") {
    const start = await this.app.startDeviceCode(jwt, {
      hostname: this.deviceName,
      os: DEVICE_OS,
      arch: DEVICE_ARCH
    }, signal, session.clientId);
    try {
      await this.app.approveDeviceCode(jwt, session.orgId, start.userCode, this.deviceName, signal, session.clientId);
    } catch (error) {
      if (isAccountSuspended(error))
        throw error;
      const hint = start.verificationUrl ? `；可在浏览器打开 ${start.verificationUrl} 手动批准` : "";
      throw new CapyError("device_pair_failed", `Capy 设备码自动批准失败：${errorText(error)}${hint}`);
    }
    for (let i = 0;i < 10; i += 1) {
      let poll;
      try {
        poll = await this.app.pollDeviceCode(jwt, start.deviceCode, signal, session.clientId);
      } catch (error) {
        if (error?.status === 401 || isAccountSuspended(error))
          throw error;
        await this.clock.sleep(start.pollIntervalSeconds * 1000, signal);
        continue;
      }
      if (poll.status === "approved") {
        if (poll.enrolled.orgId && poll.enrolled.orgId !== session.orgId) {
          throw new CapyError("device_pair_failed", `Capy 设备码配对到了另一个组织（${poll.enrolled.orgId}），与当前登录组织（${session.orgId}）不一致`);
        }
        const credential = {
          orgId: poll.enrolled.orgId || session.orgId,
          deviceId: poll.enrolled.deviceId,
          name: this.deviceName,
          token: poll.enrolled.token,
          installId: existingInstallId || newInstallId()
        };
        await this.store.save(accountKey(session), credential);
        return credential;
      }
      if (poll.status === "denied" || poll.status === "expired") {
        throw new CapyError("device_pair_failed", `Capy 设备码配对${poll.status === "denied" ? "被拒绝" : "已过期"}`);
      }
      await this.clock.sleep(start.pollIntervalSeconds * 1000, signal);
    }
    throw new CapyError("upstream_timeout", "等待 Capy 设备码批准超时");
  }
  async waitConnected(jwt, orgId, deviceId, signal, clientId = "") {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const devices = await this.app.listDevices(jwt, orgId, signal, clientId).catch(() => []);
      const hit = devices.find((device) => device.id === deviceId);
      if (hit?.connected)
        return true;
      await this.clock.sleep(CONNECT_POLL_MS, signal);
    }
    return false;
  }
}
function abortError() {
  const failure = new CapyError("upstream_unavailable", "连接 Capy 设备隧道已取消");
  failure.code = "device_connect_aborted";
  return failure;
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
