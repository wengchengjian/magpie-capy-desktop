export class NativeToolGuard {
  blocked = new Map;
  block(jamId, reason) {
    if (!jamId)
      return;
    this.blocked.set(String(jamId), String(reason ?? ""));
  }
  unblock(jamId) {
    if (jamId)
      this.blocked.delete(String(jamId));
  }
  reasonOf(jamId) {
    if (!jamId)
      return "";
    return this.blocked.get(String(jamId)) ?? "";
  }
  isBlocked(jamId) {
    return Boolean(this.reasonOf(jamId));
  }
}
