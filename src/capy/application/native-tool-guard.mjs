const DEFAULT_GUARD_TTL_MS = 30 * 60_000;
const DEFAULT_GUARD_MAX = 256;

export class NativeToolGuard {
  blocked = new Map;
  ttlMs;
  max;
  now;
  constructor(options = {}) {
    this.ttlMs = Math.max(1000, Number(options.ttlMs) || DEFAULT_GUARD_TTL_MS);
    this.max = Math.max(1, Number(options.max) || DEFAULT_GUARD_MAX);
    this.now = options.now ?? (() => Date.now());
  }
  sweep() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.blocked) {
      if (entry.at < cutoff)
        this.blocked.delete(key);
    }
    while (this.blocked.size > this.max) {
      const oldest = this.blocked.keys().next().value;
      if (oldest === undefined)
        break;
      this.blocked.delete(oldest);
    }
  }
  block(jamId, reason) {
    if (!jamId)
      return;
    const key = String(jamId);
    this.blocked.delete(key);
    this.blocked.set(key, { reason: String(reason ?? ""), at: this.now() });
    this.sweep();
  }
  unblock(jamId) {
    if (jamId)
      this.blocked.delete(String(jamId));
  }
  reasonOf(jamId) {
    if (!jamId)
      return "";
    const key = String(jamId);
    const entry = this.blocked.get(key);
    if (!entry)
      return "";
    if (this.now() - entry.at > this.ttlMs) {
      this.blocked.delete(key);
      return "";
    }
    return entry.reason;
  }
  isBlocked(jamId) {
    return Boolean(this.reasonOf(jamId));
  }
}
