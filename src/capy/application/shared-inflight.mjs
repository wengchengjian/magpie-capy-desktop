export function raceWithSignal(promise, signal) {
  if (!signal)
    return promise;
  if (signal.aborted)
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export class SharedInflight {
  entries = new Map();
  async run(key, fn, signal) {
    if (signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    let slot = this.entries.get(key);
    if (!slot) {
      const controller = new AbortController();
      slot = { controller, waiters: 0, promise: null };
      const execute = async () => await fn(controller.signal);
      slot.promise = execute().finally(() => {
        if (this.entries.get(key) === slot)
          this.entries.delete(key);
      });
      slot.promise.catch(() => {});
      this.entries.set(key, slot);
    }
    slot.waiters += 1;
    try {
      return await raceWithSignal(slot.promise, signal);
    } finally {
      slot.waiters -= 1;
      if (slot.waiters === 0 && this.entries.get(key) === slot) {
        slot.controller.abort();
      }
    }
  }
  clear() {
    for (const slot of this.entries.values())
      slot.controller.abort();
    this.entries.clear();
  }
}
