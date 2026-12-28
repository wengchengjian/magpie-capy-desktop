import { accountKey } from "../domain/account.mjs";
import { SharedInflight } from "./shared-inflight.mjs";

export class DeviceUseCase {
  runtime;
  inflight = new SharedInflight();
  constructor(runtime) {
    this.runtime = runtime;
  }
  async ensure(session, signal) {
    const key = accountKey(session);
    return await this.inflight.run(key, (sharedSignal) => this.runtime.ensure(session, sharedSignal), signal);
  }
  peek(session) {
    return this.runtime.peek(session);
  }
  async storedId(session) {
    return await this.runtime.storedId?.(session) ?? "";
  }
  async owns(session, deviceId) {
    return await this.runtime.owns?.(session, deviceId) ?? false;
  }
  bindWorkspace(session, jamId, root) {
    this.runtime.bindWorkspace?.(session, jamId, root);
  }
  noteSuspended(session) {
    this.runtime.noteSuspended?.(session);
  }
  close() {
    this.inflight.clear();
    this.runtime.close();
  }
}
