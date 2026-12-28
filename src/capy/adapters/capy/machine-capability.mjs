export const DEFAULT_MACHINE_CAPABILITY = "full";
export const MACHINE_TOOLS_ENV = "MAGPIE_CAPY_MACHINE_TOOLS";
const FILE_HANDLERS = [
  "worktree_ensure",
  "worktree_list",
  "context_scan",
  "workspace_index",
  "read",
  "file_read",
  "write",
  "edit",
  "file_write"
];
const UNIMPLEMENTED_HANDLERS = ["bash_output", "volume_landed", "volume_probe"];
const FULL_ONLY_HANDLERS = ["bash"];
export function machineCapabilityOf(env, onWarn) {
  const raw = String(env[MACHINE_TOOLS_ENV] ?? "").trim().toLowerCase();
  if (!raw)
    return DEFAULT_MACHINE_CAPABILITY;
  if (raw === "off" || raw === "files" || raw === "full")
    return raw;
  onWarn?.(`${MACHINE_TOOLS_ENV}=${raw} 不是 off|files|full，按 ${DEFAULT_MACHINE_CAPABILITY} 处理`);
  return DEFAULT_MACHINE_CAPABILITY;
}
export function allowedHandlers(capability) {
  if (capability === "off")
    return new Set;
  if (capability === "files")
    return new Set(FILE_HANDLERS);
  return new Set([...FILE_HANDLERS, ...FULL_ONLY_HANDLERS]);
}
export function refusalFor(handler, capability) {
  const name = String(handler ?? "").trim();
  if (!name)
    return unavailableMessage("unknown");
  if (UNIMPLEMENTED_HANDLERS.includes(name))
    return unavailableMessage(name);
  if (capability === "off") {
    return `所有机器工具已禁用（${MACHINE_TOOLS_ENV}=off，重启后生效）。不要重试任何机器工具；请直接告知用户当前无法执行工具。`;
  }
  if (FULL_ONLY_HANDLERS.includes(name) && capability !== "full") {
    return `命令执行已禁用（当前 ${MACHINE_TOOLS_ENV}=files，仅允许文件工具：${FILE_HANDLERS.join("、")}）。不要重试 bash；请改用文件工具，或告知用户设置 ${MACHINE_TOOLS_ENV}=full 并重启。`;
  }
  if (!allowedHandlers(capability).has(name))
    return unavailableMessage(name);
  return null;
}
function unavailableMessage(handler) {
  return `无头设备未实现 ${handler}；不要重试该工具；浏览器/computer 等工具不会执行。`;
}
export function shouldWarnFull(capability) {
  return capability === "full";
}
