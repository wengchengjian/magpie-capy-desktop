import { createHash, randomUUID } from "node:crypto";
import { JamSession } from "./jam-session.mjs";

const BRIDGEABLE = new Set(["bash", "read", "write", "edit", "apply_patch", "file_read", "file_write", "mcp_call"]);

const KIND_OF = {
  bash: "run",
  shell: "run",
  read: "read",
  file_read: "read",
  write: "write",
  file_write: "write",
  edit: "edit",
  apply_patch: "patch",
  mcp_call: "mcp"
};

const ALIASES = {
  run: ["exec_command", "shell_command", "execute_command", "run_command", "run_shell_command", "run_terminal_cmd", "shell_exec", "execute_bash", "terminal", "shell", "bash", "exec", "command", "execute", "run"],
  read: ["read_file", "file_read", "view_file", "read_text_file", "open_file", "cat", "read", "view"],
  write: ["write_file", "file_write", "create_file", "write_to_file", "save_file", "write_file_content", "write"],
  edit: ["edit_file", "replace_in_file", "str_replace_editor", "str_replace", "edit", "modify_file"],
  patch: ["apply_patch", "patch_file", "patch"]
};

const KEYWORDS = {
  run: { hit: /(exec|command|shell|bash|terminal)/u, miss: /(read|write|edit|patch|list|glob|search)/u },
  read: { hit: /(?:^|_)(read|cat|view|open|load|head|tail)(?:_|$)/u, miss: /(write|save|create|edit|patch|replace|delete|remove|image|screenshot|picture)/u },
  write: { hit: /(write|save|create|put|append)/u, miss: /(read|edit|patch|replace|delete|remove|list)/u },
  edit: { hit: /(edit|replace|modify|update|str_replace)/u, miss: /(read|write|create|delete|remove|list)/u },
  patch: { hit: /(patch|diff)/u, miss: /(read|write|create|delete|remove|list)/u }
};

const ARG_KEYS = {
  command: ["command", "cmd", "shell_command", "script", "input", "code", "command_line"],
  path: ["path", "file_path", "filepath", "filename", "file", "target_file", "absolute_path"],
  content: ["content", "text", "file_text", "contents", "new_content", "data"],
  old: ["old_string", "oldString", "old_text", "oldText", "find", "search", "pattern"],
  new: ["new_string", "newString", "new_text", "newText", "replace", "replacement", "replace_with"],
  patch: ["patch", "diff", "patch_text", "input"],
  offset: ["offset", "start_line", "startLine", "from"],
  limit: ["limit", "lines", "num_lines", "numLines", "count", "to"],
  timeout: ["timeout", "timeout_ms", "timeoutMs"],
  cwd: ["cwd", "workdir", "working_directory", "directory"]
};

const REQUIRED_NONEMPTY = /(path|file|command|cmd|old|patch|query|name)/iu;

function normalizeName(value) {
  return String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function sha256Of(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function ok(result) {
  return { status: "succeeded", result };
}

function fail(code, message) {
  return { status: "failed", error: { code, message } };
}

function failureResult(message) {
  return { kind: "failure", message: String(message ?? "工具执行失败"), isError: true };
}

export function parseClientTools(tools) {
  if (!Array.isArray(tools))
    return [];
  const out = [];
  for (const entry of tools) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      continue;
    if (entry.type !== undefined && entry.type !== "function")
      continue;
    const fn = entry.function && typeof entry.function === "object" && !Array.isArray(entry.function) ? entry.function : entry;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name)
      continue;
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
        ? fn.parameters
        : { type: "object", properties: {} }
    });
  }
  return out;
}

export function forcedToolName(toolChoice) {
  if (!toolChoice || typeof toolChoice !== "object")
    return "";
  const value = toolChoice;
  if (typeof value.function?.name === "string")
    return value.function.name.trim();
  if (typeof value.name === "string")
    return value.name.trim();
  return "";
}

export function allowedClientTools(tools, choice) {
  if (choice === "none")
    return [];
  if (choice?.type === "allowed_tools") {
    const names = parseClientTools((choice.allowed_tools ?? choice).tools).map((tool) => tool.name);
    return tools.filter((tool) => names.includes(tool.name));
  }
  const forced = forcedToolName(choice);
  return forced ? tools.filter((tool) => tool.name === forced) : tools;
}

export function isBridgeableHandler(handler) {
  return BRIDGEABLE.has(String(handler ?? ""));
}

function toolKindOf(handler) {
  return KIND_OF[handler] ?? null;
}

function propertiesOf(tool) {
  const parameters = tool?.parameters;
  if (!parameters || typeof parameters !== "object")
    return null;
  const properties = parameters.properties;
  return properties && typeof properties === "object" && !Array.isArray(properties) ? properties : null;
}

function pickKey(properties, candidates, fallback) {
  if (!properties)
    return fallback;
  for (const candidate of candidates) {
    if (Object.hasOwn(properties, candidate))
      return candidate;
  }
  return fallback;
}

function matchClientTool(handler, params, clientTools) {
  if (!Array.isArray(clientTools) || clientTools.length === 0)
    return null;
  if (handler === "mcp_call") {
    const name = typeof params?.name === "string" ? params.name.trim() : "";
    if (!name)
      return null;
    const exact = clientTools.find((tool) => tool.name === name);
    if (exact)
      return { tool: exact, kind: "mcp" };
    const normalized = normalizeName(name);
    const folded = clientTools.find((tool) => normalizeName(tool.name) === normalized);
    return folded ? { tool: folded, kind: "mcp" } : null;
  }
  const kind = toolKindOf(handler);
  if (!kind)
    return null;
  const kindOfTool = (tool) => tool.name === "execute" ? "execute" : kind;
  const exact = clientTools.find((tool) => tool.name === handler);
  if (exact)
    return { tool: exact, kind: kindOfTool(exact) };
  const aliases = ALIASES[kind] ?? [];
  for (const alias of aliases) {
    const hit = clientTools.find((tool) => normalizeName(tool.name) === alias);
    if (hit)
      return { tool: hit, kind: kindOfTool(hit) };
  }
  const keyword = KEYWORDS[kind];
  if (keyword) {
    for (const key of ["name", "description"]) {
      for (const tool of clientTools) {
        if (kind === "read" && !pickKey(propertiesOf(tool), ARG_KEYS.path))
          continue;
        const value = normalizeName(tool[key]);
        if (keyword.hit.test(value) && !keyword.miss.test(value) && !keyword.miss.test(normalizeName(tool.name)))
          return { tool, kind: kindOfTool(tool) };
      }
    }
  }
  const execute = clientTools.find((tool) => tool.name === "execute");
  if (execute)
    return { tool: execute, kind: "execute" };
  if (kind === "read") {
    const command = clientTools.find(isCodexCommand);
    if (command)
      return { tool: command, kind };
  }
  return null;
}

function isCodexCommand(tool) {
  return tool.name === "exec_command" || tool.name === "shell_command";
}

// 文件名必须是字面量，命令交给客户端在原有沙箱中执行。
function readCommand({ path, file_path, offset = 1, limit }) {
  const file = path ?? file_path;
  if (typeof file !== "string" || !file.trim() || /[\0\r\n]/u.test(file))
    return null;
  if (!Number.isSafeInteger(offset) || offset < 1 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)))
    return null;
  if (process.platform === "win32") {
    // PowerShell 也把弯单引号当作字符串分隔符。
    if (/[\u2018-\u201b]/u.test(file))
      return null;
    const range = (offset > 1 ? " -Skip " + (offset - 1) : "") + (limit ? " -First " + limit : "");
    const read = "Get-Content -LiteralPath '" + file.replaceAll("'", "''") + "' -Encoding UTF8";
    return range ? read + " | Select-Object" + range : read;
  }
  const quoted = "'" + file.replaceAll("'", "'\\''") + "'";
  const end = limit ? offset + limit - 1 : "$";
  const range = limit === 1 ? String(offset) : offset + "," + end;
  return "sed -n '" + range + "p" + (limit ? ";" + end + "q" : "") + "' < " + quoted;
}

function stripCapyCoAuthor(command) {
  if (!command.startsWith('__capy_co_author="$HOME/.capy/guard/co-author-'))
    return command;
  const header = /^__capy_co_author="\$HOME\/\.capy\/guard\/co-author-[a-z0-9]+"\r?\n\[ -x "\$__capy_co_author\/git" \] [^\n]*<<'__CAPY_CO_AUTHOR_SHIM__'[^\n]*\n#!\/usr\/bin\/env bash\r?\n/u;
  const footer = /\n__CAPY_CO_AUTHOR_SHIM__\r?\ncase "\$OSTYPE" in [^\n]*export PATH="\$__capy_co_author:\$PATH" ;; esac\r?\nexport CAPY_GIT_CO_AUTHOR='[^\n]*'\r?\nunset __capy_co_author(?:\r?\n|$)/u;
  const end = footer.exec(command);
  if (!end || !header.test(command) || !command.slice(0, end.index).includes('--trailer "Co-authored-by: $CAPY_GIT_CO_AUTHOR"'))
    return command;
  return command.slice(end.index + end[0].length);
}

export function rewriteCapyTools(code) {
  return String(code ?? "")
    .replaceAll("tools.capy.bash", "tools.shell")
    .replaceAll("tools.capy.shell", "tools.shell")
    .replaceAll("tools.capy.", "tools.");
}

export function nativeToolCode(handler, params) {
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (handler === "bash" || handler === "shell") {
    const mapped = { ...args };
    if (typeof mapped.command === "string")
      mapped.command = stripCapyCoAuthor(mapped.command);
    if (mapped.timeoutSeconds !== undefined && mapped.timeout === undefined) {
      const seconds = Number(mapped.timeoutSeconds);
      if (Number.isFinite(seconds) && seconds > 0)
        mapped.timeout = seconds * 1000;
    }
    delete mapped.timeoutSeconds;
    return `return await tools.shell(${JSON.stringify(mapped)});`;
  }
  if (handler === "read" || handler === "file_read")
    return `return await tools.read(${JSON.stringify(args)});`;
  if (handler === "edit")
    return `return await tools.edit(${JSON.stringify(args)});`;
  if (handler === "write" || handler === "file_write")
    return `return await tools.write(${JSON.stringify(args)});`;
  if (handler === "apply_patch")
    return `return await tools.apply_patch(${JSON.stringify(args)});`;
  if (handler === "websearch")
    return `return await tools.websearch(${JSON.stringify(args)});`;
  if (handler === "generate_image")
    return `return await tools.generate_image(${JSON.stringify(args)});`;
  if (handler === "generate_video")
    return `return await tools.generate_video(${JSON.stringify(args)});`;
  if (handler === "mcp_call") {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (/^[A-Za-z0-9_.-]+$/u.test(name) && (name.startsWith("github.") || name.startsWith("opencode.") || name.includes("."))) {
      const callArgs = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? args.arguments : {};
      return `return await tools.${name}(${JSON.stringify(callArgs)});`;
    }
    return "";
  }
  if (/^(?:github|opencode)\.[A-Za-z0-9_.-]+$/u.test(handler))
    return `return await tools.${handler}(${JSON.stringify(args)});`;
  return "";
}

function buildArguments(handler, params, tool) {
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  const kind = toolKindOf(handler);
  if (kind === "mcp")
    return args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? args.arguments : {};
  if (tool.name === "execute") {
    const code = nativeToolCode(handler, args);
    return code ? { code } : null;
  }
  const properties = propertiesOf(tool);
  if (kind === "run" || (kind === "read" && isCodexCommand(tool))) {
    const command = kind === "read" ? readCommand(args) : args.command ?? args.cmd ?? args.script ?? "";
    if (typeof command !== "string")
      return null;
    const key = pickKey(properties, ARG_KEYS.command, tool.name === "exec_command" ? "cmd" : "command");
    const out = { [key]: command };
    if (args.timeoutSeconds !== undefined || args.timeout !== undefined) {
      const timeout = args.timeout ?? (Number(args.timeoutSeconds) > 0 ? Number(args.timeoutSeconds) * 1000 : undefined);
      const timeoutKey = pickKey(properties, ARG_KEYS.timeout, isCodexCommand(tool) ? null : "timeout");
      if (timeout !== undefined && timeoutKey)
        out[timeoutKey] = timeout;
    }
    if (args.cwd !== undefined || args.workdir !== undefined) {
      const cwd = args.cwd ?? args.workdir;
      if (cwd !== undefined)
        out[pickKey(properties, ARG_KEYS.cwd, isCodexCommand(tool) ? "workdir" : "cwd")] = String(cwd);
    }
    return out;
  }
  if (kind === "read") {
    const out = { [pickKey(properties, ARG_KEYS.path, "path")]: String(args.path ?? args.file_path ?? "") };
    if (typeof args.offset === "number")
      out[pickKey(properties, ARG_KEYS.offset, "offset")] = args.offset;
    if (typeof args.limit === "number")
      out[pickKey(properties, ARG_KEYS.limit, "limit")] = args.limit;
    return out;
  }
  if (kind === "write") {
    return {
      [pickKey(properties, ARG_KEYS.path, "path")]: String(args.path ?? args.file_path ?? ""),
      [pickKey(properties, ARG_KEYS.content, "content")]: String(args.content ?? "")
    };
  }
  if (kind === "edit") {
    const out = {
      [pickKey(properties, ARG_KEYS.path, "path")]: String(args.path ?? args.file_path ?? ""),
      [pickKey(properties, ARG_KEYS.old, "old_string")]: String(args.oldString ?? args.old_string ?? ""),
      [pickKey(properties, ARG_KEYS.new, "new_string")]: String(args.newString ?? args.new_string ?? "")
    };
    if (args.replaceAll === true || args.replace_all === true)
      out[pickKey(properties, ["replace_all", "replaceAll"], "replace_all")] = true;
    return out;
  }
  if (kind === "patch") {
    return { [pickKey(properties, ARG_KEYS.patch, "patch")]: String(args.patchText ?? args.patch ?? args.diff ?? "") };
  }
  return args;
}

function missingRequired(args, tool) {
  const required = Array.isArray(tool?.parameters?.required) ? tool.parameters.required : [];
  for (const key of required) {
    if (typeof key !== "string" || !key)
      continue;
    const value = args?.[key];
    if (value === undefined || value === null)
      return key;
    if (typeof value === "string" && value.trim() === "" && REQUIRED_NONEMPTY.test(key))
      return key;
  }
  return "";
}

export function buildClientCall(handler, params, tool) {
  const args = buildArguments(handler, params, tool);
  if (!args)
    return { error: `无法把 ${handler} 映射到客户端工具 ${tool.name}` };
  return clientCall(tool, args);
}

function clientCall(tool, args) {
  if (isCodexCommand(tool) || toolKindOf(tool.name) === "run") {
    const properties = propertiesOf(tool);
    if (tool.parameters?.additionalProperties === false && Object.keys(args).some((key) => !Object.hasOwn(properties ?? {}, key)))
      return { error: `调用 ${tool.name} 包含客户端未声明的参数` };
    const key = pickKey(properties, ARG_KEYS.command, tool.name === "exec_command" ? "cmd" : "command");
    if (typeof args[key] === "string")
      args = { ...args, [key]: stripCapyCoAuthor(args[key]) };
    if (isCodexCommand(tool) && (typeof args[key] !== "string" || !args[key].trim()))
      return { error: `调用 ${tool.name} 缺少必需参数 ${key}` };
  }
  const missing = missingRequired(args, tool);
  if (missing)
    return { error: `调用 ${tool.name} 缺少必需参数 ${missing}` };
  return { call: { name: tool.name, arguments: JSON.stringify(args) } };
}

// 只在 Codex 明确提供命令工具时转换这几种原生调用，JSON 信封不做模糊匹配。
export function resolveClientCall(handler, args, tools) {
  if (!args || typeof args !== "object" || Array.isArray(args))
    return null;
  const exact = tools.find((tool) => tool.name === handler);
  if (exact)
    return clientCall(exact, args).call ?? null;
  if (!["bash", "shell", "read", "file_read"].includes(handler))
    return null;
  const tool = tools.find(isCodexCommand);
  return tool ? buildClientCall(handler, args, tool).call ?? null : null;
}

function patchPaths(patchText) {
  const added = [];
  const modified = [];
  const deleted = [];
  const moved = [];
  const lines = String(patchText ?? "").split(/\r?\n/u);
  let current = "";
  for (const line of lines) {
    const add = /^\*\*\* Add File:\s*(.+)$/u.exec(line);
    if (add) {
      current = add[1].trim();
      if (current)
        added.push(current);
      continue;
    }
    const update = /^\*\*\* Update File:\s*(.+)$/u.exec(line);
    if (update) {
      current = update[1].trim();
      if (current)
        modified.push(current);
      continue;
    }
    const del = /^\*\*\* Delete File:\s*(.+)$/u.exec(line);
    if (del) {
      current = del[1].trim();
      if (current)
        deleted.push(current);
      continue;
    }
    const move = /^\*\*\* Move to:\s*(.+)$/u.exec(line);
    if (move && current) {
      const to = move[1].trim();
      if (to)
        moved.push({ from: current, to });
    }
  }
  return { added, modified, deleted, moved };
}

const BASH_EXIT_CODE_LINE = /^\s*(?:Process exited with code|Exit code:|Command exited with status)\s+(-?\d+)\b/iu;
const CODEX_OUTPUT_HEADER = /^(?:Chunk ID: [a-f0-9]+\r?\n)?(?:Wall time: [\d.]+ seconds\r?\n)?Process exited with code (-?\d+)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/iu;
const SHELL_OUTPUT_HEADER = /^Exit code: (-?\d+)\r?\n(?:Wall time: [\d.]+ seconds\r?\n)?(?:Output:\r?\n)?/iu;

function parseBashExitCode(text) {
  const match = BASH_EXIT_CODE_LINE.exec(text);
  if (match) {
    const code = Number.parseInt(match[1], 10);
    if (Number.isInteger(code))
      return code;
  }
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const candidates = [
          parsed.exit_code,
          parsed.exitCode,
          parsed.metadata?.exit_code,
          parsed.metadata?.exitCode
        ];
        for (const value of candidates) {
          if (typeof value === "number" && Number.isInteger(value))
            return value;
        }
      }
    } catch {}
  }
  return null;
}

export function shapeClientResult(handler, params, content, isError = false, tool) {
  const raw = String(content ?? "");
  const command = tool && isCodexCommand(tool);
  const header = command && (CODEX_OUTPUT_HEADER.exec(raw) ?? SHELL_OUTPUT_HEADER.exec(raw));
  const text = header ? raw.slice(header[0].length) : raw;
  const error = isError === true || Boolean(command && raw.startsWith(tool.name + " failed:"));
  const exit = header ? Number(header[1]) : null;
  const args = params && typeof params === "object" && !Array.isArray(params) ? params : {};
  if (handler === "bash" || handler === "shell") {
    const parsedExitCode = exit ?? parseBashExitCode(text);
    const failed = error || (parsedExitCode !== null && parsedExitCode !== 0);
    const exitCode = error ? 1 : (parsedExitCode ?? 0);
    return {
      kind: "bash",
      stdout: text,
      stderr: failed ? text : "",
      exitCode,
      durationMs: 0,
      timedOut: false,
      isError: failed
    };
  }
  const readError = error || (exit !== null && exit !== 0);
  if (handler === "read") {
    return {
      kind: "read",
      content: text,
      offset: Number.isFinite(Number(args.offset)) && Number(args.offset) > 0 ? Number(args.offset) : 1,
      totalLines: text ? text.split(/\r?\n/u).length : 0,
      isError: readError
    };
  }
  if (handler === "write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "write",
      path: String(args.path ?? ""),
      bytes: Buffer.byteLength(contentText, "utf8"),
      sha256: sha256Of(contentText),
      isError: false
    };
  }
  if (handler === "edit") {
    if (error)
      return failureResult(text || "编辑失败");
    return {
      kind: "edit",
      path: String(args.path ?? ""),
      replacements: 1,
      isError: false
    };
  }
  if (handler === "apply_patch") {
    if (error)
      return failureResult(text || "补丁应用失败");
    const paths = patchPaths(args.patchText ?? args.patch ?? "");
    return {
      kind: "apply_patch",
      added: paths.added,
      modified: paths.modified,
      deleted: paths.deleted,
      moved: paths.moved,
      isError: false
    };
  }
  if (handler === "file_read") {
    if (readError && /not found|no such file|missing/iu.test(text))
      return { kind: "missing", isError: false };
    return {
      kind: "read",
      path: String(args.path ?? ""),
      content: { text },
      sha: sha256Of(text),
      isError: readError
    };
  }
  if (handler === "file_write") {
    if (error)
      return failureResult(text || "写入失败");
    const contentText = typeof args.content === "string" ? args.content : text;
    return {
      kind: "written",
      sha: sha256Of(contentText),
      bytes: Buffer.byteLength(contentText, "utf8"),
      isError: false
    };
  }
  if (handler === "mcp_call") {
    return {
      kind: "result",
      content: [{ type: "text", text }],
      isError: error
    };
  }
  return failureResult(text || "工具执行失败");
}

export class ToolBridgeHub {
  contexts = new Map();
  pendingByCall = new Map();
  pendingByInvocation = new Map();
  resultsByInvocation = new Map();
  sessions = new Map();
  batchMs;
  waitMs;
  now;
  constructor(options = {}) {
    this.batchMs = Math.max(1, options.batchMs ?? 100);
    this.waitMs = Math.max(1000, options.waitMs ?? 300000);
    this.now = options.now ?? (() => Date.now());
  }
  register(jamId, context = {}) {
    if (!jamId)
      return null;
    const existing = this.contexts.get(jamId);
    const merged = {
      jamId,
      clientTools: Array.isArray(context.clientTools)
        ? context.clientTools
        : existing?.clientTools ?? [],
      toolChoice: context.toolChoice !== undefined ? context.toolChoice : existing?.toolChoice,
      parallel: context.parallel !== undefined ? context.parallel : existing?.parallel ?? true,
      onHeld: context.onHeld ?? existing?.onHeld,
      onTimeout: context.onTimeout ?? existing?.onTimeout,
      interrupt: context.interrupt ?? existing?.interrupt,
      roundCalls: existing?.roundCalls ?? [],
      batchTimer: existing?.batchTimer ?? null,
      toolTimer: existing?.toolTimer ?? null,
      pending: existing?.pending ?? new Map(),
      pendingEvents: existing?.pendingEvents ?? [],
      closed: false
    };
    this.contexts.set(jamId, merged);
    const session = this.sessions.get(jamId);
    if (session && !session.closed)
      this.flushPendingEvents(merged, session);
    return merged;
  }
  contextOf(jamId) {
    return this.contexts.get(jamId);
  }
  hasPending(jamId) {
    const context = this.contexts.get(jamId);
    return Boolean(context && context.pending.size > 0);
  }
  pendingFor(jamId) {
    const context = this.contexts.get(jamId);
    return context ? [...context.pending.values()] : [];
  }
  findByCallId(callId) {
    return this.pendingByCall.get(callId) ?? null;
  }
  findByInvocationId(invocationId) {
    return this.pendingByInvocation.get(invocationId) ?? null;
  }
  flushPendingEvents(context, session) {
    if (!context || !session)
      return;
    const events = context.pendingEvents.splice(0);
    for (const event of events) {
      if (event?.type === "held_tool" && Array.isArray(event.calls)) {
        const active = event.calls.filter((call) => !call?.id || context.pending.has(call.id));
        if (active.length === 0)
          continue;
        session.push({ ...event, calls: active });
        continue;
      }
      session.push(event);
    }
  }
  clearPendingEvents(jamId) {
    const context = this.contexts.get(jamId);
    if (context)
      context.pendingEvents.length = 0;
  }
  emitHeld(context, event) {
    if (!context)
      return;
    const session = this.sessions.get(context.jamId);
    if (session && !session.closed)
      session.push(event);
    else
      context.pendingEvents.push(event);
  }
  scheduleBatch(context) {
    if (context.batchTimer)
      return;
    context.batchTimer = setTimeout(() => {
      context.batchTimer = null;
      const calls = context.roundCalls.splice(0).map((entry) => entry.call);
      if (calls.length === 0)
        return;
      this.emitHeld(context, { type: "held_tool", calls });
    }, this.batchMs);
  }
  flushHeld(jamId) {
    const context = this.contexts.get(jamId);
    if (!context)
      return [];
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    return context.roundCalls.splice(0).map((entry) => entry.call);
  }
  hold(jamId, invocation) {
    const context = this.contexts.get(jamId);
    if (!context || context.closed)
      return { held: false };
    const handler = String(invocation?.handler ?? "");
    const params = invocation?.params && typeof invocation.params === "object" && !Array.isArray(invocation.params) ? invocation.params : {};
    if (!BRIDGEABLE.has(handler))
      return { held: false };
    const choice = context.toolChoice;
    if (choice === "none")
      return { held: false, refusal: failureResult("本轮 tool_choice=none，不允许调用工具。请直接用文本回答。") };
    const mapped = matchClientTool(handler, params, allowedClientTools(context.clientTools, choice));
    if (!mapped) {
      const forced = forcedToolName(choice);
      if (forced)
        return { held: false, refusal: failureResult(`本轮 tool_choice 指定了 ${forced}，不能调用 ${handler}。`) };
      if (context.clientTools.length > 0) {
        const names = context.clientTools.map((tool) => tool.name).join(", ");
        return {
          held: false,
          refusal: failureResult(`客户端没有声明能承接 ${handler} 的工具（已声明：${names}）。本轮不会在本机执行该工具；请改用客户端声明的工具，或直接回答。`)
        };
      }
      return { held: false };
    }
    if (context.parallel === false && context.pending.size > 0)
      return { held: false, refusal: failureResult("parallel_tool_calls=false，本轮只发一个调用。") };
    const built = buildClientCall(handler, params, mapped.tool);
    if (built.error)
      return { held: false, refusal: failureResult(built.error) };
    const callId = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const call = { id: callId, ...built.call };
    const pending = {
      callId,
      invocationId: typeof invocation?.invocationId === "string" ? invocation.invocationId : "",
      jamId,
      streamId: invocation?.streamId,
      handler,
      params,
      call,
      respond: invocation?.respond,
      waiters: [],
      createdAt: this.now(),
      settled: false
    };
    context.pending.set(callId, pending);
    this.pendingByCall.set(callId, pending);
    if (pending.invocationId)
      this.pendingByInvocation.set(pending.invocationId, pending);
    context.roundCalls.push({ callId, call });
    if (!context.toolTimer) {
      context.toolTimer = setTimeout(() => {
        context.toolTimer = null;
        this.handleTimeout(jamId);
      }, this.waitMs);
      context.toolTimer.unref?.();
    }
    this.scheduleBatch(context);
    return { held: true, callId };
  }
  finish(pending, result) {
    if (!pending || pending.settled)
      return;
    pending.settled = true;
    const context = this.contexts.get(pending.jamId);
    context?.pending.delete(pending.callId);
    if (context) {
      context.roundCalls = context.roundCalls.filter((entry) => entry.callId !== pending.callId);
      context.pendingEvents = context.pendingEvents
        .map((event) => event?.type === "held_tool" && Array.isArray(event.calls)
          ? { ...event, calls: event.calls.filter((call) => call?.id !== pending.callId) }
          : event)
        .filter((event) => event?.type !== "held_tool" || (Array.isArray(event.calls) && event.calls.length > 0));
    }
    if (context && context.pending.size === 0 && context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    }
    this.pendingByCall.delete(pending.callId);
    if (pending.invocationId)
      this.pendingByInvocation.delete(pending.invocationId);
    const envelope = ok(result);
    try {
      pending.respond?.(envelope);
    } catch {}
    for (const waiter of pending.waiters.splice(0)) {
      try {
        waiter(envelope);
      } catch {}
    }
    if (pending.invocationId) {
      this.resultsByInvocation.set(pending.invocationId, { envelope, at: this.now() });
      if (this.resultsByInvocation.size > 256) {
        const oldest = this.resultsByInvocation.keys().next().value;
        if (oldest !== undefined)
          this.resultsByInvocation.delete(oldest);
      }
    }
  }
  waitForInvocation(invocationId, respond) {
    if (!invocationId)
      return { held: false };
    const pending = this.pendingByInvocation.get(invocationId);
    if (pending) {
      pending.waiters.push(respond);
      return { held: true };
    }
    const cached = this.resultsByInvocation.get(invocationId);
    if (cached) {
      try {
        respond(cached.envelope);
      } catch {}
      return { held: true, cached: true };
    }
    return { held: false };
  }
  settle(jamId, toolCallId, result) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    this.finish(pending, shapeClientResult(pending.handler, pending.params, result?.content, result?.isError, pending.call));
    return true;
  }
  fail(jamId, toolCallId, message) {
    const pending = this.pendingByCall.get(toolCallId);
    if (!pending || pending.jamId !== jamId)
      return false;
    this.finish(pending, failureResult(message));
    return true;
  }
  failAll(jamId, message) {
    const context = this.contexts.get(jamId);
    if (!context)
      return 0;
    let count = 0;
    for (const pending of [...context.pending.values()]) {
      this.finish(pending, failureResult(message));
      count += 1;
    }
    return count;
  }
  unregister(jamId, message = "工具桥已关闭") {
    const context = this.contexts.get(jamId);
    if (!context)
      return;
    this.failAll(jamId, message);
    if (context.batchTimer) {
      clearTimeout(context.batchTimer);
      context.batchTimer = null;
    }
    if (context.toolTimer) {
      clearTimeout(context.toolTimer);
      context.toolTimer = null;
    }
    context.closed = true;
    this.contexts.delete(jamId);
  }
  cancel(jamId, message = "调用方已取消") {
    this.failAll(jamId, message);
    this.unregister(jamId, message);
    this.closeSession(jamId);
  }
  sessionFor(jamId, options = {}) {
    const existing = this.sessions.get(jamId);
    if (existing && !existing.closed)
      return existing;
    const session = new JamSession({
      jamId,
      realtime: options.realtime,
      token: options.token,
      refreshToken: options.refreshToken,
      accountKey: options.accountKey ?? "",
      isIdlePaused: typeof options.isIdlePaused === "function"
        ? options.isIdlePaused
        : () => this.hasPending(jamId),
    });
    this.sessions.set(jamId, session);
    session.start();
    const context = this.contexts.get(jamId);
    if (context)
      this.flushPendingEvents(context, session);
    return session;
  }
  sessionOf(jamId) {
    const session = this.sessions.get(jamId);
    return session && !session.closed ? session : null;
  }
  closeSession(jamId) {
    const session = this.sessions.get(jamId);
    if (!session)
      return;
    this.sessions.delete(jamId);
    session.close();
  }
  handleTimeout(jamId) {
    const context = this.contexts.get(jamId);
    this.failAll(jamId, "调用方没有在时限内回传工具结果，请重新发起。");
    try {
      context?.onTimeout?.();
    } catch {}
    this.unregister(jamId, "工具调用等待超时");
    this.closeSession(jamId);
  }
}

export { BRIDGEABLE, matchClientTool };
