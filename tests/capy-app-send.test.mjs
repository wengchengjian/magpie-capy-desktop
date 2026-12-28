import assert from "node:assert/strict";
import test from "node:test";
import { CapyAppClient } from "../src/capy/adapters/capy/app-client.mjs";
import { FALLBACK_DESKTOP_VERSION, UA } from "../src/capy/adapters/capy/client-version.mjs";
import { CapyError } from "../src/capy/domain/errors.mjs";

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("CapyAppClient.sendMessage：POST /jams/{id}/message，带 model / files / clientKey / delivery", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({ id: "msg_1", deduped: false }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const clientId = "0123456789abcdef0123456789abcdef";
  const result = await app.sendMessage("jwt-token", "org_1", "jam_1", {
    text: "hello",
    modelId: "anthropic/claude-fable-5",
    reasoningMode: "high",
    files: [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }],
    clientKey: "client-key-1",
  }, undefined, clientId);
  assert.deepEqual(result, { id: "msg_1", deduped: false });
  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, "https://api.capy.ai/app/orgs/org_1/jams/jam_1/message");
  assert.equal(call.init.method, "POST");
  const body = JSON.parse(call.init.body);
  assert.equal(body.text, "hello");
  assert.deepEqual(body.model, { modelId: "anthropic/claude-fable-5", reasoningMode: "high" });
  assert.deepEqual(body.files, [{ fileId: "file_1", name: "a.png", mediaType: "image/png", sizeBytes: 3 }]);
  assert.equal(body.clientKey, "client-key-1");
  assert.equal(body.delivery, "queue");
  assert.deepEqual(body.mentions, []);
  assert.equal(body.editOf, null);
  assert.equal(body.switchTo, null);
  assert.equal(body.retryOf, null);
  assert.equal(call.init.headers["x-capy-client-id"], clientId);
  assert.equal(call.init.headers["user-agent"], UA);
});

test("CapyAppClient.sendMessage：最小载荷显式 null/空数组并生成 clientKey，404 保留 NotFound 细节", async () => {
  const fetchImpl = fakeFetch(async () => jsonResponse({ id: "msg_2", deduped: true }));
  const app = new CapyAppClient(fetchImpl, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  const result = await app.sendMessage("jwt-token", "org_1", "jam_1", { text: "hi" }, undefined, "0123456789abcdef0123456789abcdef");
  assert.deepEqual(result, { id: "msg_2", deduped: true });
  const body = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(body.text, "hi");
  assert.equal(body.delivery, "queue");
  assert.equal(body.model, null);
  assert.equal(body.files, null);
  assert.deepEqual(body.mentions, []);
  assert.equal(body.editOf, null);
  assert.equal(body.switchTo, null);
  assert.equal(body.retryOf, null);
  assert.equal(typeof body.clientKey, "string");
  assert.ok(body.clientKey.length > 0);

  const missingFetch = fakeFetch(async () => jsonResponse({}, 404));
  const missingApp = new CapyAppClient(missingFetch, undefined, { currentVersion: async () => FALLBACK_DESKTOP_VERSION });
  await assert.rejects(
    () => missingApp.sendMessage("jwt-token", "org_1", "jam_missing", { text: "hi" }),
    (error) => error instanceof CapyError && error.kind === "upstream_error" && error.detail === "NotFound",
  );
});
