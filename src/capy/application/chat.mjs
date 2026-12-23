import { accountKey } from "../domain/account.mjs";
import { buildDeltaPrompt, buildPrompt, PROMPT_CHAR_LIMIT, textOfContent } from "../domain/chat.mjs";
import { CapyError, isAccountSuspended } from "../domain/errors.mjs";
import { DeviceUseCase } from "./device.mjs";
import { conversationKeyOf, hashMessages, lastUserText } from "./conversation.mjs";
import { PublicSseNormalizer } from "./stream.mjs";
import { forcedToolName, isBridgeableHandler, nativeToolCode, parseClientTools, rewriteCapyTools } from "./tool-bridge.mjs";
const JWT_TTL_MS = 50000;
const MAX_JWT_ENTRIES = 128;
const STALE_PROBE_MS = 90_000;

export class ChatUseCase {
  options;
  jwtCache = new Map;
  jwtInflight = new Map;
  constructor(options) {
    this.options = options;
  }
  async resolveTarget(session, jwt, run) {
    if (this.options.projectId || this.options.workspace || this.options.deviceId) {
      return {
        projectId: this.options.projectId,
        deviceId: this.options.deviceId,
        workspace: this.options.workspace,
      };
    }
    if (!run.workDir || !this.options.workspaceResolver)
      return undefined;
    const headlessDeviceId = await this.options.device.storedId?.(session)
      || this.options.device.peek?.(session)?.id
      || "";
    return await this.options.workspaceResolver
      .resolve(session, jwt, run.workDir, run.signal, { headlessDeviceId })
      .catch(() => undefined);
  }
  registerBridgeContext(jamId, session, jwt, request, clientTools, reason) {
    const hub = this.options.toolBridge;
    if (!hub || !jamId)
      return null;
    const context = hub.register(jamId, {
      clientTools,
      toolChoice: request.toolChoice,
      parallel: request.parallelToolCalls !== false,
      onTimeout: () => {
        this.dropThreadForJam(jamId);
        void this.interruptJamForTimeout(session, jamId);
      }
    });
    const names = (context?.clientTools ?? clientTools).map((tool) => tool.name);
    const blockReason = names.length > 0
      ? `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${names.join(", ")}），请通过 JSON 信封调用它们，不要调用 Capy 原生工具。`
      : reason;
    this.options.nativeToolGuard?.block(jamId, blockReason);
    return context;
  }
  dropThreadForJam(jamId) {
    const conversations = this.options.conversations;
    if (!conversations || !jamId)
      return;
    for (const [key, entry] of [...conversations.entries]) {
      if (entry.jamId === jamId)
        conversations.dropIfCurrent(key, entry);
    }
  }
  async interruptJamForTimeout(session, jamId) {
    try {
      const jwt = await this.sessionJwt(session);
      await this.options.app.interruptJam(jwt, session.orgId, jamId, undefined, session.clientId);
    } catch {}
  }
  async* stream(session, request, run = {}) {
    const jwt = await this.sessionJwt(session, run.signal);
    const account = accountKey(session);
    const modelId = run.modelId ?? request.model;
    const toolInstruction = this.options.toolsEnabled ? this.options.tools.instruction(request.tools ?? [], request.toolChoice) : "";
    const toolHash = toolInstruction ? hashMessages([{ role: "system", content: toolInstruction }]) : "";
    const clientTools = parseClientTools(request.tools ?? []);
    const clientToolNames = new Set(clientTools.map((tool) => tool.name));
    const toolBridge = clientToolNames.size > 0;
    const nativeToolGuard = this.options.nativeToolGuard;
    const nativeToolBlockReason = toolBridge
      ? `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${[...clientToolNames].join(", ")}），必须通过 JSON 信封调用它们。不要调用 execute/read/write/edit/bash/wait 等 Capy 原生工具。请只回复一个 JSON 对象：{"tool_calls":[{"name":"<客户端工具名>","arguments":{...}}]}。`
      : "";
    const realtimeClient = this.options.realtime;
    const realtimeAvailable = Boolean(realtimeClient)
      && (typeof realtimeClient.isAvailable !== "function" || realtimeClient.isAvailable());
    const toolBridgeHub = this.options.toolBridge;
    let toolBridgeActive = Boolean(toolBridgeHub && clientTools.length > 0 && realtimeAvailable);
    const pendingCallIdsOf = (jamId) => new Set((toolBridgeHub?.pendingFor(jamId) ?? []).map((pending) => pending.callId));
    const matchedToolResultsOf = (messages, jamId) => {
      const pending = pendingCallIdsOf(jamId);
      if (pending.size === 0)
        return [];
      return (messages ?? []).filter((message) => message.role === "tool" && typeof message.toolCallId === "string" && pending.has(message.toolCallId));
    };
    const reuseAllowed = Boolean(
      this.options.conversations
      && this.options.reuseEnabled !== false
      && realtimeAvailable
    );
    const hadReuseEntry = Boolean(run.reuseEntry);
    let reuseEntry = run.reuseEntry;
    if (reuseEntry && (!reuseAllowed || reuseEntry.accountKey !== account || reuseEntry.orgId !== session.orgId || !reuseEntry.jamId || reuseEntry.dropped))
      reuseEntry = undefined;
    if (hadReuseEntry && !reuseEntry) {
      if (!reuseAllowed) {
        if (this.options.reuseEnabled === false)
          throw new CapyError("invalid_request", "线程复用已关闭，请重发完整对话历史");
        if (!realtimeAvailable)
          throw new CapyError("upstream_unavailable", "Responses 会话复用需要实时通道，当前不可用");
        throw new CapyError("invalid_request", "线程复用当前不可用，请重发完整对话历史");
      }
      throw new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
    }

    let target;
    let targetKey;
    let useHeadless;
    let device = null;
    let deviceId = "";
    let projectId;
    let workspace;
    let key = "";
    let acquired = null;
    let entry = null;
    let reused = false;
    let deltaMessages = request.messages;
    let sentCount = 0;
    let prefixHash = "";
    let release = () => {};
    let startGeneration = 0;
    let reuseFailure = null;

    if (reuseEntry) {
      target = reuseEntry.target;
      targetKey = reuseEntry.targetKey;
      useHeadless = reuseEntry.useHeadless === true;
      device = useHeadless ? await this.options.device.ensure(session, run.signal) : null;
      deviceId = target?.deviceId || device?.id || "";
      projectId = target?.projectId;
      workspace = target?.workspace;
      key = reuseEntry.key ?? run.conversationKey ?? "";
      if (key && this.options.conversations) {
        acquired = await this.options.conversations.acquire(key, { waitMs: 1500 });
        release = acquired.release;
        startGeneration = acquired.entry?.generation ?? 0;
        if (acquired.busy) {
          reuseFailure = new CapyError("upstream_unavailable", "会话正在处理中，请稍后重试");
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        } else if (acquired.entry !== reuseEntry || reuseEntry.dropped) {
          reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程已失效，请重发完整对话历史");
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        }
      }
      if (reuseEntry) {
        let alive = true;
        const pendingToolResults = matchedToolResultsOf(request.messages, reuseEntry.jamId);
        if (pendingToolResults.length === 0 && (reuseEntry.needsProbe === true || this.options.clock.now() - reuseEntry.lastUsed > STALE_PROBE_MS)) {
          const state = await this.threadState(jwt, session.orgId, reuseEntry.jamId, run.signal, session.clientId);
          if (state === "idle" || state === "failed") {
            alive = true;
          } else if (state === "missing") {
            alive = false;
            reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
          } else if (state === "aborted") {
            release();
            release = () => {};
            acquired = null;
            throw new DOMException("Aborted", "AbortError");
          } else {
            alive = false;
            reuseFailure = new CapyError("upstream_unavailable", state === "waiting" ? "会话正在等待人工处理，请稍后重试" : "会话正在处理中，请稍后重试");
          }
        }
        if (alive) {
          entry = reuseEntry;
          reused = true;
          deltaMessages = request.messages;
          sentCount = 0;
        } else {
          if (!reuseFailure)
            reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
          if (reuseFailure.kind === "invalid_request") {
            if (key)
              this.options.conversations?.dropIfCurrent(key, reuseEntry);
            else
              reuseEntry.dropped = true;
          }
          release();
          release = () => {};
          acquired = null;
          reuseEntry = undefined;
        }
      }
    }
    if (hadReuseEntry && !reuseEntry)
      throw reuseFailure ?? new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
    if (!reuseEntry) {
      const deltaConversation = run.deltaInput === true && Boolean(run.conversation?.conversationId);
      if (deltaConversation && !reuseAllowed) {
        if (this.options.reuseEnabled === false)
          throw new CapyError("invalid_request", "线程复用已关闭，请重发完整对话历史");
        if (!realtimeAvailable)
          throw new CapyError("upstream_unavailable", "Responses 会话复用需要实时通道，当前不可用");
        throw new CapyError("invalid_request", "线程复用当前不可用，请重发完整对话历史");
      }
      target = await this.resolveTarget(session, jwt, run);
      targetKey = targetKeyOf(target);
      const targetDeviceId = target?.deviceId;
      useHeadless = !targetDeviceId || await this.options.device.owns?.(session, targetDeviceId);
      device = useHeadless ? await this.options.device.ensure(session, run.signal) : null;
      deviceId = targetDeviceId || device.id;
      projectId = target?.projectId;
      workspace = target?.workspace;
      if (reuseAllowed) {
        key = run.conversationKey || conversationKeyOf({
          accountKey: account,
          orgId: session.orgId,
          modelId,
          targetKey,
          conversation: run.conversation,
          messages: request.messages,
          allowShort: toolBridgeActive,
        });
        if (key) {
          acquired = await this.options.conversations.acquire(key, { waitMs: 1500 });
          release = acquired.release;
          startGeneration = acquired.entry?.generation ?? 0;
          if (acquired.busy) {
            reuseFailure = new CapyError("upstream_unavailable", "会话正在处理中，请稍后重试");
            release();
            release = () => {};
            acquired = null;
          } else if (acquired.entry?.jamId) {
            const candidate = acquired.entry;
            const exactDuplicate = !run.deltaInput
              && request.messages.length > 0
              && request.messages.length === candidate.sentCount
              && hashMessages(request.messages) === candidate.prefixHash;
            const valid = candidate.accountKey === account
              && candidate.orgId === session.orgId
              && candidate.modelId === modelId
              && candidate.targetKey === targetKey
              && (run.deltaInput || exactDuplicate || (request.messages.length > candidate.sentCount
                && hashMessages(request.messages.slice(0, candidate.sentCount)) === candidate.prefixHash));
            if (valid) {
              let alive = true;
              const pendingToolResults = matchedToolResultsOf(request.messages, candidate.jamId);
              if (pendingToolResults.length === 0 && (candidate.needsProbe === true || this.options.clock.now() - candidate.lastUsed > STALE_PROBE_MS)) {
                const state = await this.threadState(jwt, session.orgId, candidate.jamId, run.signal, session.clientId);
                if (state === "idle" || state === "failed") {
                  alive = true;
                } else if (state === "missing") {
                  alive = false;
                } else if (state === "aborted") {
                  release();
                  release = () => {};
                  acquired = null;
                  throw new DOMException("Aborted", "AbortError");
                } else {
                  alive = false;
                  reuseFailure = new CapyError("upstream_unavailable", state === "waiting" ? "会话正在等待人工处理，请稍后重试" : "会话正在处理中，请稍后重试");
                }
              }
              if (alive) {
                entry = candidate;
                reused = true;
                if (run.deltaInput) {
                  deltaMessages = request.messages;
                  sentCount = 0;
                  prefixHash = "";
                } else if (exactDuplicate) {
                  deltaMessages = request.messages.slice(-1);
                  sentCount = candidate.sentCount;
                  prefixHash = candidate.prefixHash;
                } else {
                  deltaMessages = request.messages.slice(candidate.sentCount);
                  sentCount = candidate.sentCount;
                  prefixHash = candidate.prefixHash;
                }
              } else if (reuseFailure) {
                release();
                release = () => {};
                acquired = null;
              } else {
                this.options.conversations.drop(key);
                if (deltaConversation) {
                  reuseFailure = new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
                  release();
                  release = () => {};
                  acquired = null;
                }
              }
            } else {
              this.options.conversations.drop(key);
              if (deltaConversation) {
                reuseFailure = new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
                release();
                release = () => {};
                acquired = null;
              }
            }
          }
        }
      }
      if (reuseFailure)
        throw reuseFailure;
    }

    let thread;
    let finalized = false;
    let abandonThread = false;
    let completedNormally = false;
    let guardSticky = false;
    let heldToolEmitted = false;
    const finalizeThread = (keepForTool = false, keepForError = false) => {
      if (finalized)
        return;
      finalized = true;
      if (abandonThread) {
        if (reused && entry && !entry.dropped) {
          if (key)
            this.options.conversations?.dropIfCurrent(key, entry);
          else
            entry.dropped = true;
        }
        release();
        return;
      }
      const now = this.options.clock.now();
      const sentCountNow = request.messages.length;
      const prefixHashNow = hashMessages(request.messages);
      const errorSentCount = Math.max(0, request.messages.length - 1);
      const errorPrefixHash = hashMessages(request.messages.slice(0, errorSentCount));
      const needsProbe = keepForTool || keepForError ? true : run.toolCallDetected === true || run.needsProbe === true;
      let boundEntry = null;
      if (reused && entry && !entry.dropped) {
        const patch = { toolHash, modelId, needsProbe, heldTool: keepForTool, lastUsed: now };
        if (keepForTool || (!keepForError && !run.reuseEntry && !run.deltaInput)) {
          patch.sentCount = sentCountNow;
          patch.prefixHash = prefixHashNow;
        }
        if (key && this.options.conversations?.bindIfCurrent(key, entry, patch))
          boundEntry = entry;
        else if (!key) {
          Object.assign(entry, patch);
          boundEntry = entry;
        }
      } else if (!reused && reuseAllowed) {
        const bindKey = key || (!keepForError && run.responseId ? `resp:${run.responseId}` : "");
        if (bindKey && this.options.conversations) {
          const current = this.options.conversations.get(bindKey);
          if (!current || current.generation <= startGeneration) {
            const patch = {
              jamId: thread.id,
              accountKey: account,
              orgId: session.orgId,
              modelId,
              targetKey,
              target,
              useHeadless,
              sentCount: keepForError ? errorSentCount : sentCountNow,
              prefixHash: keepForError ? errorPrefixHash : prefixHashNow,
              toolHash,
              needsProbe,
              heldTool: keepForTool,
              lastUsed: now,
            };
            if (current && acquired && !acquired.busy && current === acquired.entry) {
              if (this.options.conversations.bindIfCurrent(bindKey, current, patch))
                boundEntry = current;
            } else {
              boundEntry = this.options.conversations.bind(bindKey, patch);
            }
          }
        }
      }
      if (!keepForError && run.responseId && this.options.conversations && boundEntry && !boundEntry.dropped)
        this.options.conversations.bindResponse(run.responseId, boundEntry);
      release();
    };
    try {
    let prompt = "";
    const deltaText = () => {
      const hasNonUser = deltaMessages.some((message) => message.role !== "user");
      return !hasNonUser && lastUserText(deltaMessages) ? lastUserText(deltaMessages) : buildDeltaPrompt(deltaMessages, 0);
    };
    const matchedToolResults = reused && entry ? matchedToolResultsOf(deltaMessages, entry.jamId) : [];
    const continuation = matchedToolResults.length > 0;
    if (continuation && toolBridgeHub && realtimeAvailable)
      toolBridgeActive = true;
    if (reused) {
      if (continuation) {
        prompt = "";
      } else if (entry.toolHash && !toolHash) {
        if (run.reuseEntry || run.deltaInput) {
          prompt = deltaText();
          prompt += "\n\n本轮没有提供工具，请直接回答，不要调用任何工具。";
        } else {
          reused = false;
          entry = null;
        }
      } else if (deltaMessages.length === 0) {
        if (run.reuseEntry)
          throw new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
        if (run.deltaInput && run.conversation?.conversationId)
          throw new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
        reused = false;
        entry = null;
      } else if ((request.tools ?? []).length > 0) {
        prompt = buildDeltaPrompt(deltaMessages, 0);
        if (toolInstruction && toolHash !== entry.toolHash)
          prompt += `\n\n${toolInstruction}`;
        else if (toolInstruction)
          prompt += `\n\n提醒：Capy 原生工具已禁用；请只用 JSON 信封 {"tool_calls":[...]} 调用客户端工具。`;
      } else {
        prompt = deltaText();
      }
    }
    if (!reused) {
      prompt = buildPrompt(request.messages, { toolInstruction, nonce: this.options.ids.uuid() });
    }
    if (prompt.length > PROMPT_CHAR_LIMIT)
      throw new CapyError("invalid_request", `提示词超过 ${PROMPT_CHAR_LIMIT} 字符上限，请缩短对话历史后重试`);

    if (reused) {
      if (continuation) {
        if (toolBridgeActive)
          this.registerBridgeContext(entry.jamId, session, jwt, request, clientTools, nativeToolBlockReason);
        thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
      } else {
      if (toolBridgeActive) {
        toolBridgeHub.failAll(entry.jamId, "调用方没有回传工具结果，请重新发起。");
        this.registerBridgeContext(entry.jamId, session, jwt, request, clientTools, nativeToolBlockReason);
      } else if (toolBridge) {
        nativeToolGuard?.block(entry.jamId, nativeToolBlockReason);
      } else {
        nativeToolGuard?.unblock(entry.jamId);
      }
      try {
        await this.options.app.sendMessage(jwt, session.orgId, entry.jamId, {
          text: prompt,
          modelId,
          ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
          ...run.files && run.files.length > 0 ? { files: run.files } : {},
          clientKey: this.options.ids.uuid(),
        }, run.signal, session.clientId);
        thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
      } catch (error) {
        if (toolBridgeActive)
          toolBridgeHub.unregister(entry.jamId, "发送消息失败");
        if (toolBridge)
          nativeToolGuard?.unblock(entry.jamId);
        if (isReusableThreadError(error)) {
          if (key)
            this.options.conversations?.dropIfCurrent(key, entry);
          else if (entry)
            entry.dropped = true;
          acquired = null;
          release = () => {};
          reused = false;
          entry = null;
          if (run.reuseEntry)
            throw new CapyError("invalid_request", "previous_response_id 对应的线程已不存在，请重发完整对话历史");
          if (run.deltaInput && run.conversation?.conversationId)
            throw new CapyError("invalid_request", "conversation 对应的线程已不存在，请重发完整对话历史");
          prompt = buildPrompt(request.messages, { toolInstruction, nonce: this.options.ids.uuid() });
        } else {
          throw error;
        }
      }
      }
    }
    if (!reused) {
      const jamId = `jam_${this.options.ids.ulid()}`;
      const create = async (promptVariant) => {
        const requestId = this.options.ids.ulid();
        if (toolBridgeActive)
          this.registerBridgeContext(jamId, session, jwt, request, clientTools, nativeToolBlockReason);
        else if (toolBridge)
          nativeToolGuard?.block(jamId, nativeToolBlockReason);
        if (useHeadless && workspace?.kind === "linked" && workspace.root)
          this.options.device.bindWorkspace?.(session, jamId, workspace.root);
        try {
          return await this.options.app.createJam(jwt, session.orgId, {
            jamId,
            requestId,
            clientKey: requestId,
            message: prompt,
            modelId,
            deviceId,
            ...projectId ? { projectId } : {},
            ...workspace ? { workspace } : {},
            ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
            ...run.files && run.files.length > 0 ? { files: run.files } : {},
            ...promptVariant ? { promptVariant } : {}
          }, run.signal, session.clientId);
        } catch (error) {
          if (toolBridgeActive)
            toolBridgeHub.unregister(jamId, "创建线程失败");
          if (toolBridge)
            nativeToolGuard?.unblock(jamId);
          throw error;
        }
      };
      try {
        thread = await create(run.promptVariant);
      } catch (error) {
        if (isAccountSuspended(error)) {
          this.options.device.noteSuspended?.(session);
          throw error;
        }
        if (run.promptVariant === "minimal" && error instanceof CapyError && error.status === 403) {
          run.onVariantFallback?.();
          try {
            thread = await create();
          } catch (fallbackError) {
            if (isAccountSuspended(fallbackError))
              this.options.device.noteSuspended?.(session);
            throw fallbackError;
          }
        } else {
          throw error;
        }
      }
    }
    if (thread.primaryMachine.kind !== "device") {
      throw new CapyError("upstream_unavailable", "Capy 没有把线程放到设备（返回了云端机器）");
    }
    run.onThread?.(thread);
    if (run.signal?.aborted) {
      try {
        await this.options.app.interruptJam(jwt, session.orgId, thread.id, undefined, session.clientId);
      } catch {}
      throw new DOMException("Aborted", "AbortError");
    }
    let detailPromise = null;
    if (!reused) {
      const createBlocked = askError(thread);
      if (createBlocked)
        throw createBlocked;
      if (thread.ask === undefined) {
        detailPromise = this.options.app.getJam(jwt, session.orgId, thread.id, run.signal, session.clientId)
          .catch((error) => {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            throw error;
          });
      }
    }
    const realtime = this.options.realtime;
    let realtimeIterator = null;
    let realtimeFirst = null;
    let toolBridgeSession = null;
    if (toolBridgeActive && realtime) {
      toolBridgeSession = toolBridgeHub.sessionFor(thread.id, {
        realtime,
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal),
      });
      if (continuation) {
        await toolBridgeSession.waitSubscribed();
        const newUserText = deltaMessages
          .filter((message) => message.role === "user")
          .map((message) => textOfContent(message.content).trim())
          .filter(Boolean)
          .join("\n\n");
        const settled = new Set();
        matchedToolResults.forEach((message, index) => {
          const content = textOfContent(message.content);
          const suffix = index === matchedToolResults.length - 1 && newUserText
            ? `\n\nThe user added a message meanwhile:\n${newUserText}`
            : "";
          toolBridgeHub.settle(thread.id, message.toolCallId, {
            content: `${content}${suffix}`,
            isError: message.isError === true,
          });
          settled.add(message.toolCallId);
        });
        for (const pending of toolBridgeHub.pendingFor(thread.id)) {
          if (!settled.has(pending.callId))
            toolBridgeHub.fail(thread.id, pending.callId, "这个调用没有被调用方执行，请重新发起。");
        }
      }
    } else if (realtime) {
      realtimeIterator = realtime.stream({
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal),
        jamId: thread.id,
        signal: run.signal
      })[Symbol.asyncIterator]();
      realtimeFirst = realtimeIterator.next();
      realtimeFirst.catch(() => {});
    }
    if (detailPromise) {
      let detail;
      try {
        detail = await detailPromise;
      } catch (error) {
        await realtimeIterator?.return?.();
        if (toolBridgeSession) {
          toolBridgeHub.closeSession(thread.id);
          toolBridgeHub.unregister(thread.id, "读取线程失败");
          nativeToolGuard?.unblock(thread.id);
        }
        throw error;
      }
      const blocked = askError(detail);
      if (blocked) {
        await realtimeIterator?.return?.();
        if (toolBridgeSession) {
          toolBridgeHub.closeSession(thread.id);
          toolBridgeHub.unregister(thread.id, "线程阻塞");
          nativeToolGuard?.unblock(thread.id);
        }
        throw blocked;
      }
    }
    try {
      if (realtime) {
        let emitted = false;
        let emittedText = false;
        let reasoningText = "";
        let nativeToolSeen = false;
        let nativeToolCount = 0;
        const interruptThread = async () => {
          try {
            const interruptSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
              ? AbortSignal.timeout(5000)
              : undefined;
            await this.options.app.interruptJam(jwt, session.orgId, thread.id, interruptSignal, session.clientId);
            return true;
          } catch {
            return false;
          }
        };
        const promoteReasoning = () => {
          if (nativeToolSeen || emittedText || !reasoningText)
            return false;
          emittedText = true;
          return true;
        };
        const finishWithReasoning = function* (needsProbe = false) {
          if (needsProbe)
            run.needsProbe = true;
          completedNormally = true;
          finalizeThread();
          yield { type: "delta", text: reasoningText, fallback: true };
          yield { type: "done" };
        };
        const fallbackTimers = new Set();
        const clearFallbackTimers = () => {
          for (const timer of fallbackTimers)
            clearTimeout(timer);
          fallbackTimers.clear();
        };
        const emitHeldCalls = function* (calls) {
          clearFallbackTimers();
          heldToolEmitted = true;
          run.needsProbe = true;
          completedNormally = true;
          finalizeThread(true);
          yield { type: "tool", calls };
        };
        try {
          const events = toolBridgeSession
            ? toolBridgeSession.queue
            : (async function* () {
                try {
                  const step = await realtimeFirst;
                  if (step.done)
                    return;
                  yield step.value;
                  for (;; ) {
                    const next = await realtimeIterator.next();
                    if (next.done)
                      return;
                    yield next.value;
                  }
                } finally {
                  await realtimeIterator.return?.();
                }
              })();
          for await (const event of events) {
            if (event.type === "held_tool") {
              const calls = Array.isArray(event.calls) ? event.calls.filter((call) => call && typeof call.name === "string") : [];
              if (calls.length === 0)
                continue;
              yield* emitHeldCalls(calls);
              return;
            }
            if (event.type === "native_tool_fallback") {
              if (heldToolEmitted || request.toolChoice === "none")
                continue;
              abandonThread = true;
              const call = nativeToolCallOf(event.name, event.input, clientToolNames);
              const forced = forcedToolName(request.toolChoice);
              if (call && forced && call.name !== forced)
                continue;
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                return;
              }
              continue;
            }
            if (event.type === "native_tool") {
              nativeToolSeen = true;
              nativeToolCount += 1;
              run.needsProbe = true;
              if (toolBridgeActive) {
                if (isBridgeableHandler(event.name) || event.name === "execute") {
                  if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                    if (!await interruptThread())
                      guardSticky = true;
                    completedNormally = true;
                    finalizeThread();
                    yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                    return;
                  }
                  continue;
                }
                const timer = setTimeout(() => {
                  fallbackTimers.delete(timer);
                  toolBridgeSession?.push({ type: "native_tool_fallback", name: event.name, input: event.input });
                }, 150);
                timer.unref?.();
                fallbackTimers.add(timer);
                continue;
              }
              abandonThread = true;
              const call = nativeToolCallOf(event.name, event.input, clientToolNames);
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                finalizeThread();
                yield { type: "error", error: new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`) };
                return;
              }
              continue;
            }
            if (event.type === "reasoning") {
              emitted = true;
              reasoningText += event.text;
              yield event;
              continue;
            }
            if (event.type === "delta") {
              emitted = true;
              emittedText = true;
              yield event;
              continue;
            }
            if (event.type === "done") {
              clearFallbackTimers();
              if (!heldToolEmitted && toolBridgeActive) {
                const calls = toolBridgeHub.flushHeld(thread.id);
                if (calls.length > 0) {
                  yield* emitHeldCalls(calls);
                  return;
                }
              }
              if (!emitted)
                break;
              if (promoteReasoning()) {
                yield* finishWithReasoning();
                return;
              }
              if (nativeToolSeen && !emittedText) {
                yield { type: "error", error: new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文") };
                return;
              }
              completedNormally = true;
              finalizeThread();
              yield event;
              return;
            }
            if (event.type === "failed") {
              clearFallbackTimers();
              const failure = await this.jamFailure(jwt, session.orgId, thread.id, run.signal, session.clientId);
              if (isEmptyReplyError(failure) && promoteReasoning()) {
                yield* finishWithReasoning(true);
                return;
              }
              yield {
                type: "error",
                error: failure ?? new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情")
              };
              return;
            }
            if (event.type === "error") {
              clearFallbackTimers();
              if (isEmptyReplyError(event.error) && promoteReasoning()) {
                yield* finishWithReasoning(true);
                return;
              }
              if (isAccountSuspended(event.error))
                this.options.device.noteSuspended?.(session);
              yield event;
              return;
            }
            yield event;
          }
          clearFallbackTimers();
          if (emitted) {
            if (promoteReasoning()) {
              yield* finishWithReasoning();
              return;
            }
            if (nativeToolSeen && !emittedText) {
              yield { type: "error", error: new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文") };
              return;
            }
            completedNormally = true;
            finalizeThread();
            yield { type: "done" };
            return;
          }
          if (reused) {
            yield { type: "error", error: new CapyError("upstream_unavailable", "实时流在完成前中断") };
            return;
          }
        } catch (error) {
          clearFallbackTimers();
          if (isAbort(error))
            throw error;
          if (isEmptyReplyError(error) && promoteReasoning()) {
            yield* finishWithReasoning(true);
            return;
          }
          if (emitted) {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            yield {
              type: "error",
              error: error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
            };
            return;
          }
          if (reused) {
            yield {
              type: "error",
              error: error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
            };
            return;
          }
        }
      }
      if (reused) {
        yield { type: "error", error: new CapyError("upstream_unavailable", "复用线程需要实时流") };
        return;
      }
      const normalizer = new PublicSseNormalizer;
      for await (const frame of this.options.publicApi.streamThread(session.accessToken, thread.id, run.signal)) {
        for (const event of normalizer.push(frame))
          yield event;
        if (normalizer.completed)
          break;
      }
      if (!normalizer.text && !normalizer.hasError) {
        const failure = await this.jamFailure(jwt, session.orgId, thread.id, run.signal, session.clientId);
        if (failure) {
          yield { type: "error", error: failure };
          return;
        }
      }
      const finishEvents = normalizer.finish();
      for (const event of finishEvents) {
        if (event.type === "done") {
          completedNormally = true;
          finalizeThread();
        }
        yield event;
      }
    } catch (error) {
      if (error instanceof CapyError) {
        yield { type: "error", error };
        return;
      }
      if (isAbort(error))
        throw error;
      yield {
        type: "error",
        error: new CapyError("upstream_unavailable", errorMessage(error), { cause: error })
      };
    } finally {
      const activeJamId = thread?.id || entry?.jamId || "";
      if (completedNormally || run.toolCallDetected) {
        finalizeThread();
      } else if (abandonThread) {
        finalizeThread();
      } else if (reused && entry && !entry.dropped) {
        run.needsProbe = true;
        finalizeThread(false, true);
      } else if (thread?.id && thread.primaryMachine?.kind === "device") {
        run.needsProbe = true;
        finalizeThread(false, true);
      } else if (reused) {
        if (key)
          this.options.conversations?.dropIfCurrent(key, entry);
        else if (entry)
          entry.dropped = true;
      }
      release();
      if (!completedNormally && activeJamId) {
        try {
          const interruptSignal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined;
          await this.options.app.interruptJam(jwt, session.orgId, activeJamId, interruptSignal, session.clientId);
        } catch {
          guardSticky = true;
        }
      }
      if (toolBridgeActive) {
        if (toolBridgeSession && activeJamId)
          toolBridgeHub.closeSession(activeJamId);
        if (!heldToolEmitted && activeJamId) {
          toolBridgeHub.unregister(activeJamId, "工具桥已关闭");
          if (!guardSticky)
            nativeToolGuard?.unblock(activeJamId);
        }
      } else if (activeJamId && !guardSticky) {
        nativeToolGuard?.unblock(activeJamId);
      }
    }
    } catch (error) {
      if (!completedNormally && !run.toolCallDetected && !abandonThread) {
        if (reused && entry && !entry.dropped) {
          run.needsProbe = true;
          finalizeThread(false, true);
        } else if (thread?.id && thread.primaryMachine?.kind === "device") {
          run.needsProbe = true;
          finalizeThread(false, true);
        }
      }
      if (thread?.id && !heldToolEmitted) {
        if (toolBridgeActive) {
          toolBridgeHub?.closeSession?.(thread.id);
          toolBridgeHub?.unregister?.(thread.id, "请求失败");
        }
        if (!guardSticky)
          nativeToolGuard?.unblock(thread.id);
      }
      release();
      throw error;
    }
  }
  async threadState(jwt, orgId, jamId, signal, clientId = "") {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (signal?.aborted)
        return "aborted";
      let detail = null;
      try {
        detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId);
      } catch (error) {
        if (error instanceof CapyError && (error.status === 404 || error.status === 410 || error.detail === "missing" || /NotFound|missing/iu.test(String(error.detail ?? ""))))
          return "missing";
        if (attempt < 9) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          continue;
        }
        return "busy";
      }
      if (!detail)
        return "missing";
      const status = String(detail.status ?? "").toLowerCase();
      const runStatus = String(detail.runStatus ?? "").toLowerCase();
      if (status === "failed" || runStatus === "failed")
        return "failed";
      if (status === "waiting" || runStatus === "waiting")
        return "waiting";
      const idle = (value) => value === "idle" || value === "done";
      if ((idle(status) || idle(runStatus)) && status !== "working" && status !== "running" && runStatus !== "running" && runStatus !== "working")
        return "idle";
      if (attempt < 9)
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return "busy";
  }
  async waitForIdle(jwt, orgId, jamId, signal, clientId = "") {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (signal?.aborted)
        return false;
      const detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId).catch(() => null);
      const status = String(detail?.status ?? "").toLowerCase();
      const runStatus = String(detail?.runStatus ?? "").toLowerCase();
      if (!detail || status === "failed" || status === "waiting" || runStatus === "failed" || runStatus === "waiting")
        return false;
      const idle = (value) => value === "idle" || value === "done";
      if ((idle(status) || idle(runStatus)) && status !== "working" && status !== "running" && runStatus !== "running" && runStatus !== "working")
        return true;
      if (attempt < 9)
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return false;
  }
  async jamFailure(jwt, orgId, jamId, signal, clientId = "") {
    const detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId).catch(() => null);
    const blocked = askError(detail);
    if (blocked)
      return blocked;
    const status = String(detail?.status ?? "").toLowerCase();
    const runStatus = String(detail?.runStatus ?? "").toLowerCase();
    if (status !== "failed" && runStatus !== "failed")
      return null;
    const events = await this.options.app.getJamEvents(jwt, orgId, jamId, signal, clientId).catch(() => []);
    for (const event of [...events].reverse()) {
      if (event.kind !== "error")
        continue;
      const code = event.payload?.code ?? "";
      const message = event.payload?.message ?? "Capy 线程失败";
      return mapJamError(code, message);
    }
    return new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情");
  }
  async cancel(session, jamId) {
    try {
      this.options.toolBridge?.cancel(jamId);
      this.options.nativeToolGuard?.unblock(jamId);
      const jwt = await this.sessionJwt(session);
      await this.options.app.interruptJam(jwt, session.orgId, jamId, undefined, session.clientId);
    } catch {}
  }
  async sessionJwt(session, signal) {
    const key = `${accountKey(session)}:${session.clerk.sessionId}`;
    const hit = this.jwtCache.get(key);
    const now = this.options.clock.now();
    if (hit) {
      if (hit.expiresAt > now)
        return hit.jwt;
      this.jwtCache.delete(key);
    }
    const inflight = this.jwtInflight.get(key);
    if (inflight)
      return await inflight;
    const task = (async () => {
      const jwt = await this.options.app.sessionJwt(session.clerk, signal);
      while (this.jwtCache.size >= MAX_JWT_ENTRIES) {
        const oldest = this.jwtCache.keys().next().value;
        if (oldest === undefined)
          break;
        this.jwtCache.delete(oldest);
      }
      this.jwtCache.set(key, { jwt, expiresAt: this.options.clock.now() + JWT_TTL_MS });
      return jwt;
    })();
    this.jwtInflight.set(key, task);
    try {
      return await task;
    } finally {
      if (this.jwtInflight.get(key) === task)
        this.jwtInflight.delete(key);
    }
  }
}
function targetKeyOf(target) {
  if (!target)
    return "";
  return JSON.stringify({
    projectId: target.projectId ?? "",
    deviceId: target.deviceId ?? "",
    workspace: target.workspace ?? null,
  });
}
function isReusableThreadError(error) {
  if (!(error instanceof CapyError))
    return false;
  if (error.kind === "model_not_found")
    return false;
  const detail = typeof error.detail === "string" ? error.detail : "";
  if (/model/iu.test(detail) && /notfound|missing/iu.test(detail))
    return false;
  if (error.status === 404 || error.status === 410)
    return true;
  return /JamNotFound|ThreadNotFound|missing/iu.test(detail);
}
function askError(detail) {
  const ask = detail?.ask;
  if (!ask)
    return null;
  if (ask.kind === "credits") {
    return new CapyError("insufficient_quota", ask.text || "Capy 额度不足");
  }
  if (ask.kind === "desktop") {
    return new CapyError("upstream_unavailable", ask.text || "Capy 线程需要人工/桌面端操作");
  }
  return new CapyError("upstream_error", ask.text || `Capy 线程阻塞：${ask.kind}`);
}
function isEmptyReplyError(error) {
  if (!error)
    return false;
  const parts = [error.message, error.detail, error.code].filter((value) => typeof value === "string");
  return /empty reply|answered nothing|empty[_-]?(?:turn|reply)/iu.test(parts.join(" "));
}
function mapJamError(code, message) {
  if (code === "region_unsupported")
    return new CapyError("region_unsupported", message, { detail: code });
  if (code === "unauthorized")
    return new CapyError("session_expired", message, { detail: code });
  if (code === "forbidden")
    return new CapyError("upstream_error", message, { status: 403, detail: code });
  if (code === "rate_limited")
    return new CapyError("rate_limited", message, { detail: code });
  if (/quota|credit/iu.test(code))
    return new CapyError("insufficient_quota", message, { detail: code });
  if (/ModelSelection/iu.test(code))
    return new CapyError("model_not_found", message, { detail: code });
  return new CapyError("upstream_error", message, { detail: code });
}
function isAbort(error) {
  return error instanceof DOMException && error.name === "AbortError";
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
const NATIVE_TOOL_LIMIT = 5;
function nativeToolCallOf(name, input, clientToolNames) {
  const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  if (name === "execute" && clientToolNames.has("execute")) {
    const code = typeof params.code === "string" ? rewriteCapyTools(params.code) : "";
    if (!code.trim())
      return null;
    return { name: "execute", arguments: JSON.stringify({ ...params, code }) };
  }
  if (clientToolNames.has(name))
    return { name, arguments: JSON.stringify(params) };
  if (!clientToolNames.has("execute"))
    return null;
  const code = nativeToolCode(name, params);
  return code ? { name: "execute", arguments: JSON.stringify({ code }) } : null;
}
