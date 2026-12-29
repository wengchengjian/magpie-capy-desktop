import { CapyError, toOpenAiError } from "../domain/errors.mjs";
import { createStreamLifecycle } from "./stream-lifecycle.mjs";

const UTF8_ENCODER = new TextEncoder();

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalid(message) {
  return new CapyError("invalid_request", message);
}

function textOfPart(part) {
  if (typeof part === "string")
    return part;
  if (!isRecord(part))
    return "";
  if (part.type === "input_text" || part.type === "output_text" || part.type === "text")
    return typeof part.text === "string" ? part.text : "";
  if (part.type === "refusal")
    return typeof part.refusal === "string" ? part.refusal : "";
  return "";
}

function convertContent(content) {
  if (typeof content === "string")
    return content;
  if (!Array.isArray(content))
    return "";
  const parts = [];
  for (const part of content) {
    if (!isRecord(part))
      continue;
    if (part.type === "input_text" || part.type === "output_text" || part.type === "text") {
      parts.push({ type: "text", text: typeof part.text === "string" ? part.text : "" });
      continue;
    }
    if (part.type === "input_image" || part.type === "image_url" || part.type === "image") {
      const raw = part.image_url;
      const url = typeof raw === "string"
        ? raw
        : isRecord(raw) && typeof raw.url === "string"
          ? raw.url
          : typeof part.url === "string"
            ? part.url
            : "";
      if (!url)
        throw invalid("input_image 缺少 url");
      parts.push({
        type: "image_url",
        url,
        ...typeof part.name === "string" ? { name: part.name } : {},
        ...typeof part.media_type === "string" ? { mediaType: part.media_type } : {},
      });
      continue;
    }
    if (part.type === "input_file" || part.type === "file") {
      const file = isRecord(part.file) ? part.file : part;
      const name = typeof file.filename === "string" ? file.filename : typeof file.name === "string" ? file.name : undefined;
      const data = typeof file.file_data === "string" ? file.file_data : typeof file.data === "string" ? file.data : undefined;
      const url = typeof file.url === "string" ? file.url : typeof file.file_url === "string" ? file.file_url : undefined;
      if (!data && !url)
        throw invalid("input_file 缺少 file_data 或 file_url");
      parts.push({
        type: "file",
        ...name ? { name } : {},
        ...typeof file.media_type === "string" ? { mediaType: file.media_type } : {},
        ...data ? { data } : {},
        ...url ? { url } : {},
      });
      continue;
    }
    if (part.type === "refusal") {
      parts.push({ type: "text", text: typeof part.refusal === "string" ? part.refusal : "" });
    }
  }
  return parts;
}

function outputText(output) {
  if (typeof output === "string")
    return output;
  if (Array.isArray(output))
    return output.map(textOfPart).filter(Boolean).join("\n");
  if (output === undefined || output === null)
    return "";
  if (isRecord(output))
    return JSON.stringify(output);
  return String(output);
}

function convertInput(input) {
  if (typeof input === "string")
    return [{ role: "user", content: input }];
  if (!Array.isArray(input))
    throw invalid("input 必须是字符串或数组");
  const messages = [];
  for (const item of input) {
    if (!isRecord(item))
      continue;
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "function_call") {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!name)
        continue;
      const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : "";
      const args = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id: callId, name, arguments: args }],
      });
      continue;
    }
    if (type === "function_call_output") {
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      messages.push({
        role: "tool",
        toolCallId: callId,
        name: typeof item.name === "string" && item.name ? item.name : "tool",
        content: outputText(item.output),
      });
      continue;
    }
    if (type === "reasoning" || type === "item_reference")
      continue;
    if (type === "message" || typeof item.role === "string") {
      const role = typeof item.role === "string" ? item.role : "user";
      if (role !== "system" && role !== "developer" && role !== "user" && role !== "assistant" && role !== "tool")
        continue;
      messages.push({
        role,
        content: convertContent(item.content),
        ...typeof item.name === "string" ? { name: item.name } : {},
        ...typeof item.tool_call_id === "string" ? { toolCallId: item.tool_call_id } : {},
      });
    }
  }
  return messages;
}

function convertTools(tools) {
  if (!Array.isArray(tools))
    return undefined;
  const out = [];
  for (const tool of tools) {
    if (!isRecord(tool) || tool.type !== "function")
      continue;
    const fn = isRecord(tool.function) ? tool.function : tool;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name)
      continue;
    out.push({
      type: "function",
      function: {
        name,
        ...typeof fn.description === "string" ? { description: fn.description } : {},
        ...fn.parameters === undefined ? {} : { parameters: fn.parameters },
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

function convertToolChoice(value) {
  if (value === undefined)
    return undefined;
  if (typeof value === "string")
    return value;
  if (!isRecord(value))
    return undefined;
  if (value.type === "allowed_tools")
    return value;
  if (value.type === "function") {
    const name = typeof value.name === "string"
      ? value.name
      : isRecord(value.function) && typeof value.function.name === "string"
        ? value.function.name
        : "";
    if (name)
      return { type: "function", function: { name } };
  }
  return undefined;
}

export function parseResponsesRequest(body) {
  if (!isRecord(body))
    throw invalid("请求体必须是 JSON 对象");
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model)
    throw invalid("缺少 model");
  if (body.input === undefined || body.input === null)
    throw invalid("缺少 input");
  const messages = [];
  if (typeof body.instructions === "string" && body.instructions.trim())
    messages.push({ role: "system", content: body.instructions });
  messages.push(...convertInput(body.input));
  if (messages.length === 0)
    throw invalid("input 为空");
  const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
  const reasoningEffort = typeof reasoning.effort === "string"
    ? reasoning.effort
    : typeof body.reasoning_effort === "string"
      ? body.reasoning_effort
      : undefined;
  const tools = convertTools(body.tools);
  const toolChoice = convertToolChoice(body.tool_choice);
  const metadata = isRecord(body.metadata) ? body.metadata : {};
  const conversation = typeof body.conversation === "string"
    ? body.conversation
    : isRecord(body.conversation) && typeof body.conversation.id === "string"
      ? body.conversation.id
      : "";
  const conversationId = conversation
    || (typeof metadata.conversation_id === "string" ? metadata.conversation_id : "")
    || (typeof metadata.conversationId === "string" ? metadata.conversationId : "")
    || (typeof metadata.session_id === "string" ? metadata.session_id : "")
    || (typeof metadata.sessionId === "string" ? metadata.sessionId : "")
    || (typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "");
  return {
    model,
    messages,
    stream: body.stream === true,
    ...reasoningEffort ? { reasoningEffort } : {},
    ...tools ? { tools } : {},
    ...toolChoice !== undefined ? { toolChoice } : {},
    ...typeof body.parallel_tool_calls === "boolean" ? { parallelToolCalls: body.parallel_tool_calls } : {},
    ...typeof body.previous_response_id === "string" && body.previous_response_id
      ? { previousResponseId: body.previous_response_id }
      : {},
    store: body.store !== false,
    ...conversationId ? { conversationId } : {},
    metadata,
  };
}

function responsesUsage(usage) {
  const input = Math.max(0, usage?.promptTokens ?? 0);
  const output = Math.max(0, usage?.completionTokens ?? 0);
  const reasoning = Math.max(0, usage?.reasoningTokens ?? 0);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output,
    output_tokens_details: { reasoning_tokens: reasoning },
  };
}

function responseBody(meta, status, output, usage, error) {
  return {
    id: meta.id,
    object: "response",
    created_at: meta.created,
    status,
    model: meta.model,
    output,
    ...usage ? { usage } : {},
    ...error ? { error } : {},
  };
}

function reasoningItem(id, text, status = "completed") {
  return {
    id,
    type: "reasoning",
    status,
    summary: text ? [{ type: "summary_text", text }] : [],
  };
}

function messageItem(id, text, status = "completed") {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: status === "completed" ? [{ type: "output_text", text, annotations: [] }] : [],
  };
}

function functionCallItem(id, call, status = "completed", argumentsText = call.arguments) {
  return {
    id,
    type: "function_call",
    status,
    call_id: call.id,
    name: call.name,
    arguments: argumentsText,
  };
}

export function encodeResponsesCompletion({ id, model, createdAt, text = "", reasoning = "", calls = [], usage }) {
  const output = [];
  if (reasoning)
    output.push(reasoningItem(`rs_${id}`, reasoning));
  output.push(messageItem(`msg_${id}`, text));
  calls.forEach((call, index) => {
    output.push(functionCallItem(`fc_${id}_${index}`, call));
  });
  return new Response(JSON.stringify(responseBody({ id, model, created: createdAt }, "completed", output, responsesUsage(usage))), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function encodeResponsesStream(events, meta, usage, onCancel, onFinish) {
  const iterator = events[Symbol.asyncIterator]();
  const lifecycle = createStreamLifecycle(iterator, onCancel, onFinish);
  let started = false;
  let seq = 0;
  let reasoningIndex = -1;
  let reasoningClosed = false;
  let messageIndex = -1;
  let nextIndex = 0;
  let reasoningId = "";
  let messageId = "";
  let reasoningText = "";
  let totalReasoningText = "";
  let text = "";
  let toolText = "";
  let emittedText = false;
  const items = new Map;

  const stream = new ReadableStream({
    async pull(controller) {
      if (lifecycle.closed)
        return;
      const push = (event, data) => lifecycle.enqueue(controller, UTF8_ENCODER.encode(sse(event, { ...data, sequence_number: seq++ })));
      const sendCreated = () => {
        if (started)
          return true;
        started = true;
        return push("response.created", {
          type: "response.created",
          response: responseBody(meta, "in_progress", []),
        });
      };
      const closeReasoning = () => {
        if (reasoningIndex < 0 || reasoningClosed)
          return true;
        reasoningClosed = true;
        if (!push("response.reasoning_summary_text.done", {
          type: "response.reasoning_summary_text.done",
          item_id: reasoningId,
          output_index: reasoningIndex,
          summary_index: 0,
          text: reasoningText,
        }))
          return false;
        if (!push("response.reasoning_summary_part.done", {
          type: "response.reasoning_summary_part.done",
          item_id: reasoningId,
          output_index: reasoningIndex,
          summary_index: 0,
          part: { type: "summary_text", text: reasoningText },
        }))
          return false;
        const item = reasoningItem(reasoningId, reasoningText);
        if (!push("response.output_item.done", {
          type: "response.output_item.done",
          output_index: reasoningIndex,
          item,
        }))
          return false;
        items.set(reasoningIndex, item);
        return true;
      };
      const startReasoning = () => {
        if (reasoningIndex >= 0 && !reasoningClosed)
          return true;
        if (!sendCreated())
          return false;
        reasoningIndex = nextIndex++;
        reasoningClosed = false;
        reasoningText = "";
        reasoningId = reasoningIndex === 0 ? `rs_${meta.id}` : `rs_${meta.id}_${reasoningIndex}`;
        if (!push("response.output_item.added", {
          type: "response.output_item.added",
          output_index: reasoningIndex,
          item: reasoningItem(reasoningId, "", "in_progress"),
        }))
          return false;
        return push("response.reasoning_summary_part.added", {
          type: "response.reasoning_summary_part.added",
          item_id: reasoningId,
          output_index: reasoningIndex,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        });
      };
      const startMessage = () => {
        if (messageIndex >= 0)
          return true;
        if (!sendCreated() || !closeReasoning())
          return false;
        messageIndex = nextIndex++;
        messageId = `msg_${meta.id}`;
        if (!push("response.output_item.added", {
          type: "response.output_item.added",
          output_index: messageIndex,
          item: messageItem(messageId, "", "in_progress"),
        }))
          return false;
        return push("response.content_part.added", {
          type: "response.content_part.added",
          item_id: messageId,
          output_index: messageIndex,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        });
      };
      const finish = async () => {
        if (lifecycle.closed)
          return;
        sendCreated();
        const output = [];
        closeReasoning();
        if (messageIndex >= 0) {
          push("response.output_text.done", {
            type: "response.output_text.done",
            item_id: messageId,
            output_index: messageIndex,
            content_index: 0,
            text,
          });
          push("response.content_part.done", {
            type: "response.content_part.done",
            item_id: messageId,
            output_index: messageIndex,
            content_index: 0,
            part: { type: "output_text", text, annotations: [] },
          });
          const item = messageItem(messageId, text);
          push("response.output_item.done", {
            type: "response.output_item.done",
            output_index: messageIndex,
            item,
          });
          items.set(messageIndex, item);
        }
        for (const [index, item] of [...items.entries()].sort((left, right) => left[0] - right[0]))
          output[index] = item;
        const textTokens = usage?.estimateCompletionTokens ? usage.estimateCompletionTokens(text + toolText) : 0;
        const reasoningTokens = usage?.estimateCompletionTokens ? usage.estimateCompletionTokens(totalReasoningText) : 0;
        const completionTokens = usage?.completionTokens ?? textTokens + reasoningTokens;
        push("response.completed", {
          type: "response.completed",
          response: responseBody(meta, "completed", output.filter(Boolean), responsesUsage({
            promptTokens: usage?.promptTokens,
            completionTokens,
            reasoningTokens: usage?.reasoningTokens ?? reasoningTokens,
          })),
        });
        await lifecycle.complete(controller);
      };
      const fail = async (error) => {
        if (lifecycle.closed)
          return;
        sendCreated();
        const openAi = toOpenAiError(error);
        const code = openAi.error.code;
        const message = openAi.error.message;
        push("error", { type: "error", code, message, param: null });
        push("response.failed", {
          type: "response.failed",
          response: responseBody(meta, "failed", [], undefined, { code, message }),
        });
        await lifecycle.complete(controller);
      };
      try {
        for (;;) {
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
            if (!lifecycle.enqueue(controller, UTF8_ENCODER.encode(": keepalive\n\n"))) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "reasoning") {
            if (!startReasoning()) {
              await lifecycle.abort(controller);
              return;
            }
            reasoningText += event.text;
            totalReasoningText += event.text;
            if (!push("response.reasoning_summary_text.delta", {
              type: "response.reasoning_summary_text.delta",
              item_id: reasoningId,
              output_index: reasoningIndex,
              summary_index: 0,
              delta: event.text,
            })) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "delta") {
            emittedText = true;
            text += event.text;
            if (!startMessage() || !push("response.output_text.delta", {
              type: "response.output_text.delta",
              item_id: messageId,
              output_index: messageIndex,
              content_index: 0,
              delta: event.text,
            })) {
              await lifecycle.abort(controller);
            }
            return;
          }
          if (event.type === "final") {
            if (!emittedText && event.text) {
              emittedText = true;
              text = event.text;
              if (!startMessage() || !push("response.output_text.delta", {
                type: "response.output_text.delta",
                item_id: messageId,
                output_index: messageIndex,
                content_index: 0,
                delta: event.text,
              })) {
                await lifecycle.abort(controller);
              }
              return;
            }
            continue;
          }
          if (event.type === "tool") {
            sendCreated();
            closeReasoning();
            const calls = Array.isArray(event.calls) ? event.calls : [];
            for (let index = 0; index < calls.length; index += 1) {
              const call = calls[index];
              const outputIndex = nextIndex++;
              const itemId = `fc_${meta.id}_${outputIndex}`;
              const callId = typeof call.id === "string" && call.id ? call.id : `call_${meta.id}_${outputIndex}`;
              const withId = { id: callId, name: call.name, arguments: call.arguments };
              const item = functionCallItem(itemId, withId);
              toolText += `${call.name}${call.arguments}`;
              push("response.output_item.added", {
                type: "response.output_item.added",
                output_index: outputIndex,
                item: functionCallItem(itemId, withId, "in_progress", ""),
              });
              push("response.function_call_arguments.delta", {
                type: "response.function_call_arguments.delta",
                item_id: itemId,
                output_index: outputIndex,
                delta: call.arguments,
              });
              push("response.function_call_arguments.done", {
                type: "response.function_call_arguments.done",
                item_id: itemId,
                output_index: outputIndex,
                arguments: call.arguments,
              });
              push("response.output_item.done", {
                type: "response.output_item.done",
                output_index: outputIndex,
                item,
              });
              items.set(outputIndex, item);
            }
            await finish();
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
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    },
  });
}

export function encodeResponsesToolStream(meta, calls, usage) {
  let seq = 0;
  const chunks = [];
  const push = (event, data) => {
    chunks.push(sse(event, { ...data, sequence_number: seq++ }));
  };
  push("response.created", {
    type: "response.created",
    response: responseBody(meta, "in_progress", []),
  });
  const output = [];
  const messageId = `msg_${meta.id}`;
  const message = messageItem(messageId, "");
  output.push(message);
  push("response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: messageItem(messageId, "", "in_progress"),
  });
  push("response.output_text.done", {
    type: "response.output_text.done",
    item_id: messageId,
    output_index: 0,
    content_index: 0,
    text: "",
  });
  push("response.output_item.done", {
    type: "response.output_item.done",
    output_index: 0,
    item: message,
  });
  calls.forEach((call, index) => {
    const outputIndex = index + 1;
    const id = `fc_${meta.id}_${index}`;
    const item = functionCallItem(id, call);
    output.push(item);
    push("response.output_item.added", {
      type: "response.output_item.added",
      output_index: outputIndex,
      item: functionCallItem(id, call, "in_progress", ""),
    });
    push("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: id,
      output_index: outputIndex,
      delta: call.arguments,
    });
    push("response.function_call_arguments.done", {
      type: "response.function_call_arguments.done",
      item_id: id,
      output_index: outputIndex,
      arguments: call.arguments,
    });
    push("response.output_item.done", {
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
    });
  });
  push("response.completed", {
    type: "response.completed",
    response: responseBody(meta, "completed", output, responsesUsage(usage)),
  });
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(UTF8_ENCODER.encode(chunks.join("")));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      connection: "keep-alive",
    },
  });
}
