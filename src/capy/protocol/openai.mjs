import { CapyError, retryAfterSeconds, toOpenAiError } from "../domain/errors.mjs";
import { createStreamLifecycle } from "./stream-lifecycle.mjs";
const UTF8_ENCODER = new TextEncoder();
export function parseChatRequest(body) {
  if (!isRecord(body))
    throw invalid("请求体必须是 JSON 对象");
  const messagesRaw = body.messages;
  if (!Array.isArray(messagesRaw) || messagesRaw.length === 0)
    throw invalid("messages 为空");
  if (messagesRaw.length > 2000)
    throw invalid("messages 最多 2000 条");
  const messages = messagesRaw.map(parseMessage);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model)
    throw invalid("缺少 model");
  const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
  const reasoningEffort = typeof body.reasoning_effort === "string" ? body.reasoning_effort : typeof reasoning.effort === "string" ? reasoning.effort : undefined;
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const conversation = typeof body.conversation === "string"
    ? body.conversation
    : isRecord(body.conversation) && typeof body.conversation.id === "string"
      ? body.conversation.id
      : "";
  const conversationId = conversation
    || (typeof body.conversation_id === "string" ? body.conversation_id : "")
    || (typeof body.conversationId === "string" ? body.conversationId : "")
    || (typeof body.session_id === "string" ? body.session_id : "")
    || (typeof body.sessionId === "string" ? body.sessionId : "")
    || (typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "")
    || (typeof metadata.conversation_id === "string" ? metadata.conversation_id : "")
    || (typeof metadata.conversationId === "string" ? metadata.conversationId : "")
    || (typeof metadata.session_id === "string" ? metadata.session_id : "")
    || (typeof metadata.sessionId === "string" ? metadata.sessionId : "");
  return {
    model,
    messages,
    stream: body.stream === true || body.stream === 1 || body.stream === "1" || body.stream === "true",
    ...reasoningEffort ? { reasoningEffort } : {},
    ...Array.isArray(body.tools) ? { tools: body.tools.map(parseTool) } : {},
    ...body.tool_choice === undefined ? {} : { toolChoice: body.tool_choice },
    ...typeof body.parallel_tool_calls === "boolean" ? { parallelToolCalls: body.parallel_tool_calls } : {},
    ...conversationId ? { conversationId } : {}
  };
}
function parseMessage(value) {
  if (!isRecord(value))
    throw invalid("messages 里有非对象项");
  const role = value.role;
  if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant" && role !== "tool") {
    throw invalid(`不支持的 role: ${String(role)}`);
  }
  const content = parseContent(value.content);
  const toolCalls = parseToolCalls(value.tool_calls);
  return {
    role,
    content,
    ...typeof value.name === "string" ? { name: value.name } : {},
    ...typeof value.tool_call_id === "string" ? { toolCallId: value.tool_call_id } : {},
    ...toolCalls ? { toolCalls } : {}
  };
}
function parseToolCalls(value) {
  if (!Array.isArray(value))
    return;
  const calls = [];
  for (const item of value) {
    if (!isRecord(item))
      continue;
    const fn = isRecord(item.function) ? item.function : item;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!id || !name)
      continue;
    const args = fn.arguments;
    const argsText = typeof args === "string" ? args : args === undefined ? "{}" : JSON.stringify(args);
    calls.push({ id, name, arguments: argsText });
  }
  return calls.length > 0 ? calls : undefined;
}
function parseContent(value) {
  if (typeof value === "string")
    return value;
  if (!Array.isArray(value))
    return "";
  return value.map((part) => {
    if (!isRecord(part))
      throw invalid("content part 必须是对象");
    const type = part.type;
    if (type === "text" || type === "input_text" || type === "output_text") {
      return { type, text: typeof part.text === "string" ? part.text : "" };
    }
    if (type === "image_url" || type === "input_image" || type === "image") {
      const raw = part.image_url;
      const url = typeof raw === "string" ? raw : isRecord(raw) && typeof raw.url === "string" ? raw.url : typeof part.url === "string" ? part.url : "";
      if (!url)
        throw invalid("image_url 缺少 url");
      return {
        type,
        url,
        ...typeof part.name === "string" ? { name: part.name } : {},
        ...typeof part.media_type === "string" ? { mediaType: part.media_type } : {}
      };
    }
    if (type === "file" || type === "input_file") {
      const file = isRecord(part.file) ? part.file : part;
      const name = typeof file.filename === "string" ? file.filename : typeof file.name === "string" ? file.name : undefined;
      const data = typeof file.file_data === "string" ? file.file_data : typeof file.data === "string" ? file.data : undefined;
      const url = typeof file.url === "string" ? file.url : undefined;
      return {
        type,
        ...name ? { name } : {},
        ...typeof file.media_type === "string" ? { mediaType: file.media_type } : {},
        ...data ? { data } : {},
        ...url ? { url } : {}
      };
    }
    throw invalid(`不支持的 content type: ${String(type)}`);
  });
}
function parseTool(value) {
  if (!isRecord(value) || value.type !== "function" || !isRecord(value.function)) {
    throw invalid("tools 必须是 function 工具");
  }
  const fn = value.function;
  const name = typeof fn.name === "string" ? fn.name.trim() : "";
  if (!name)
    throw invalid("tool.function.name 为空");
  return {
    type: "function",
    function: {
      name,
      ...typeof fn.description === "string" ? { description: fn.description } : {},
      ...fn.parameters === undefined ? {} : { parameters: fn.parameters }
    }
  };
}
function encodeChunk(meta, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  })}

`;
}
function encodeContentDelta(meta, text) {
  return encodeChunk(meta, { content: text });
}
function encodeReasoningDelta(meta, text) {
  return encodeChunk(meta, { reasoning_content: text });
}
function usageOf(usage) {
  const promptTokens = Math.max(0, usage?.promptTokens ?? 0);
  const completionTokens = Math.max(0, usage?.completionTokens ?? 0);
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
}
function encodeUsageChunk(meta, usage) {
  return `data: ${JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [],
    usage: usageOf(usage)
  })}

`;
}
export function encodeToolCallCompletion(id, model, created, calls, usage) {
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments }
        }))
      },
      finish_reason: "tool_calls"
    }],
    usage: usageOf(usage)
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeToolCallStream(meta, calls, usage) {
  const body = [
    encodeChunk(meta, { role: "assistant", content: null }),
    encodeChunk(meta, {
      tool_calls: calls.map((call, index) => ({
        index,
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments }
      }))
    }),
    encodeChunk(meta, {}, "tool_calls"),
    ...usage ? [encodeUsageChunk(meta, usage)] : [],
    SSE_DONE
  ].join("");
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive"
    }
  });
}
export function encodeCompletion(id, model, created, text, usage, reasoning = "") {
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text,
        ...reasoning ? { reasoning_content: reasoning } : {}
      },
      finish_reason: "stop"
    }],
    usage: usageOf(usage)
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeErrorResponse(error) {
  const body = toOpenAiError(error);
  const retryAfter = retryAfterSeconds(error);
  return new Response(JSON.stringify(body), {
    status: body.error.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...body.error.status === 401 ? { "x-magpie-sign-in": "expired" } : {},
      ...body.error.status === 429 && retryAfter !== null ? { "retry-after": String(retryAfter) } : {}
    }
  });
}
function encodeSseError(error) {
  return `data: ${JSON.stringify(toOpenAiError(error))}

data: [DONE]

`;
}
const SSE_DONE = `data: [DONE]

`;
export function encodeModelList(models, provider) {
  return new Response(JSON.stringify({
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: provider,
      name: model.name
    }))
  }), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
}
export function encodeChatStream(events, meta, usage, onCancel, onFinish) {
  const iterator = events[Symbol.asyncIterator]();
  const lifecycle = createStreamLifecycle(iterator, onCancel, onFinish);
  let roleSent = false;
  let emitted = false;
  let text = "";
  let toolText = "";
  const stream = new ReadableStream({
    async pull(controller) {
      if (lifecycle.closed)
        return;
      const push = (chunk) => lifecycle.enqueue(controller, UTF8_ENCODER.encode(chunk));
      const sendRole = () => {
        if (roleSent)
          return true;
        roleSent = true;
        return push(encodeChunk(meta, { role: "assistant", content: "" }));
      };
      const finish = async () => {
        if (lifecycle.closed)
          return;
        push(encodeChunk(meta, {}, "stop"));
        if (usage) {
          push(encodeUsageChunk(meta, {
            promptTokens: usage.promptTokens,
            completionTokens: usage.estimateCompletionTokens(text + toolText)
          }));
        }
        push(SSE_DONE);
        await lifecycle.complete(controller);
      };
      const fail = async (error) => {
        if (lifecycle.closed)
          return;
        push(encodeSseError(error));
        await lifecycle.complete(controller);
      };
      try {
        for (;; ) {
          if (lifecycle.closed)
            return;
          let step;
          try {
            step = await iterator.next();
          } catch (error) {
            await fail(error);
            return;
          }
          if (lifecycle.closed)
            return;
          if (step.done) {
            await fail(new CapyError("upstream_unavailable", "上游流在完成前中断"));
            return;
          }
          const event = step.value;
          if (event.type === "keepalive") {
            if (!push(": keepalive\n\n")) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "reasoning") {
            if (!sendRole() || !push(encodeReasoningDelta(meta, event.text))) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "delta") {
            emitted = true;
            text += event.text;
            if (!sendRole() || !push(encodeContentDelta(meta, event.text))) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "final") {
            if (!emitted && event.text) {
              emitted = true;
              text = event.text;
              if (!sendRole() || !push(encodeContentDelta(meta, event.text))) {
                await lifecycle.abort(controller);
              }
              return;
            }
            continue;
          }
          if (event.type === "tool") {
            sendRole();
            const calls = Array.isArray(event.calls) ? event.calls : [];
            if (calls.length > 0) {
              const mapped = calls.map((call, index) => ({
                id: typeof call.id === "string" && call.id ? call.id : `call_${meta.id}_${index}`,
                name: call.name,
                arguments: call.arguments,
              }));
              toolText += mapped.map((call) => `${call.name}${call.arguments}`).join("");
              push(encodeChunk(meta, {
                tool_calls: mapped.map((call, index) => ({
                  index,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments }
                }))
              }));
            }
            push(encodeChunk(meta, {}, "tool_calls"));
            if (usage) {
              push(encodeUsageChunk(meta, {
                promptTokens: usage.promptTokens,
                completionTokens: usage.estimateCompletionTokens(text + toolText)
              }));
            }
            push(SSE_DONE);
            await lifecycle.complete(controller);
            return;
          }
          if (event.type === "error") {
            await fail(event.error);
            return;
          }
          if (event.type === "done") {
            await finish();
            return;
          }
        }
      } catch {
        await lifecycle.abort(controller);
      }
    },
    async cancel(reason) {
      await lifecycle.cancel(reason);
    }
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive"
    }
  });
}
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function invalid(message) {
  return new CapyError("invalid_request", message);
}
