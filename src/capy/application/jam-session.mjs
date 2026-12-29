export class EventQueue {
  items = [];
  waiters = [];
  closed = false;
  error = null;
  push(item) {
    if (this.closed)
      return;
    const waiter = this.waiters.shift();
    if (waiter)
      waiter.resolve({ value: item, done: false });
    else
      this.items.push(item);
  }
  fail(error) {
    if (this.closed)
      return;
    this.error = error;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.reject(error);
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0))
      waiter.resolve({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length > 0)
          return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.error)
          return Promise.reject(this.error);
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: async () => {
        this.close();
        return { value: undefined, done: true };
      }
    };
  }
}

export class JamSession {
  jamId;
  realtime;
  token;
  refreshToken;
  accountKey;
  isIdlePaused;
  queue = new EventQueue();
  controller = new AbortController();
  iterator = null;
  pump = null;
  closed = false;
  subscribed = false;
  resolveSubscribed = null;
  subscribedPromise = new Promise((resolve) => {
    this.resolveSubscribed = resolve;
  });
  constructor(options) {
    this.jamId = options.jamId;
    this.realtime = options.realtime;
    this.token = options.token;
    this.refreshToken = options.refreshToken;
    this.accountKey = options.accountKey ?? "";
    this.isIdlePaused = typeof options.isIdlePaused === "function" ? options.isIdlePaused : undefined;
  }
  start() {
    if (this.iterator || this.closed)
      return;
    this.iterator = this.realtime.stream({
      token: this.token,
      refreshToken: this.refreshToken,
      jamId: this.jamId,
      accountKey: this.accountKey,
      signal: this.controller.signal,
      ...this.isIdlePaused ? { isIdlePaused: this.isIdlePaused } : {},
      onSubscribed: () => {
        this.subscribed = true;
        this.resolveSubscribed?.();
      }
    })[Symbol.asyncIterator]();
    this.pump = (async () => {
      try {
        for (;; ) {
          const step = await this.iterator.next();
          if (step.done)
            break;
          this.queue.push(step.value);
          if (step.value.type === "done" || step.value.type === "error" || step.value.type === "failed")
            break;
        }
      } catch (error) {
        if (!this.closed)
          this.queue.fail(error);
      } finally {
        this.resolveSubscribed?.();
        if (!this.closed)
          this.queue.close();
      }
    })();
  }
  push(event) {
    if (!this.closed)
      this.queue.push(event);
  }
  async waitSubscribed(timeoutMs = 5000, signal) {
    if (signal?.aborted)
      throw new DOMException("Aborted", "AbortError");
    if (this.subscribed || this.closed)
      return this.subscribed;
    let timer = null;
    let onAbort = null;
    try {
      const racers = [
        this.subscribedPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(1, timeoutMs));
          timer.unref?.();
        })
      ];
      if (signal) {
        racers.push(new Promise((_resolve, reject) => {
          onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
        }));
      }
      await Promise.race(racers);
    } finally {
      if (timer)
        clearTimeout(timer);
      if (onAbort && signal)
        signal.removeEventListener("abort", onAbort);
    }
    return this.subscribed;
  }
  teardown(error) {
    if (this.closed)
      return;
    this.closed = true;
    this.resolveSubscribed?.();
    this.controller.abort();
    try {
      this.iterator?.return?.();
    } catch {}
    if (error !== undefined)
      this.queue.fail(error);
    else
      this.queue.close();
  }
  fail(error) {
    this.teardown(error);
  }
  close() {
    this.teardown();
  }
}
