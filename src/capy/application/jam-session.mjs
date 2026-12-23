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
  }
  start() {
    if (this.iterator || this.closed)
      return;
    this.iterator = this.realtime.stream({
      token: this.token,
      refreshToken: this.refreshToken,
      jamId: this.jamId,
      signal: this.controller.signal,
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
        if (!this.closed)
          this.queue.close();
      }
    })();
  }
  push(event) {
    if (!this.closed)
      this.queue.push(event);
  }
  async waitSubscribed(timeoutMs = 5000) {
    if (this.subscribed || this.closed)
      return this.subscribed;
    let timer = null;
    try {
      await Promise.race([
        this.subscribedPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(1, timeoutMs));
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer)
        clearTimeout(timer);
    }
    return this.subscribed;
  }
  close() {
    if (this.closed)
      return;
    this.closed = true;
    this.controller.abort();
    try {
      this.iterator?.return?.();
    } catch {}
    this.queue.close();
  }
}
