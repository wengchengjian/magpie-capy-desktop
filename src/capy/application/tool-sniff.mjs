import { parseToolCalls } from "./tools.mjs";
import { CapyError } from "../domain/errors.mjs";
export const SNIFF_LIMIT_BYTES = 64 * 1024;
function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

class ObjectScanner {
  depth = 0;
  started = false;
  inString = false;
  escaped = false;
  closed = false;
  feed(text) {
    for (const ch of text) {
      if (this.closed)
        return;
      if (this.inString) {
        if (this.escaped)
          this.escaped = false;
        else if (ch === "\\")
          this.escaped = true;
        else if (ch === '"')
          this.inString = false;
        continue;
      }
      if (ch === '"')
        this.inString = true;
      else if (ch === "{") {
        this.depth += 1;
        this.started = true;
      } else if (ch === "}") {
        this.depth -= 1;
        if (this.started && this.depth === 0)
          this.closed = true;
      }
    }
  }
  get isClosed() {
    return this.closed;
  }
}

function couldBeToolEnvelope(text) {
  if (!text.startsWith("{"))
    return false;
  let pos = 1;
  while (pos < text.length && /\s/u.test(text[pos]))
    pos += 1;
  if (pos >= text.length)
    return true;
  if (text[pos] !== '"')
    return false;
  pos += 1;
  const key = "tool_calls";
  let index = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '"')
      return index === key.length;
    if (ch === "\\" || index >= key.length || ch !== key[index])
      return false;
    index += 1;
    pos += 1;
  }
  return true;
}

function invalidToolEvent() {
  return { type: "error", error: new CapyError("upstream_error", "Capy 返回了本轮未允许的工具或无效参数，请重试。") };
}

export async function sniffToolPrefix(events, allowedNames, limitBytes = SNIFF_LIMIT_BYTES, onTool) {
  const iterator = events[Symbol.asyncIterator]();
  const buffered = [];
  const scanner = new ObjectScanner;
  let buffer = "";
  let bufferBytes = 0;
  const asText = () => ({ kind: "text", events: replay(buffered, iterator) });
  for (;; ) {
    let step;
    try {
      step = await iterator.next();
    } catch (error) {
      return { kind: "text", events: replay([...buffered, { type: "error", error }], null) };
    }
    if (step.done)
      return asText();
    const event = step.value;
    if (event.type === "keepalive")
      continue;
    buffered.push(event);
    if (event.type === "delta" && event.fallback === true)
      return asText();
    if (event.type === "reasoning")
      continue;
    if (event.type === "delta") {
      buffer += event.text;
      bufferBytes += byteLength(event.text);
      const leading = buffer.trimStart();
      if (leading === "")
        continue;
      if (leading[0] !== "{" || !couldBeToolEnvelope(leading))
        return asText();
      scanner.feed(event.text);
      if (scanner.isClosed) {
        const candidate = buffer.trim();
        const parsed = parseToolCalls(candidate, allowedNames);
        if (!parsed && isToolCallsEnvelope(tryJson(candidate))) {
          await closeQuietly(iterator);
          return { kind: "text", events: replay([invalidToolEvent()], null) };
        }
        if (!parsed)
          return asText();
        try {
          onTool?.({ text: candidate, calls: parsed.calls });
        } catch {}
        await closeQuietly(iterator);
        return { kind: "tool", text: candidate, calls: parsed.calls };
      }
      if (bufferBytes > limitBytes)
        return asText();
      continue;
    }
    if (event.type === "tool") {
      const calls = Array.isArray(event.calls) ? event.calls : [];
      if (calls.length > 0) {
        try {
          onTool?.({ text: "", calls });
        } catch {}
        await closeQuietly(iterator);
        return { kind: "tool", text: "", calls };
      }
    }
    return asText();
  }
}

export async function* sniffToolStream(events, allowedNames, limitBytes = SNIFF_LIMIT_BYTES, onTool) {
  const iterator = events[Symbol.asyncIterator]();
  const buffered = [];
  const scanner = new ObjectScanner;
  let buffer = "";
  let bufferBytes = 0;
  let decided = false;
  const flush = function* () {
    for (const event of buffered)
      yield event;
    buffered.length = 0;
  };
  try {
    for (;; ) {
      let step;
      try {
        step = await iterator.next();
      } catch (error) {
        if (!decided)
          yield* flush();
        yield { type: "error", error };
        return;
      }
      if (step.done) {
        if (!decided)
          yield* flush();
        return;
      }
      const event = step.value;
      if (decided) {
        yield event;
        continue;
      }
      if (event.type === "reasoning" || event.type === "keepalive") {
        yield event;
        continue;
      }
      if (event.type === "delta" && event.fallback === true) {
        decided = true;
        yield* flush();
        yield event;
        continue;
      }
      if (event.type === "delta") {
        buffered.push(event);
        buffer += event.text;
        bufferBytes += byteLength(event.text);
        const leading = buffer.trimStart();
        if (leading === "")
          continue;
        if (leading[0] !== "{" || !couldBeToolEnvelope(leading)) {
          decided = true;
          yield* flush();
          continue;
        }
        scanner.feed(event.text);
        if (scanner.isClosed) {
          const candidate = buffer.trim();
          const parsed = parseToolCalls(candidate, allowedNames);
          if (!parsed && isToolCallsEnvelope(tryJson(candidate))) {
            yield invalidToolEvent();
            return;
          }
          if (parsed) {
            try {
              onTool?.({ text: candidate, calls: parsed.calls });
            } catch {}
            yield { type: "tool", text: candidate, calls: parsed.calls };
            return;
          }
          decided = true;
          yield* flush();
          continue;
        }
        if (bufferBytes > limitBytes) {
          decided = true;
          yield* flush();
          continue;
        }
        continue;
      }
      decided = true;
      yield* flush();
      yield event;
    }
  } finally {
    await closeQuietly(iterator);
  }
}

const ENVELOPE_START = /\{\s*"tool_calls"\s*:/u;

function objectEnd(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      continue;
    }
    if (ch === '"')
      inString = true;
    else if (ch === "{")
      depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0)
        return i + 1;
    }
  }
  return -1;
}

function partialEnvelopeStart(text) {
  const brace = text.lastIndexOf("{");
  if (brace < 0)
    return -1;
  const tail = text.slice(brace);
  let pos = 1;
  while (pos < tail.length && /\s/u.test(tail[pos]))
    pos += 1;
  if (pos >= tail.length)
    return brace;
  if (tail[pos] !== '"')
    return -1;
  pos += 1;
  const key = "tool_calls";
  let index = 0;
  while (pos < tail.length) {
    const ch = tail[pos];
    if (ch === '"') {
      if (index !== key.length)
        return -1;
      return /^\s*$/u.test(tail.slice(pos + 1)) ? brace : -1;
    }
    if (ch === "\\" || index >= key.length || ch !== key[index])
      return -1;
    index += 1;
    pos += 1;
  }
  return brace;
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function messageUserText(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const calls = value.tool_calls;
  if (!Array.isArray(calls) || calls.length === 0)
    return null;
  let text = "";
  for (const call of calls) {
    if (!call || typeof call !== "object" || Array.isArray(call))
      return null;
    const name = typeof call.name === "string" ? call.name.trim() : "";
    if (name !== "message_user")
      return null;
    let args = call.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    if (args && typeof args === "object" && !Array.isArray(args) && args.state === "final" && typeof args.text === "string" && args.text)
      text = args.text;
  }
  return text;
}

function finalSuffix(emitted, finalText) {
  if (!finalText)
    return "";
  if (!emitted)
    return finalText;
  if (finalText.startsWith(emitted))
    return finalText.slice(emitted.length);
  return "";
}

function isToolCallsEnvelope(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.tool_calls));
}

function createEnvelopeFilter({ onEnvelope, onText, maxBytes = SNIFF_LIMIT_BYTES }) {
  let pending = "";
  let buffering = false;
  let scanPos = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;
  const resetScanner = () => {
    buffering = false;
    scanPos = 0;
    depth = 0;
    inString = false;
    escaped = false;
  };
  const scanForEnd = () => {
    for (let i = scanPos; i < pending.length; i += 1) {
      const ch = pending[i];
      if (inString) {
        if (escaped)
          escaped = false;
        else if (ch === "\\")
          escaped = true;
        else if (ch === '"')
          inString = false;
        continue;
      }
      if (ch === '"')
        inString = true;
      else if (ch === "{")
        depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0)
          return i + 1;
      }
    }
    scanPos = pending.length;
    return -1;
  };
  return {
    get pending() {
      return pending;
    },
    append(text) {
      if (text)
        pending += text;
    },
    *process(flushAll) {
      for (;; ) {
        if (!pending)
          return;
        if (buffering) {
          const end = scanForEnd();
          if (end < 0) {
            if (!flushAll && byteLength(pending) <= maxBytes)
              return;
            const text = pending;
            pending = "";
            resetScanner();
            yield* onText(text);
            return;
          }
          const objectText = pending.slice(0, end);
          pending = pending.slice(end);
          resetScanner();
          yield* onEnvelope(objectText);
          continue;
        }
        const match = ENVELOPE_START.exec(pending);
        if (match) {
          if (match.index > 0)
            yield* onText(pending.slice(0, match.index));
          pending = pending.slice(match.index);
          resetScanner();
          buffering = true;
          continue;
        }
        if (!flushAll) {
          const hold = partialEnvelopeStart(pending);
          if (hold > 0) {
            const text = pending.slice(0, hold);
            pending = pending.slice(hold);
            yield* onText(text);
            return;
          }
          if (hold === 0)
            return;
        }
        const text = pending;
        pending = "";
        yield* onText(text);
        return;
      }
    }
  };
}

export function stripToolCallsEnvelopes(text) {
  let pending = String(text ?? "");
  let output = "";
  for (;; ) {
    if (!pending)
      break;
    const match = ENVELOPE_START.exec(pending);
    if (!match) {
      output += pending;
      break;
    }
    if (match.index > 0)
      output += pending.slice(0, match.index);
    pending = pending.slice(match.index);
    const end = objectEnd(pending);
    if (end < 0) {
      output += pending;
      break;
    }
    const objectText = pending.slice(0, end);
    pending = pending.slice(end);
    if (!isToolCallsEnvelope(tryJson(objectText)))
      output += objectText;
  }
  return output;
}

export async function* sanitizeMessageUserStream(events, options = {}) {
  const iterator = events[Symbol.asyncIterator]();
  const maxBytes = Math.max(1024, Number(options.maxEnvelopeBytes) || SNIFF_LIMIT_BYTES);
  let emittedText = "";
  let messageUserSeen = false;
  const reasoningFilter = createEnvelopeFilter({
    maxBytes,
    *onText(text) {
      yield { type: "reasoning", text };
    },
    *onEnvelope(objectText) {
      if (!isToolCallsEnvelope(tryJson(objectText)))
        yield { type: "reasoning", text: objectText };
    },
  });
  const textFilter = createEnvelopeFilter({
    maxBytes,
    *onText(text) {
      emittedText += text;
      yield { type: "delta", text };
    },
    *onEnvelope(objectText) {
      const value = tryJson(objectText);
      const extracted = messageUserText(value);
      if (extracted !== null) {
        if (!messageUserSeen && extracted) {
          messageUserSeen = true;
          const suffix = finalSuffix(emittedText, extracted);
          if (suffix) {
            emittedText += suffix;
            yield { type: "delta", text: suffix };
          }
        }
      } else if (options.clientTools && emittedText.trim() && isToolCallsEnvelope(value)) {
        // 已输出正文时，后续信封可能是示例，不能当作独立工具请求执行。
        yield invalidToolEvent();
      } else {
        emittedText += objectText;
        yield { type: "delta", text: objectText };
      }
    },
  });
  try {
    for (;; ) {
      const step = await iterator.next();
      if (step.done) {
        yield* reasoningFilter.process(true);
        yield* textFilter.process(true);
        return;
      }
      const event = step.value;
      if (event.type === "keepalive") {
        yield event;
        continue;
      }
      if (event.type === "reasoning") {
        reasoningFilter.append(event.text);
        yield* reasoningFilter.process(false);
        continue;
      }
      yield* reasoningFilter.process(true);
      if (event.type === "delta" && event.fallback === true) {
        yield* textFilter.process(true);
        yield event;
        continue;
      }
      if (event.type === "delta") {
        textFilter.append(event.text);
        yield* textFilter.process(false);
        continue;
      }
      if (event.type === "final") {
        const suffix = finalSuffix(emittedText + textFilter.pending, event.text);
        if (suffix) {
          textFilter.append(suffix);
          yield* textFilter.process(false);
        }
        continue;
      }
      if (event.type === "done" || event.type === "error" || event.type === "failed" || event.type === "tool") {
        yield* textFilter.process(true);
        yield event;
        continue;
      }
      yield event;
    }
  } finally {
    await closeQuietly(iterator);
  }
}

export function stripMessageUserEnvelopes(text) {
  let pending = String(text ?? "");
  let output = "";
  let emittedText = "";
  let messageUserSeen = false;
  let buffering = false;
  for (;; ) {
    if (!pending)
      break;
    if (buffering) {
      const end = objectEnd(pending);
      if (end < 0) {
        output += pending;
        emittedText += pending;
        pending = "";
        break;
      }
      const objectText = pending.slice(0, end);
      pending = pending.slice(end);
      buffering = false;
      const extracted = messageUserText(tryJson(objectText));
      if (extracted !== null) {
        if (!messageUserSeen && extracted) {
          messageUserSeen = true;
          const suffix = finalSuffix(emittedText, extracted);
          if (suffix) {
            output += suffix;
            emittedText += suffix;
          }
        }
      } else {
        output += objectText;
        emittedText += objectText;
      }
      continue;
    }
    const match = ENVELOPE_START.exec(pending);
    if (match) {
      if (match.index > 0) {
        const before = pending.slice(0, match.index);
        output += before;
        emittedText += before;
      }
      pending = pending.slice(match.index);
      buffering = true;
      continue;
    }
    output += pending;
    emittedText += pending;
    pending = "";
  }
  return output;
}

export function sanitizeMessageUserMessages(messages) {
  if (!Array.isArray(messages))
    return messages;
  let changed = false;
  const out = messages.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.role !== "assistant")
      return message;
    const content = message.content;
    if (typeof content === "string") {
      const cleaned = stripMessageUserEnvelopes(content);
      if (cleaned === content)
        return message;
      changed = true;
      return { ...message, content: cleaned };
    }
    if (Array.isArray(content)) {
      let partChanged = false;
      const parts = content.map((part) => {
        if (!part || typeof part !== "object" || Array.isArray(part))
          return part;
        if (part.type !== "text" && part.type !== "input_text" && part.type !== "output_text")
          return part;
        if (typeof part.text !== "string")
          return part;
        const cleaned = stripMessageUserEnvelopes(part.text);
        if (cleaned === part.text)
          return part;
        partChanged = true;
        return { ...part, text: cleaned };
      });
      if (!partChanged)
        return message;
      changed = true;
      return { ...message, content: parts };
    }
    return message;
  });
  return changed ? out : messages;
}

async function closeQuietly(iterator) {
  try {
    await iterator.return?.(undefined);
  } catch {}
}
async function* replay(buffered, iterator) {
  try {
    for (const event of buffered)
      yield event;
    if (!iterator)
      return;
    for (;; ) {
      const step = await iterator.next();
      if (step.done)
        return;
      yield step.value;
    }
  } finally {
    try {
      await iterator?.return?.(undefined);
    } catch {}
  }
}
