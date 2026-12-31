import fs from "node:fs";
import path from "node:path";
function implOf(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}
function fold(value, platform) {
  return platform === "win32" ? value.toLowerCase() : value;
}
function refuse(reason) {
  return { ok: false, reason };
}
export function isInside(base, target, platform = process.platform) {
  const p = implOf(platform);
  const rel = p.relative(fold(base, platform), fold(target, platform));
  if (rel === "")
    return true;
  return rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel);
}
function walkWithinRoot(baseReal, abs, platform, p) {
  const rest = p.relative(baseReal, abs);
  const segments = rest === "" ? [] : rest.split(p.sep).filter((segment) => segment !== "" && segment !== ".");
  let current = baseReal;
  let finalIsSymlink = false;
  let allExist = true;
  for (let index = 0;index < segments.length; index += 1) {
    const segment = segments[index];
    const next = p.join(current, segment);
    if (!allExist) {
      current = next;
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(next);
    } catch {
      allExist = false;
      current = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      let target;
      try {
        target = fs.realpathSync(next);
      } catch {
        return { ok: false, reason: "dangling symlink" };
      }
      if (!isInside(baseReal, target, platform)) {
        return { ok: false, reason: "symlink escapes worktree root" };
      }
      current = target;
      finalIsSymlink = index === segments.length - 1;
      continue;
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      return { ok: false, reason: "not a directory" };
    }
    current = next;
    finalIsSymlink = false;
  }
  return { ok: true, real: current, exists: allExist, finalIsSymlink };
}
export function confine(root, raw, options = {}) {
  const platform = options.platform ?? process.platform;
  const p = implOf(platform);
  const value = String(raw ?? "").trim();
  if (!value)
    return refuse("path is required");
  if (value.includes("\x00"))
    return refuse("path contains NUL");
  if (platform === "win32") {
    if (/^[\\/]{2}/u.test(value))
      return refuse("UNC/device path not allowed");
    if (/^[A-Za-z]:(?![\\/])/u.test(value))
      return refuse("drive-relative path not allowed");
  }
  const baseAbs = p.resolve(root);
  try {
    if (!fs.existsSync(baseAbs))
      fs.mkdirSync(baseAbs, { recursive: true, mode: 448 });
  } catch {
    return refuse("worktree root is not writable");
  }
  let baseReal;
  try {
    baseReal = fs.realpathSync(baseAbs);
  } catch {
    return refuse("worktree root is not readable");
  }
  // macOS 的 /var 等路径可能是链接。先把根目录别名下的绝对路径映射到真实根，再逐段检查。
  const target = baseAbs !== baseReal && p.isAbsolute(value) && isInside(baseAbs, value, platform)
    ? p.relative(baseAbs, value)
    : value;
  const abs = p.resolve(baseReal, target);
  if (!isInside(baseReal, abs, platform))
    return refuse("outside worktree root");
  const walked = walkWithinRoot(baseReal, abs, platform, p);
  if (!walked.ok)
    return refuse(walked.reason);
  if (walked.finalIsSymlink && options.denySymlinkTarget) {
    return refuse("refusing to write through symlink");
  }
  if (walked.exists)
    return { ok: true, abs, real: walked.real };
  if (options.mustExist)
    return refuse("not found");
  return { ok: true, abs, real: walked.real };
}
export function assertNoSymlinkEscape(root, raw, options = {}) {
  return confine(root, raw, { ...options, denySymlinkTarget: true });
}
export const WORKTREE_ROOT_HEADERS = ["x-capy-jam-id", "x-capy-thread-id", "x-capy-thread"];
const ROOT_TTL_MS = 30 * 60000;
const ROOT_CAPACITY = 64;
function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted)
      return String(value);
  }
  return "";
}
export function jamIdOf(headers) {
  for (const name of WORKTREE_ROOT_HEADERS) {
    const value = headerValue(headers, name).trim();
    if (value)
      return value.slice(0, 200);
  }
  return "";
}

export class JamRootRegistry {
  entries = new Map;
  ttlMs;
  capacity;
  now;
  constructor(options = {}) {
    this.ttlMs = Math.max(1000, options.ttlMs ?? ROOT_TTL_MS);
    this.capacity = Math.max(1, options.capacity ?? ROOT_CAPACITY);
    this.now = options.now ?? (() => Date.now());
  }
  get size() {
    return this.entries.size;
  }
  set(jamId, root) {
    if (!jamId)
      return;
    this.entries.delete(jamId);
    this.entries.set(jamId, { root, at: this.now() });
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next();
      if (oldest.done)
        break;
      this.entries.delete(oldest.value);
    }
  }
  get(jamId) {
    if (!jamId)
      return;
    const entry = this.entries.get(jamId);
    if (!entry)
      return;
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(jamId);
      return;
    }
    this.entries.delete(jamId);
    this.entries.set(jamId, entry);
    return entry.root;
  }
  clear() {
    this.entries.clear();
  }
}
export function resolveMachineRoot(headers, base, registry) {
  const jamId = jamIdOf(headers);
  if (!jamId)
    return base;
  return registry.get(jamId) ?? base;
}
