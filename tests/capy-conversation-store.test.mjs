import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationRegistry, hashMessages } from "../src/capy/application/conversation.mjs";
import { FileConversationStore } from "../src/capy/adapters/capy/conversation-store.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "capy-conversation-"));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("FileConversationStore：按账号落盘并恢复线程与响应映射", () => {
  const dir = tempDir();
  try {
    const now = 1_700_000_000_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 60_000, max: 10, now: () => now, store });
    const entry = registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "user_1@org_1",
      orgId: "org_1",
      modelId: "m",
      targetKey: "t",
      sentCount: 3,
      prefixHash: hashMessages([{ role: "user", content: "hi" }]),
      toolHash: "",
      needsProbe: false,
      lastUsed: now,
    });
    registry.bindResponse("resp_1", entry);

    const files = fs.readdirSync(dir).filter((name) => name.startsWith("threads-") && name.endsWith(".json"));
    assert.equal(files.length, 1);
    assert.match(files[0], /user_1_org_1/u);

    const restored = new ConversationRegistry({
      ttlMs: 60_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir }),
    });
    const loaded = restored.get("key_1");
    assert.equal(loaded.jamId, "jam_1");
    assert.equal(loaded.sentCount, 3);
    assert.equal(loaded.busy, false);
    assert.equal(restored.getResponse("resp_1"), loaded);
    assert.equal(restored.getResponse("resp_1", { accountKey: "other@org_1", orgId: "org_1" }), undefined);
    assert.equal(restored.getResponse("resp_1", { accountKey: "user_1@org_1", orgId: "org_1" }), loaded);
  } finally {
    cleanup(dir);
  }
});

test("FileConversationStore：过期条目不恢复，损坏文件跳过并告警", () => {
  const dir = tempDir();
  try {
    let now = 1_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 1_000, max: 10, now: () => now, store });
    const entry = registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "a@o",
      orgId: "o",
      modelId: "m",
      targetKey: "",
      lastUsed: now,
    });
    registry.bindResponse("resp_1", entry);
    now += 1_001;

    const restored = new ConversationRegistry({
      ttlMs: 1_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir }),
    });
    assert.equal(restored.get("key_1"), undefined);
    assert.equal(restored.getResponse("resp_1"), undefined);

    fs.writeFileSync(path.join(dir, "threads-broken.json"), "{not json", "utf8");
    const warnings = [];
    const broken = new ConversationRegistry({
      ttlMs: 1_000,
      max: 10,
      now: () => now,
      store: new FileConversationStore({ dir, onWarn: (message) => warnings.push(message) }),
    });
    assert.equal(broken.get("key_1"), undefined);
    assert.equal(warnings.length, 1);
  } finally {
    cleanup(dir);
  }
});

test("FileConversationStore：最后一个条目删除后移除账号文件", () => {
  const dir = tempDir();
  try {
    const now = 1_700_000_000_000;
    const store = new FileConversationStore({ dir });
    const registry = new ConversationRegistry({ ttlMs: 60_000, max: 10, now: () => now, store });
    registry.bind("key_1", {
      jamId: "jam_1",
      accountKey: "user_1@org_1",
      orgId: "org_1",
      modelId: "m",
      targetKey: "",
      lastUsed: now,
    });
    const file = store.fileOf("user_1@org_1");
    assert.equal(fs.existsSync(file), true);
    registry.drop("key_1");
    assert.equal(fs.existsSync(file), false);
  } finally {
    cleanup(dir);
  }
});
