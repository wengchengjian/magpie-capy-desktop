import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const VERSION = 1;
const PREFIX = "threads-";
const SUFFIX = ".json";

function safeName(accountKey) {
  const safe = String(accountKey ?? "").replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 120);
  return safe || "default";
}

function shortHash(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex").slice(0, 8);
}

export class FileConversationStore {
  dir;
  onWarn;
  prepared = false;

  constructor({ dir, onWarn } = {}) {
    this.dir = dir ? path.resolve(dir) : "";
    this.onWarn = onWarn;
  }

  prepare() {
    if (this.prepared || !this.dir)
      return;
    this.prepared = true;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {}
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {}
    }
    this.cleanupTemps();
  }

  cleanupTemps() {
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(PREFIX) || !name.endsWith(".tmp"))
        continue;
      try {
        fs.unlinkSync(path.join(this.dir, name));
      } catch {}
    }
  }

  fileOf(accountKey) {
    return path.join(this.dir, `${PREFIX}${safeName(accountKey)}-${shortHash(accountKey)}${SUFFIX}`);
  }

  loadAll() {
    if (!this.dir)
      return [];
    let names;
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const docs = [];
    for (const name of names) {
      if (!name.startsWith(PREFIX) || !name.endsWith(SUFFIX))
        continue;
      const file = path.join(this.dir, name);
      try {
        const doc = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.version !== VERSION)
          continue;
        if (typeof doc.accountKey !== "string" || !doc.accountKey.trim())
          continue;
        docs.push(doc);
      } catch (error) {
        this.onWarn?.(`读取线程复用缓存失败：${name}（${error instanceof Error ? error.message : String(error)}）`);
      }
    }
    return docs;
  }

  save(accountKey, snapshot) {
    if (!this.dir || !accountKey)
      return;
    this.prepare();
    const file = this.fileOf(accountKey);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const doc = {
      version: VERSION,
      accountKey,
      entries: Array.isArray(snapshot?.entries) ? snapshot.entries : [],
      responses: Array.isArray(snapshot?.responses) ? snapshot.responses : [],
    };
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {}
    }
    fs.renameSync(tmp, file);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {}
    }
  }

  remove(accountKey) {
    if (!this.dir || !accountKey)
      return;
    try {
      fs.unlinkSync(this.fileOf(accountKey));
    } catch {}
  }
}
