import { createHash } from "node:crypto";
import { textOfContent } from "../domain/chat.mjs";

export const DEFAULT_THREAD_TTL_MS = 30 * 60_000;
export const DEFAULT_THREAD_MAX = 256;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

export function hashMessages(messages) {
  return digest(JSON.stringify(messages ?? []));
}

export function derivedSeed(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const systems = list
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => textOfContent(message.content).trim())
    .filter(Boolean);
  const firstUser = list.find((message) => message.role === "user");
  if (!firstUser)
    return "";
  const text = textOfContent(firstUser.content).trim();
  if (!text)
    return "";
  return digest(`${systems.join("\0")}\0${text}`).slice(0, 24);
}

export function conversationKeyOf({ accountKey, orgId, modelId, targetKey, conversation = {}, messages = [], allowShort = false }) {
  const sessionId = clean(conversation.sessionId);
  const subagentId = clean(conversation.subagentId);
  const parentSubagentId = clean(conversation.parentSubagentId);
  const conversationId = clean(conversation.conversationId);
  const clientFingerprint = clean(conversation.clientFingerprint);
  const declared = Boolean(sessionId || subagentId || conversationId || conversation.declared);
  if (!declared && !allowShort && messages.length < 3)
    return "";
  const parts = [
    String(accountKey ?? ""),
    String(orgId ?? ""),
    String(modelId ?? ""),
    String(targetKey ?? ""),
  ];
  if (clientFingerprint)
    parts.push(`client:${clientFingerprint}`);
  if (sessionId)
    parts.push(`session:${sessionId}`);
  if (subagentId)
    parts.push(`subagent:${subagentId}`);
  if (parentSubagentId)
    parts.push(`parent:${parentSubagentId}`);
  if (conversationId)
    parts.push(`conv:${conversationId}`);
  if (!sessionId && !subagentId && !conversationId) {
    const seed = derivedSeed(messages);
    if (!seed)
      return "";
    parts.push(`derived:${seed}`);
  }
  return digest(parts.join("\0"));
}

export function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (message.role !== "user")
      continue;
    const text = textOfContent(message.content).trim();
    if (text)
      return text;
  }
  return "";
}

function normalizeEntry(raw, accountKey, now, ttlMs) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const key = clean(raw.key);
  const jamId = clean(raw.jamId);
  const owner = clean(raw.accountKey) || accountKey;
  const orgId = clean(raw.orgId);
  if (!key || !jamId || !owner || !orgId || owner !== accountKey)
    return null;
  const lastUsed = Number.isFinite(Number(raw.lastUsed)) ? Number(raw.lastUsed) : now;
  if (now - lastUsed > ttlMs)
    return null;
  const sentCount = Number.isInteger(raw.sentCount) && raw.sentCount >= 0 ? raw.sentCount : 0;
  return {
    key,
    jamId,
    accountKey: owner,
    orgId,
    modelId: clean(raw.modelId),
    targetKey: clean(raw.targetKey),
    ...raw.target && typeof raw.target === "object" && !Array.isArray(raw.target) ? { target: raw.target } : {},
    useHeadless: raw.useHeadless === true,
    sentCount,
    prefixHash: clean(raw.prefixHash),
    toolHash: clean(raw.toolHash),
    needsProbe: raw.needsProbe === true,
    heldTool: raw.heldTool === true,
    interruptPending: raw.interruptPending === true,
    lastUsed,
    busy: false,
    dropped: false,
    busyProbes: 0,
    generation: Number.isInteger(raw.generation) && raw.generation > 0 ? raw.generation : 0,
  };
}

export class ConversationRegistry {
  entries = new Map;
  responses = new Map;
  waiters = new Map;
  ttlMs;
  max;
  now;
  store;
  onWarn;
  nextGeneration = 1;

  constructor({ ttlMs = DEFAULT_THREAD_TTL_MS, max = DEFAULT_THREAD_MAX, now = () => Date.now(), store, onWarn } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_THREAD_TTL_MS);
    this.max = Math.max(1, Number(max) || DEFAULT_THREAD_MAX);
    this.now = now;
    this.store = store ?? null;
    this.onWarn = onWarn;
    this.loadPersisted();
  }

  loadPersisted() {
    if (!this.store?.loadAll)
      return;
    const now = this.now();
    let docs;
    try {
      docs = this.store.loadAll();
    } catch (error) {
      this.onWarn?.(`读取线程复用缓存失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const dirtyAccounts = new Set();
    for (const doc of Array.isArray(docs) ? docs : []) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc))
        continue;
      const accountKey = clean(doc.accountKey);
      if (!accountKey)
        continue;
      const rawEntries = Array.isArray(doc.entries) ? doc.entries : [];
      const rawResponses = Array.isArray(doc.responses) ? doc.responses : [];
      if (rawEntries.length === 0 && rawResponses.length === 0)
        dirtyAccounts.add(accountKey);
      for (const raw of rawEntries) {
        const entry = normalizeEntry(raw, accountKey, now, this.ttlMs);
        if (!entry) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        this.entries.set(entry.key, entry);
        if (entry.generation > 0)
          this.nextGeneration = Math.max(this.nextGeneration, entry.generation + 1);
      }
      for (const raw of rawResponses) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const responseId = clean(raw.responseId);
        const entryKey = clean(raw.entryKey);
        if (!responseId || !entryKey) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const entry = this.entries.get(entryKey);
        if (!entry || entry.dropped || entry.accountKey !== accountKey) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        const lastUsed = Number.isFinite(Number(raw.lastUsed)) ? Number(raw.lastUsed) : entry.lastUsed;
        if (now - lastUsed > this.ttlMs) {
          dirtyAccounts.add(accountKey);
          continue;
        }
        this.responses.set(responseId, { entry, lastUsed });
      }
    }
    for (const entry of this.entries.values()) {
      if (!entry.generation)
        entry.generation = this.nextGeneration++;
    }
    for (const accountKey of this.trim())
      dirtyAccounts.add(accountKey);
    this.persistAccounts(dirtyAccounts);
  }

  persistAccount(accountKey) {
    const owner = clean(accountKey);
    if (!owner || !this.store)
      return;
    const entries = [];
    const responses = [];
    for (const entry of this.entries.values()) {
      if (entry.accountKey !== owner || entry.dropped || !entry.jamId)
        continue;
      entries.push({
        key: entry.key,
        jamId: entry.jamId,
        accountKey: entry.accountKey,
        orgId: entry.orgId,
        modelId: entry.modelId,
        targetKey: entry.targetKey,
        ...entry.target ? { target: entry.target } : {},
        useHeadless: entry.useHeadless === true,
        sentCount: entry.sentCount ?? 0,
        prefixHash: entry.prefixHash ?? "",
        toolHash: entry.toolHash ?? "",
        needsProbe: entry.needsProbe === true,
        heldTool: entry.heldTool === true,
        ...entry.interruptPending === true ? { interruptPending: true } : {},
        lastUsed: entry.lastUsed,
        generation: entry.generation,
      });
    }
    for (const [responseId, record] of this.responses) {
      const entry = record?.entry;
      if (!entry || entry.dropped || entry.accountKey !== owner)
        continue;
      responses.push({ responseId, entryKey: entry.key, lastUsed: record.lastUsed });
    }
    try {
      if (entries.length === 0 && responses.length === 0)
        this.store.remove?.(owner);
      else
        this.store.save?.(owner, { entries, responses });
    } catch (error) {
      this.onWarn?.(`写入线程复用缓存失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  persistAccounts(accountKeys) {
    for (const accountKey of accountKeys ?? [])
      this.persistAccount(accountKey);
  }

  sweep() {
    const now = this.now();
    const affected = new Set();
    for (const [key, entry] of this.entries) {
      if (!entry.busy && now - entry.lastUsed > this.ttlMs) {
        entry.dropped = true;
        this.entries.delete(key);
        if (entry.accountKey)
          affected.add(entry.accountKey);
      }
    }
    for (const [responseId, record] of this.responses) {
      if (record.entry?.dropped || now - record.lastUsed > this.ttlMs) {
        this.responses.delete(responseId);
        if (record.entry?.accountKey)
          affected.add(record.entry.accountKey);
      }
    }
    for (const accountKey of this.trim())
      affected.add(accountKey);
    this.persistAccounts(affected);
  }

  trim() {
    const affected = new Set();
    while (this.entries.size > this.max) {
      let oldestKey = "";
      let oldest = Infinity;
      for (const [key, entry] of this.entries) {
        if (entry.busy)
          continue;
        if (entry.lastUsed < oldest) {
          oldest = entry.lastUsed;
          oldestKey = key;
        }
      }
      if (!oldestKey)
        break;
      const entry = this.entries.get(oldestKey);
      if (entry) {
        entry.dropped = true;
        if (entry.accountKey)
          affected.add(entry.accountKey);
      }
      this.entries.delete(oldestKey);
    }
    while (this.responses.size > this.max) {
      const oldest = this.responses.keys().next().value;
      if (oldest === undefined)
        break;
      const record = this.responses.get(oldest);
      if (record?.entry?.accountKey)
        affected.add(record.entry.accountKey);
      this.responses.delete(oldest);
    }
    return affected;
  }

  get(key) {
    this.sweep();
    return this.entries.get(key);
  }

  makeLease(key, entry) {
    let released = false;
    return {
      entry,
      busy: false,
      release: (options) => {
        if (released)
          return;
        released = true;
        this.release(key, entry, options);
      },
    };
  }

  notifyWaiters(key) {
    const queue = this.waiters.get(key);
    if (!queue || queue.size === 0)
      return;
    const next = queue.values().next().value;
    if (next) {
      queue.delete(next);
      if (queue.size === 0)
        this.waiters.delete(key);
      next();
    }
  }

  waitForRelease(key, remainingMs, signal) {
    if (signal?.aborted)
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    return new Promise((resolve, reject) => {
      let queue = this.waiters.get(key);
      if (!queue) {
        queue = new Set();
        this.waiters.set(key, queue);
      }
      let settled = false;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        queue.delete(wake);
        if (queue.size === 0)
          this.waiters.delete(key);
        if (onAbort && signal)
          signal.removeEventListener("abort", onAbort);
      };
      const wake = () => {
        if (settled)
          return;
        settled = true;
        cleanup();
        resolve();
      };
      let onAbort = null;
      if (signal) {
        onAbort = () => {
          if (settled)
            return;
          settled = true;
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      let timer = setTimeout(wake, Math.max(1, remainingMs));
      timer.unref?.();
      queue.add(wake);
    });
  }

  async acquire(key, { waitMs = 0, signal } = {}) {
    this.sweep();
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
    for (;;) {
      if (signal?.aborted)
        throw new DOMException("Aborted", "AbortError");
      const entry = this.entries.get(key);
      if (!entry) {
        const created = {
          key,
          jamId: "",
          busy: true,
          dropped: false,
          busyProbes: 0,
          interruptPending: false,
          generation: 0,
          lastUsed: this.now(),
        };
        this.entries.set(key, created);
        return this.makeLease(key, created);
      }
      if (!entry.busy) {
        entry.busy = true;
        return this.makeLease(key, entry);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        return { entry, busy: true, release: () => {} };
      await this.waitForRelease(key, remaining, signal);
    }
  }

  resetLocked(key, previous) {
    const current = this.entries.get(key);
    const affectedAccount = current?.accountKey || previous?.accountKey || "";
    if (previous)
      previous.dropped = true;
    if (current && current !== previous)
      current.dropped = true;
    const placeholder = {
      key,
      jamId: "",
      busy: true,
      dropped: false,
      busyProbes: 0,
      interruptPending: false,
      generation: 0,
      lastUsed: this.now(),
    };
    this.entries.set(key, placeholder);
    if (affectedAccount)
      this.persistAccount(affectedAccount);
    return this.makeLease(key, placeholder);
  }

  release(key, entry, { touch = true } = {}) {
    entry.busy = false;
    if (touch)
      entry.lastUsed = this.now();
    if (!entry.jamId && this.entries.get(key) === entry) {
      entry.dropped = true;
      this.entries.delete(key);
    }
    this.notifyWaiters(key);
  }

  bind(key, patch) {
    const previous = this.entries.get(key);
    const affected = new Set();
    if (previous) {
      previous.dropped = true;
      if (previous.accountKey)
        affected.add(previous.accountKey);
    }
    const entry = {
      key,
      jamId: "",
      busy: false,
      dropped: false,
      generation: this.nextGeneration++,
      lastUsed: this.now(),
      ...patch,
    };
    this.entries.set(key, entry);
    for (const accountKey of this.trim())
      affected.add(accountKey);
    if (entry.accountKey)
      affected.add(entry.accountKey);
    this.persistAccounts(affected);
    return entry;
  }

  bindIfCurrent(key, entry, patch) {
    if (!entry || this.entries.get(key) !== entry)
      return false;
    const previousAccountKey = entry.accountKey;
    Object.assign(entry, patch, { busy: false, dropped: false, lastUsed: this.now() });
    if (!entry.generation)
      entry.generation = this.nextGeneration++;
    const affected = new Set();
    if (previousAccountKey)
      affected.add(previousAccountKey);
    if (entry.accountKey)
      affected.add(entry.accountKey);
    this.persistAccounts(affected);
    return true;
  }

  dropIfCurrent(key, entry) {
    if (!entry || this.entries.get(key) !== entry)
      return false;
    entry.dropped = true;
    this.entries.delete(key);
    if (entry.accountKey)
      this.persistAccount(entry.accountKey);
    this.notifyWaiters(key);
    return true;
  }

  drop(key) {
    const entry = this.entries.get(key);
    if (entry)
      entry.dropped = true;
    this.entries.delete(key);
    if (entry?.accountKey)
      this.persistAccount(entry.accountKey);
    this.notifyWaiters(key);
  }

  bindResponse(responseId, entry) {
    if (!responseId || !entry)
      return;
    this.responses.delete(responseId);
    this.responses.set(responseId, { entry, lastUsed: this.now() });
    const affected = this.trim();
    if (entry.accountKey)
      affected.add(entry.accountKey);
    this.persistAccounts(affected);
  }

  getResponse(responseId, scope) {
    this.sweep();
    const record = this.responses.get(responseId);
    if (!record)
      return undefined;
    if (record.entry?.dropped) {
      this.responses.delete(responseId);
      if (record.entry?.accountKey)
        this.persistAccount(record.entry.accountKey);
      return undefined;
    }
    if (scope && ((scope.accountKey && record.entry?.accountKey !== scope.accountKey) || (scope.orgId && record.entry?.orgId !== scope.orgId)))
      return undefined;
    return record.entry;
  }
}
