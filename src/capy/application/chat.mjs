import { accountKey } from "../domain/account.mjs";
import { buildDeltaPrompt, buildPrompt, PROMPT_CHAR_LIMIT, textOfContent } from "../domain/chat.mjs";
import { CapyError, isAccountSuspended, isAdsGateError, isAdsGateMatch, isAuthError } from "../domain/errors.mjs";
import { threadUrl } from "../adapters/capy/endpoints.mjs";
import { DeviceUseCase } from "./device.mjs";
import { conversationKeyOf, hashMessages, lastUserText } from "./conversation.mjs";
import { SharedInflight } from "./shared-inflight.mjs";
import { PublicSseNormalizer } from "./stream.mjs";
import { allowedClientTools, isBridgeableHandler, nativeToolCode, parseClientTools, resolveClientCall, rewriteCapyTools } from "./tool-bridge.mjs";
import { stripToolCallsEnvelopes } from "./tool-sniff.mjs";
const JWT_TTL_MS = 50000;
const MAX_JWT_ENTRIES = 128;
const STALE_PROBE_MS = 90_000;
const MAX_CONSECUTIVE_BUSY_PROBES = 3;
const DEFAULT_ADS_WAIT_TIMEOUT_MS = 90_000;
const DEFAULT_ADS_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_ADS_KEEPALIVE_MS = 5_000;
const ADS_CONTINUATION_PROMPT = "请继续完成刚才的任务。";

export class ChatUseCase {
  options;
  jwtCache = new Map;
  jwtInflight = new SharedInflight();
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
      toolChoice: request.toolChoice ?? "auto",
      parallel: request.parallelToolCalls !== false,
      onTimeout: () => {
        this.options.nativeToolGuard?.unblock(jamId);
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
  async interruptWithTimeout(jwt, orgId, jamId, clientId = "") {
    try {
      const interruptSignal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(5000)
        : undefined;
      await this.options.app.interruptJam(jwt, orgId, jamId, interruptSignal, clientId);
      return true;
    } catch {
      return false;
    }
  }
  async probeEntry(jwt, session, targetEntry, signal) {
    let triedInterrupt = false;
    if (targetEntry.interruptPending === true) {
      triedInterrupt = true;
      await this.interruptWithTimeout(jwt, session.orgId, targetEntry.jamId, session.clientId);
    }
    let state = await this.threadState(jwt, session.orgId, targetEntry.jamId, signal, session.clientId);
    if (state === "busy" && targetEntry.needsProbe === true && !triedInterrupt) {
      await this.interruptWithTimeout(jwt, session.orgId, targetEntry.jamId, session.clientId);
      state = await this.threadState(jwt, session.orgId, targetEntry.jamId, signal, session.clientId, 4);
    }
    if (state === "idle" || state === "failed" || state === "missing") {
      targetEntry.interruptPending = false;
      targetEntry.busyProbes = 0;
    } else if (state === "busy") {
      targetEntry.busyProbes = (targetEntry.busyProbes ?? 0) + 1;
    }
    return state;
  }
  async interruptJamForTimeout(session, jamId) {
    try {
      const jwt = await this.sessionJwt(session);
      await this.interruptWithTimeout(jwt, session.orgId, jamId, session.clientId);
    } catch {}
  }
  async* stream(session, request, run = {}) {
    let jwt = await this.sessionJwt(session, run.signal);
    const account = accountKey(session);
    const modelId = run.modelId ?? request.model;
    const toolInstruction = this.options.toolsEnabled ? this.options.tools.instruction(request.tools ?? [], request.toolChoice) : "";
    const toolHash = toolInstruction ? hashMessages([{ role: "system", content: toolInstruction }]) : "";
    const clientTools = parseClientTools(request.tools ?? []);
    const allowed = allowedClientTools(clientTools, request.toolChoice);
    const clientToolNames = new Set(clientTools.map((tool) => tool.name));
    const toolBridge = clientToolNames.size > 0;
    const nativeToolGuard = this.options.nativeToolGuard;
    const nativeToolBlockReason = toolBridge
      ? `Capy 内置工具在本轮已禁用：客户端提供了自己的工具（${[...clientToolNames].join(", ")}），必须通过 JSON 信封调用它们。不要调用 execute/read/write/edit/bash/wait 等 Capy 原生工具。请只回复一个 JSON 对象：{"tool_calls":[{"name":"<客户端工具名>","arguments":{...}}]}。`
      : "";
    const realtimeClient = this.options.realtime;
    const realtimeAvailable = Boolean(realtimeClient)
      && (typeof realtimeClient.isAvailable !== "function" || realtimeClient.isAvailable(account));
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
        acquired = await this.options.conversations.acquire(key, { waitMs: 1500, signal: run.signal });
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
          let state;
          try {
            state = await this.probeEntry(jwt, session, reuseEntry, run.signal);
          } catch (error) {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            release({ touch: false });
            release = () => {};
            acquired = null;
            throw error;
          }
          if (state === "idle" || state === "failed") {
            alive = true;
          } else if (state === "missing") {
            alive = false;
            reuseFailure = new CapyError("invalid_request", "previous_response_id 对应的线程当前不可复用，请重发完整对话历史");
          } else if (state === "aborted") {
            release({ touch: false });
            release = () => {};
            acquired = null;
            throw new DOMException("Aborted", "AbortError");
          } else {
            alive = false;
            reuseFailure = new CapyError("upstream_unavailable", probeUnavailableMessage(state));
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
          release({ touch: false });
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
          acquired = await this.options.conversations.acquire(key, { waitMs: 1500, signal: run.signal });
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
            const resetUnreusable = () => {
              if (deltaConversation) {
                this.options.conversations.drop(key);
                reuseFailure = new CapyError("invalid_request", "conversation 对应的线程当前不可复用，请重发完整对话历史");
                release({ touch: false });
                release = () => {};
                acquired = null;
              } else if (typeof this.options.conversations.resetLocked === "function") {
                acquired = this.options.conversations.resetLocked(key, candidate);
                release = acquired.release;
                startGeneration = acquired.entry?.generation ?? 0;
              } else {
                this.options.conversations.drop(key);
              }
            };
            if (valid) {
              let alive = true;
              const pendingToolResults = matchedToolResultsOf(request.messages, candidate.jamId);
              if (pendingToolResults.length === 0 && (candidate.needsProbe === true || this.options.clock.now() - candidate.lastUsed > STALE_PROBE_MS)) {
                let state;
                try {
                  state = await this.probeEntry(jwt, session, candidate, run.signal);
                } catch (error) {
                  if (isAccountSuspended(error))
                    this.options.device.noteSuspended?.(session);
                  release({ touch: false });
                  release = () => {};
                  acquired = null;
                  throw error;
                }
                if (state === "idle" || state === "failed") {
                  alive = true;
                } else if (state === "missing") {
                  alive = false;
                } else if (state === "aborted") {
                  release({ touch: false });
                  release = () => {};
                  acquired = null;
                  throw new DOMException("Aborted", "AbortError");
                } else if (state === "busy" && !deltaConversation && (candidate.busyProbes ?? 0) >= MAX_CONSECUTIVE_BUSY_PROBES) {
                  alive = false;
                } else {
                  alive = false;
                  reuseFailure = new CapyError("upstream_unavailable", probeUnavailableMessage(state));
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
                release({ touch: false });
                release = () => {};
                acquired = null;
              } else {
                resetUnreusable();
              }
            } else {
              resetUnreusable();
            }
          }
        }
      }
      if (reuseFailure)
        throw reuseFailure;
    }

    let thread;
    let finalized = false;
    let lastBoundEntry = null;
    let abandonThread = false;
    let completedNormally = false;
    let guardSticky = false;
    let heldToolEmitted = false;
    let interrupted = false;
    let interruptAttempted = false;
    let interruptFailed = false;
    let askBlocked = false;
    const ensureInterrupted = async () => {
      const activeJamId = thread?.id || entry?.jamId || "";
      if (completedNormally || !activeJamId || interrupted || interruptAttempted || askBlocked)
        return;
      interruptAttempted = true;
      const ok = await this.interruptWithTimeout(jwt, session.orgId, activeJamId, session.clientId);
      if (ok) {
        interrupted = true;
      } else {
        guardSticky = true;
        interruptFailed = true;
      }
    };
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
        release({ touch: !keepForError });
        return;
      }
      const now = this.options.clock.now();
      const sentCountNow = request.messages.length;
      const needsProbe = keepForTool || keepForError ? true : run.toolCallDetected === true || run.needsProbe === true;
      const interruptPending = keepForError ? interruptFailed : false;
      let boundEntry = null;
      if (reused && entry && !entry.dropped) {
        const patch = {
          toolHash,
          modelId,
          needsProbe,
          heldTool: keepForTool,
          interruptPending,
          lastUsed: keepForError ? entry.lastUsed : now,
        };
        if (!keepForError)
          patch.busyProbes = 0;
        if (keepForTool || (!keepForError && !run.reuseEntry && !run.deltaInput)) {
          patch.sentCount = sentCountNow;
          patch.prefixHash = hashMessages(request.messages);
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
            const errorSentCount = Math.max(0, request.messages.length - 1);
            const patch = {
              jamId: thread.id,
              accountKey: account,
              orgId: session.orgId,
              modelId,
              targetKey,
              target,
              useHeadless,
              sentCount: keepForError ? errorSentCount : sentCountNow,
              prefixHash: keepForError
                ? hashMessages(request.messages.slice(0, errorSentCount))
                : hashMessages(request.messages),
              toolHash,
              needsProbe,
              heldTool: keepForTool,
              interruptPending,
              busyProbes: 0,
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
      if (boundEntry)
        lastBoundEntry = boundEntry;
      if (!keepForError && run.responseId && this.options.conversations && boundEntry && !boundEntry.dropped)
        this.options.conversations.bindResponse(run.responseId, boundEntry);
      release({ touch: !keepForError });
    };
    const finalizeOnError = () => {
      if (abandonThread)
        abandonThread = false;
      if (reused && entry && !entry.dropped) {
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
        finalizeThread(false, true);
      } else {
        finalizeThread(false, true);
      }
    };
    const resolveThreadUrl = (jamId) => {
      if (!jamId)
        return "";
      if (typeof this.options.threadUrl === "function")
        return this.options.threadUrl(jamId);
      return threadUrl(jamId);
    };
    const waitOnAdsEnabled = () => Boolean(run.waitOnAds ?? this.options.isWaitOnAdsEnabled?.());
    const adsWaitTimeoutMs = Math.max(50, Number(this.options.adsWaitTimeoutMs ?? DEFAULT_ADS_WAIT_TIMEOUT_MS));
    const adsRetryIntervalMs = Math.max(10, Number(this.options.adsRetryIntervalMs ?? DEFAULT_ADS_RETRY_INTERVAL_MS));
    const adsKeepaliveMs = Math.max(10, Number(this.options.adsKeepaliveMs ?? DEFAULT_ADS_KEEPALIVE_MS));
    let adsPage;
    const openAdsPage = (jamId, url, error, wait = false) => {
      if (!url || run.signal?.aborted) return false;
      let signal = run.signal;
      if (wait) {
        adsPage = new AbortController();
        signal = signal ? AbortSignal.any([signal, adsPage.signal]) : adsPage.signal;
      }
      try {
        return this.options.onAdsRequired?.({
          jamId, url, error, account, signal,
          timeoutMs: adsWaitTimeoutMs,
        }, session.clerk?.clientJwt) === true;
      } catch {
        return false;
      }
    };
    const finishWithError = async function* (error, adsOptions = {}) {
      const activeJamId = thread?.id || entry?.jamId || "";
      const surfaced = enhanceAdsError(error, activeJamId, openAdsPage, {
        ...adsOptions,
        resolveUrl: resolveThreadUrl,
      });
      await ensureInterrupted();
      finalizeOnError();
      yield { type: "error", error: surfaced };
    }.bind(this);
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
      const sendToReused = async () => {
        if (toolBridgeActive) {
          toolBridgeHub.failAll(entry.jamId, "调用方没有回传工具结果，请重新发起。");
          this.registerBridgeContext(entry.jamId, session, jwt, request, clientTools, nativeToolBlockReason);
        } else if (toolBridge) {
          nativeToolGuard?.block(entry.jamId, nativeToolBlockReason);
        } else {
          nativeToolGuard?.unblock(entry.jamId);
        }
        await this.options.app.sendMessage(jwt, session.orgId, entry.jamId, {
          text: prompt,
          modelId,
          ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
          ...run.files && run.files.length > 0 ? { files: run.files } : {},
          clientKey: this.options.ids.uuid(),
        }, run.signal, session.clientId);
      };
      try {
        await sendToReused();
        thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
      } catch (error) {
        if (isAdsGateError(error) && waitOnAdsEnabled() && !run.signal?.aborted) {
          const url = resolveThreadUrl(entry.jamId);
          const opened = openAdsPage(entry.jamId, url, error, true);
          const startedAt = this.options.clock.now();
          const deadline = startedAt + adsWaitTimeoutMs;
          this.options.logger?.event?.("ads_wait_start", {
            jamId: entry.jamId,
            url,
            opened,
            timeoutMs: adsWaitTimeoutMs,
            stage: "send_message",
          });
          let sent = false;
          let lastError = error;
          let attempts = 0;
          while (!sent) {
            const remainingMs = deadline - this.options.clock.now();
            if (remainingMs <= 0)
              break;
            const alive = yield* waitWithKeepalive(Math.min(adsRetryIntervalMs, remainingMs), adsKeepaliveMs, run.signal);
            if (!alive)
              throw new DOMException("Aborted", "AbortError");
            attempts += 1;
            jwt = await this.sessionJwt(session, run.signal, { forceRefresh: true });
            try {
              await sendToReused();
              sent = true;
              this.options.logger?.event?.("ads_wait_resumed", {
                jamId: entry.jamId,
                waitedMs: this.options.clock.now() - startedAt,
                attempts,
                stage: "send_message",
              });
            } catch (retryError) {
              if (isAbort(retryError) || run.signal?.aborted)
                throw retryError;
              if (isAdsGateError(retryError)) {
                lastError = retryError;
                continue;
              }
              if (toolBridgeActive)
                toolBridgeHub.unregister(entry.jamId, "发送消息失败");
              if (toolBridge)
                nativeToolGuard?.unblock(entry.jamId);
              throw retryError;
            }
          }
          if (sent) {
            adsPage?.abort();
            thread = { id: entry.jamId, primaryMachine: { kind: "device" }, reused: true };
          } else {
            const waitedMs = this.options.clock.now() - startedAt;
            this.options.logger?.event?.("ads_wait_timeout", {
              jamId: entry.jamId,
              waitedMs,
              attempts,
              stage: "send_message",
            });
            if (toolBridgeActive)
              toolBridgeHub.unregister(entry.jamId, "广告等待超时");
            if (toolBridge)
              nativeToolGuard?.unblock(entry.jamId);
            yield* finishWithError(lastError, { alreadyOpened: true, opened, waitedMs });
            return;
          }
        } else {
        if (toolBridgeActive)
          toolBridgeHub.unregister(entry.jamId, "发送消息失败");
        if (toolBridge)
          nativeToolGuard?.unblock(entry.jamId);
        if (isReusableThreadError(error)) {
          if (run.reuseEntry || (run.deltaInput && run.conversation?.conversationId)) {
            if (key)
              this.options.conversations?.dropIfCurrent(key, entry);
            else if (entry)
              entry.dropped = true;
            release({ touch: false });
            acquired = null;
            release = () => {};
            reused = false;
            entry = null;
            if (run.reuseEntry)
              throw new CapyError("invalid_request", "previous_response_id 对应的线程已不存在，请重发完整对话历史");
            throw new CapyError("invalid_request", "conversation 对应的线程已不存在，请重发完整对话历史");
          }
          if (key && typeof this.options.conversations?.resetLocked === "function") {
            acquired = this.options.conversations.resetLocked(key, entry);
            release = acquired.release;
            startGeneration = acquired.entry?.generation ?? 0;
          } else {
            if (key)
              this.options.conversations?.dropIfCurrent(key, entry);
            else if (entry)
              entry.dropped = true;
            acquired = null;
            release = () => {};
          }
          reused = false;
          entry = null;
          prompt = buildPrompt(request.messages, { toolInstruction, nonce: this.options.ids.uuid() });
        } else {
          throw error;
        }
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
      interruptAttempted = true;
      try {
        await this.options.app.interruptJam(jwt, session.orgId, thread.id, undefined, session.clientId);
        interrupted = true;
      } catch {
        guardSticky = true;
        interruptFailed = true;
      }
      throw new DOMException("Aborted", "AbortError");
    }
    let detailPromise = null;
    if (!reused) {
      const createBlocked = askError(thread);
      if (createBlocked) {
        askBlocked = true;
        throw createBlocked;
      }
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
      if (continuation) {
        const matchedIds = new Set(matchedToolResults.map((message) => message.toolCallId));
        for (const pending of toolBridgeHub.pendingFor(thread.id)) {
          if (!matchedIds.has(pending.callId))
            toolBridgeHub.fail(thread.id, pending.callId, "这个调用没有被调用方执行，请重新发起。");
        }
        toolBridgeHub.clearPendingEvents?.(thread.id);
      }
      toolBridgeSession = toolBridgeHub.sessionFor(thread.id, {
        realtime,
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal, { forceRefresh: true }),
        accountKey: account,
      });
      if (continuation) {
        await toolBridgeSession.waitSubscribed(5000, run.signal);
        const newUserText = deltaMessages
          .filter((message) => message.role === "user")
          .map((message) => textOfContent(message.content).trim())
          .filter(Boolean)
          .join("\n\n");
        matchedToolResults.forEach((message, index) => {
          const content = textOfContent(message.content);
          const suffix = index === matchedToolResults.length - 1 && newUserText
            ? `\n\nThe user added a message meanwhile:\n${newUserText}`
            : "";
          toolBridgeHub.settle(thread.id, message.toolCallId, {
            content: `${content}${suffix}`,
            isError: message.isError === true,
          });
        });
      }
    } else if (realtime) {
      realtimeIterator = realtime.stream({
        token: jwt,
        refreshToken: () => this.sessionJwt(session, run.signal, { forceRefresh: true }),
        jamId: thread.id,
        accountKey: account,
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
      if (detail?.servedModelId && detail.servedModelId !== modelId) {
        this.options.logger?.warn("Capy 服务端已切换实际执行模型（常见于付费模型额度不足自动降级为免费模型）", {
          requested: modelId,
          served: detail.servedModelId,
          jamId: thread.id,
        });
      }
      const blocked = askError(detail);
      if (blocked) {
        askBlocked = true;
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
      let adsStartedAt = 0;
      let adsDeadline = 0;
      let adsOpened = false;
      let adsAttempts = 0;
      let adsRetrying = false;
      const logAdsResumed = () => {
        if (adsStartedAt > 0 && adsAttempts > 0) {
          adsPage?.abort();
          this.options.logger?.event?.("ads_wait_resumed", {
            jamId: thread.id,
            waitedMs: this.options.clock.now() - adsStartedAt,
            attempts: adsAttempts,
            stage: "stream",
          });
          adsStartedAt = 0;
        }
      };
      const waitAndResendForAds = async function* (adsError) {
        if (!adsStartedAt) {
          adsStartedAt = this.options.clock.now();
          adsDeadline = adsStartedAt + adsWaitTimeoutMs;
          const url = resolveThreadUrl(thread.id);
          adsOpened = openAdsPage(thread.id, url, adsError, true);
          this.options.logger?.event?.("ads_wait_start", {
            jamId: thread.id,
            url,
            opened: adsOpened,
            timeoutMs: adsWaitTimeoutMs,
            stage: "stream",
          });
        }
        let lastError = adsError;
        while (true) {
          const remainingMs = adsDeadline - this.options.clock.now();
          if (remainingMs <= 0) {
            const waitedMs = this.options.clock.now() - adsStartedAt;
            this.options.logger?.event?.("ads_wait_timeout", {
              jamId: thread.id,
              waitedMs,
              attempts: adsAttempts,
              stage: "stream",
            });
            return { ok: false, error: lastError, waitedMs, alreadyOpened: true, opened: adsOpened };
          }
          const alive = yield* waitWithKeepalive(Math.min(adsRetryIntervalMs, remainingMs), adsKeepaliveMs, run.signal);
          if (!alive)
            throw new DOMException("Aborted", "AbortError");
          adsAttempts += 1;
          jwt = await this.sessionJwt(session, run.signal, { forceRefresh: true });
          if (toolBridgeSession) {
            toolBridgeHub.closeSession(thread.id);
            toolBridgeSession = null;
          }
          if (realtimeIterator) {
            await realtimeIterator.return?.();
            realtimeIterator = null;
            realtimeFirst = null;
          }
          if (toolBridgeActive) {
            toolBridgeHub.failAll(thread.id, "广告加载等待重试，重新发起本轮。");
            this.registerBridgeContext(thread.id, session, jwt, request, clientTools, nativeToolBlockReason);
          } else if (toolBridge) {
            nativeToolGuard?.block(thread.id, nativeToolBlockReason);
          }
          const retryText = prompt || ADS_CONTINUATION_PROMPT;
          try {
            await this.options.app.sendMessage(jwt, session.orgId, thread.id, {
              text: retryText,
              modelId,
              ...run.reasoningMode ? { reasoningMode: run.reasoningMode } : {},
              ...run.files && run.files.length > 0 ? { files: run.files } : {},
              clientKey: this.options.ids.uuid(),
            }, run.signal, session.clientId);
          } catch (sendError) {
            if (isAbort(sendError) || run.signal?.aborted)
              throw sendError;
            if (isAdsGateError(sendError)) {
              lastError = sendError;
              continue;
            }
            return { ok: false, error: sendError, waitedMs: 0, alreadyOpened: false, opened: false };
          }
          adsRetrying = true;
          if (toolBridgeActive && realtime) {
            toolBridgeSession = toolBridgeHub.sessionFor(thread.id, {
              realtime,
              token: jwt,
              refreshToken: () => this.sessionJwt(session, run.signal, { forceRefresh: true }),
              accountKey: account,
            });
          } else if (realtime) {
            realtimeIterator = realtime.stream({
              token: jwt,
              refreshToken: () => this.sessionJwt(session, run.signal, { forceRefresh: true }),
              jamId: thread.id,
              accountKey: account,
              signal: run.signal,
            })[Symbol.asyncIterator]();
            realtimeFirst = realtimeIterator.next();
            realtimeFirst.catch(() => {});
          }
          return { ok: true };
        }
      }.bind(this);

      streamLoop: for (;;) {
      let retryAdsError = null;
      if (realtime) {
        let emitted = false;
        let emittedText = false;
        let reasoningText = "";
        let nativeToolSeen = false;
        let nativeToolCount = 0;
        const interruptThread = async () => {
          const ok = await this.interruptWithTimeout(jwt, session.orgId, thread.id, session.clientId);
          if (ok)
            interrupted = true;
          else
            interruptFailed = true;
          return ok;
        };
        let fallbackReasoningText = "";
        const promoteReasoning = () => {
          if (nativeToolSeen || emittedText || !reasoningText)
            return false;
          const cleaned = stripToolCallsEnvelopes(reasoningText).trim();
          if (!cleaned)
            return false;
          fallbackReasoningText = cleaned;
          emittedText = true;
          return true;
        };
        const finishWithReasoning = function* (needsProbe = false) {
          if (needsProbe)
            run.needsProbe = true;
          completedNormally = true;
          logAdsResumed();
          finalizeThread();
          yield { type: "delta", text: fallbackReasoningText || reasoningText, fallback: true };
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
          logAdsResumed();
          finalizeThread(true);
          yield { type: "tool", calls };
        };
        const canRetryAds = (error) => isAdsGateError(error)
          && !emitted
          && !emittedText
          && !heldToolEmitted
          && Boolean(thread?.id)
          && waitOnAdsEnabled()
          && !run.signal?.aborted;
        let onToolBridgeAbort = null;
        if (toolBridgeSession && run.signal) {
          onToolBridgeAbort = () => {
            toolBridgeSession.fail(new DOMException("Aborted", "AbortError"));
          };
          if (run.signal.aborted)
            onToolBridgeAbort();
          else
            run.signal.addEventListener("abort", onToolBridgeAbort, { once: true });
        }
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
              const call = nativeToolCallOf(event.name, event.input, allowed);
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                logAdsResumed();
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                abandonThread = false;
                if (!await interruptThread())
                  guardSticky = true;
                yield* finishWithError(new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`));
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
                    yield* finishWithError(new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`));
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
              const call = nativeToolCallOf(event.name, event.input, allowed);
              if (call) {
                if (!await interruptThread())
                  guardSticky = true;
                completedNormally = true;
                logAdsResumed();
                finalizeThread();
                yield { type: "tool", calls: [call] };
                return;
              }
              if (nativeToolCount > NATIVE_TOOL_LIMIT) {
                abandonThread = false;
                if (!await interruptThread())
                  guardSticky = true;
                yield* finishWithError(new CapyError("upstream_unavailable", `模型连续调用 Capy 内置工具（${event.name}），已中止线程；请重试`));
                return;
              }
              continue;
            }
            if (event.type === "reasoning") {
              emitted = true;
              logAdsResumed();
              reasoningText += event.text;
              yield event;
              continue;
            }
            if (event.type === "delta") {
              emitted = true;
              emittedText = true;
              logAdsResumed();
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
                yield* finishWithError(new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文"));
                return;
              }
              completedNormally = true;
              logAdsResumed();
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
              if (canRetryAds(failure)) {
                retryAdsError = failure;
                break;
              }
              yield* finishWithError(failure ?? new CapyError("upstream_error", "Capy 线程失败，但没有返回错误详情"));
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
              if (canRetryAds(event.error)) {
                retryAdsError = event.error;
                break;
              }
              yield* finishWithError(event.error);
              return;
            }
            yield event;
          }
          clearFallbackTimers();
          if (retryAdsError) {
            const res = yield* waitAndResendForAds(retryAdsError);
            if (res.ok)
              continue streamLoop;
            yield* finishWithError(res.error, {
              alreadyOpened: res.alreadyOpened,
              opened: res.opened,
              waitedMs: res.waitedMs,
            });
            return;
          }
          if (emitted) {
            if (promoteReasoning()) {
              yield* finishWithReasoning();
              return;
            }
            if (nativeToolSeen && !emittedText) {
              yield* finishWithError(new CapyError("upstream_unavailable", "模型只调用了 Capy 内置工具，没有返回客户端工具调用或正文"));
              return;
            }
            completedNormally = true;
            logAdsResumed();
            finalizeThread();
            yield { type: "done" };
            return;
          }
          if (reused || adsRetrying) {
            yield* finishWithError(new CapyError("upstream_unavailable", "实时流在完成前中断"));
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
          if (canRetryAds(error)) {
            const res = yield* waitAndResendForAds(error);
            if (res.ok)
              continue streamLoop;
            yield* finishWithError(res.error, {
              alreadyOpened: res.alreadyOpened,
              opened: res.opened,
              waitedMs: res.waitedMs,
            });
            return;
          }
          if (emitted) {
            if (isAccountSuspended(error))
              this.options.device.noteSuspended?.(session);
            yield* finishWithError(error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error }));
            return;
          }
          if (reused || adsRetrying) {
            yield* finishWithError(error instanceof CapyError ? error : new CapyError("upstream_unavailable", errorMessage(error), { cause: error }));
            return;
          }
        } finally {
          if (onToolBridgeAbort && run.signal)
            run.signal.removeEventListener("abort", onToolBridgeAbort);
        }
      }
      if (reused && !adsRetrying) {
        yield* finishWithError(new CapyError("upstream_unavailable", "复用线程需要实时流"));
        return;
      }
      const normalizer = new PublicSseNormalizer;
      let publicEmitted = false;
      for await (const frame of this.options.publicApi.streamThread(session.accessToken, thread.id, run.signal)) {
        for (const event of normalizer.push(frame)) {
          if (event.type === "error") {
            if (isAdsGateError(event.error) && !publicEmitted && Boolean(thread?.id) && waitOnAdsEnabled() && !run.signal?.aborted) {
              retryAdsError = event.error;
              break;
            }
            yield* finishWithError(event.error);
            return;
          }
          if (event.type === "delta" || event.type === "reasoning") {
            publicEmitted = true;
            logAdsResumed();
          }
          yield event;
        }
        if (retryAdsError || normalizer.completed)
          break;
      }
      if (retryAdsError) {
        const res = yield* waitAndResendForAds(retryAdsError);
        if (res.ok)
          continue streamLoop;
        yield* finishWithError(res.error, {
          alreadyOpened: res.alreadyOpened,
          opened: res.opened,
          waitedMs: res.waitedMs,
        });
        return;
      }
      if (!normalizer.text && !normalizer.hasError) {
        const failure = await this.jamFailure(jwt, session.orgId, thread.id, run.signal, session.clientId);
        if (failure) {
          if (isAdsGateError(failure) && !publicEmitted && Boolean(thread?.id) && waitOnAdsEnabled() && !run.signal?.aborted) {
            const res = yield* waitAndResendForAds(failure);
            if (res.ok)
              continue streamLoop;
            yield* finishWithError(res.error, {
              alreadyOpened: res.alreadyOpened,
              opened: res.opened,
              waitedMs: res.waitedMs,
            });
            return;
          }
          yield* finishWithError(failure);
          return;
        }
      }
      const finishEvents = normalizer.finish();
      for (const event of finishEvents) {
        if (event.type === "done") {
          completedNormally = true;
          logAdsResumed();
          finalizeThread();
          yield event;
        } else if (event.type === "error") {
          yield* finishWithError(event.error);
          return;
        } else {
          yield event;
        }
      }
      break;
      }
    } catch (error) {
      if (error instanceof CapyError) {
        yield* finishWithError(error);
        return;
      }
      if (isAbort(error))
        throw error;
      yield* finishWithError(new CapyError("upstream_unavailable", errorMessage(error), { cause: error }));
    } finally {
      const activeJamId = thread?.id || entry?.jamId || "";
      if (!completedNormally)
        await ensureInterrupted();
      if (completedNormally || run.toolCallDetected) {
        finalizeThread();
      } else {
        finalizeOnError();
      }
      release({ touch: completedNormally });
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
      if (!completedNormally)
        await ensureInterrupted();
      if (!completedNormally && !run.toolCallDetected && !abandonThread) {
        finalizeOnError();
      }
      if (thread?.id && !heldToolEmitted) {
        if (toolBridgeActive) {
          toolBridgeHub?.closeSession?.(thread.id);
          toolBridgeHub?.unregister?.(thread.id, "请求失败");
        }
        if (!guardSticky)
          nativeToolGuard?.unblock(thread.id);
      }
      release({ touch: false });
      throw error;
    } finally {
      adsPage?.abort();
    }
  }
  async threadState(jwt, orgId, jamId, signal, clientId = "", maxAttempts = 10) {
    const limit = Math.max(1, Number(maxAttempts) || 10);
    let emptyCount = 0;
    let lastProbeError = false;
    for (let attempt = 0; attempt < limit; attempt += 1) {
      if (signal?.aborted)
        return "aborted";
      let detail = null;
      lastProbeError = false;
      try {
        detail = await this.options.app.getJam(jwt, orgId, jamId, signal, clientId);
      } catch (error) {
        if (isAbort(error) || signal?.aborted)
          return "aborted";
        if (error instanceof CapyError && (error.status === 404 || error.status === 410 || error.detail === "missing" || /NotFound|missing/iu.test(String(error.detail ?? ""))))
          return "missing";
        if (error instanceof CapyError && error.detail === "empty") {
          emptyCount += 1;
          if (emptyCount >= 2 || attempt >= limit - 1)
            return "missing";
          if (!await sleepWithSignal(200, signal))
            return "aborted";
          continue;
        }
        if (isAccountSuspended(error) || isAuthError(error) || (error instanceof CapyError && (error.kind === "insufficient_quota" || error.status === 402 || error.status === 403 || error.status === 429)))
          throw error;
        lastProbeError = true;
        if (attempt < limit - 1) {
          if (!await sleepWithSignal(200, signal))
            return "aborted";
          continue;
        }
        return "probe_error";
      }
      if (!detail)
        return "missing";
      if (detail.ask?.kind === "credits")
        throw askError(detail);
      const status = String(detail.status ?? "").toLowerCase();
      const runStatus = String(detail.runStatus ?? "").toLowerCase();
      if (status === "failed" || runStatus === "failed")
        return "failed";
      if (status === "waiting" || runStatus === "waiting")
        return "waiting";
      const idle = (value) => value === "idle" || value === "done";
      if ((idle(status) || idle(runStatus)) && status !== "working" && status !== "running" && runStatus !== "running" && runStatus !== "working")
        return "idle";
      if (attempt < limit - 1 && !await sleepWithSignal(200, signal))
        return "aborted";
    }
    return lastProbeError ? "probe_error" : "busy";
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
      if (attempt < 9 && !await sleepWithSignal(200, signal))
        return false;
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
    if (status === "waiting" || runStatus === "waiting")
      return new CapyError("upstream_unavailable", "Capy 线程正在等待人工处理");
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
  async sessionJwt(session, signal, options = {}) {
    const key = `${accountKey(session)}:${session.clerk.sessionId}`;
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh) {
      const hit = this.jwtCache.get(key);
      const now = this.options.clock.now();
      if (hit) {
        if (hit.expiresAt > now)
          return hit.jwt;
        this.jwtCache.delete(key);
      }
    }
    const flightKey = forceRefresh ? `${key}:force` : key;
    return await this.jwtInflight.run(flightKey, async (sharedSignal) => {
      const jwt = await this.options.app.sessionJwt(session.clerk, sharedSignal);
      while (this.jwtCache.size >= MAX_JWT_ENTRIES) {
        const oldest = this.jwtCache.keys().next().value;
        if (oldest === undefined)
          break;
        this.jwtCache.delete(oldest);
      }
      this.jwtCache.set(key, { jwt, expiresAt: this.options.clock.now() + JWT_TTL_MS });
      return jwt;
    }, signal);
  }
}
function probeUnavailableMessage(state) {
  if (state === "waiting")
    return "会话正在等待人工处理，请稍后重试";
  if (state === "probe_error")
    return "无法确认会话状态，请稍后重试";
  return "会话正在处理中，请稍后重试";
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
  if (isAdsGateMatch(code, message))
    return new CapyError("upstream_error", message, { status: 403, detail: code || "ads_required" });
  if (/quota|credit/iu.test(code))
    return new CapyError("insufficient_quota", message, { detail: code });
  if (/ModelSelection/iu.test(code))
    return new CapyError("model_not_found", message, { detail: code });
  return new CapyError("upstream_error", message, { detail: code });
}
function sleepWithSignal(ms, signal) {
  if (signal?.aborted)
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, Math.max(1, ms));
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}
async function* waitWithKeepalive(totalMs, keepaliveMs, signal) {
  let remaining = Math.max(0, totalMs);
  const step = Math.max(10, keepaliveMs);
  while (remaining > 0) {
    if (signal?.aborted)
      return false;
    yield { type: "keepalive" };
    const slice = Math.min(remaining, step);
    const ok = await sleepWithSignal(slice, signal);
    if (!ok)
      return false;
    remaining -= slice;
  }
  return !signal?.aborted;
}
function enhanceAdsError(error, jamId, openAdsPage, options = {}) {
  if (!isAdsGateError(error))
    return error;
  const resolveUrl = typeof options.resolveUrl === "function" ? options.resolveUrl : threadUrl;
  const url = jamId ? resolveUrl(jamId) : "";
  const opened = options.alreadyOpened === true
    ? options.opened === true
    : openAdsPage(jamId, url, error);
  const waitedSec = options.waitedMs > 0 ? Math.max(1, Math.round(options.waitedMs / 1000)) : 0;
  const base = waitedSec > 0
    ? opened
      ? `Capy 免费广告模型已尝试在后台加载线程页并等待 ${waitedSec}s，广告仍未加载完成。请打开线程链接完成加载后重试，或切换其他模型`
      : `Capy 免费广告模型已等待 ${waitedSec}s，但广告尚未加载完成；请在网页或桌面端打开该线程加载广告后重试，或切换其他模型`
    : opened
      ? "Capy 免费广告模型已请求在后台加载线程页。请稍后重试，或打开线程链接手动完成广告加载"
      : "Capy 免费广告模型需要先在网页或桌面端打开该线程加载广告后再重试，或切换其他模型（可在 Magpie 插件选项开启「广告校验触发时后台打开线程页」或「广告拦截时等待并自动续跑」）";
  const nextMessage = url ? `${base}\n线程链接: ${url}` : base;
  return new CapyError("upstream_error", nextMessage, {
    status: 403,
    detail: typeof error.detail === "string" && error.detail ? error.detail : "ads_required",
  });
}
function isAbort(error) {
  return error instanceof DOMException && error.name === "AbortError";
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
const NATIVE_TOOL_LIMIT = 5;
function nativeToolCallOf(name, input, tools) {
  const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const execute = tools.some((tool) => tool.name === "execute");
  if (name === "execute" && execute) {
    const code = typeof params.code === "string" ? rewriteCapyTools(params.code) : "";
    if (!code.trim())
      return null;
    return { name: "execute", arguments: JSON.stringify({ ...params, code }) };
  }
  const mapped = resolveClientCall(name, params, tools);
  if (mapped || !execute || tools.some((tool) => tool.name === name))
    return mapped;
  const code = nativeToolCode(name, params);
  return code ? { name: "execute", arguments: JSON.stringify({ code }) } : null;
}
