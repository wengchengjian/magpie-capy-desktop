const FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu;
function functionOf(tool) {
  const name = String(tool.function.name ?? "").trim();
  if (!name)
    return null;
  return {
    name,
    description: String(tool.function.description ?? "").trim(),
    parameters: tool.function.parameters ?? { type: "object", properties: {} }
  };
}
function forcedName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object")
    return "";
  const value = toolChoice;
  return typeof value.function?.name === "string" ? value.function.name : typeof value.name === "string" ? value.name : "";
}

export class PromptToolBridge {
  instruction(tools, toolChoice) {
    if (toolChoice === "none")
      return "";
    const defs = tools.map(functionOf).filter((item) => Boolean(item));
    if (defs.length === 0)
      return "";
    const forced = forcedName(toolChoice);
    const required = forced || toolChoice === "required";
    const lines = [
      "# Tools",
      "IMPORTANT: Capy's native tools (execute, read, write, edit, bash, wait, search, describe, etc.) are DISABLED for this request. Calling them returns an error and does not reach the user. You must use the JSON envelope below to call the client's tools.",
      `Client tools available: ${defs.map((item) => item.name).join(", ")}`,
      "You can call these tools when the user's request needs them:",
      JSON.stringify(defs, null, 2),
      "",
      "Use only the tools listed above. Do not call Capy's built-in tools (execute, read, write, edit, bash, etc.) directly or through this JSON envelope, even when a client tool has the same name; the client will run the tool you name and send the result back.",
      "If the client provides a tool named `execute`, call it through the JSON envelope, not as a native tool. The client's `execute` runtime has its own `tools.*` catalog; do not assume Capy's `tools.capy.*` names.",
      "`message_user` is the only native Capy tool you may call. Never put `message_user` in this JSON envelope; if you use it, call it natively. If you answer in text, do not also emit a `message_user` JSON envelope.",
      "To call a client tool, reply with exactly one JSON object and nothing else:",
      '{"tool_calls":[{"name":"<tool_name>","arguments":{}}]}',
      "Do not wrap the JSON in a code fence. Do not add text before or after it.",
      "If no client tool is needed, answer normally in text."
    ];
    if (forced)
      lines.push(`You must call the tool "${forced}" now.`);
    else if (required)
      lines.push("You must call at least one tool now.");
    return lines.join(`
`);
  }
  parse(text, allowedNames) {
    return parseToolCalls(text, allowedNames);
  }
}
function normalizeArguments(value) {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text)
      return "{}";
    try {
      return JSON.stringify(JSON.parse(text) ?? {});
    } catch {
      return text;
    }
  }
  if (value === undefined || value === null)
    return "{}";
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}
function callsFromArray(raw, allowed) {
  const calls = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item))
      continue;
    const record = item;
    const fn = record.function && typeof record.function === "object" && !Array.isArray(record.function) ? record.function : record;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name)
      continue;
    if (!allowed.has(name))
      return null;
    calls.push({ name, arguments: normalizeArguments(fn.arguments) });
  }
  return calls.length > 0 ? calls : null;
}
function envelopeCalls(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return null;
  const record = value;
  if (!Array.isArray(record.tool_calls))
    return null;
  return callsFromArray(record.tool_calls, allowed);
}
export function parseToolCalls(text, allowedNames) {
  const allowed = new Set(allowedNames.map((name) => String(name).trim()).filter(Boolean));
  if (allowed.size === 0)
    return null;
  const trimmed = String(text ?? "").trim();
  if (!trimmed)
    return null;
  const direct = tryJson(stripOneFence(trimmed));
  if (direct !== undefined) {
    const calls = envelopeCalls(direct, allowed);
    return calls ? { calls } : null;
  }
  const objects = topLevelObjects(trimmed);
  if (objects.length !== 1)
    return null;
  const parsed = tryJson(objects[0] ?? "");
  if (parsed === undefined)
    return null;
  const calls = envelopeCalls(parsed, allowed);
  return calls ? { calls } : null;
}
function stripOneFence(text) {
  return FENCE.exec(text)?.[1]?.trim() ?? text;
}
function tryJson(text) {
  const trimmed = text.trim();
  if (!trimmed)
    return;
  try {
    return JSON.parse(trimmed);
  } catch {
    return;
  }
}
function topLevelObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0;i < text.length; i += 1) {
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
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0)
        start = i;
      depth += 1;
      continue;
    }
    if (ch === "}") {
      if (depth === 0)
        continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
        if (out.length > 1)
          return out;
      }
    }
  }
  return out;
}
