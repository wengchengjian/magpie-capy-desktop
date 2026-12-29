import { CapyError } from "./errors.mjs";
import { modelDisplayName } from "../adapters/capy/static-catalog.mjs";
export const EXTRA_FREE_MODELS = [
  {
    id: "zai/glm-5.3-flash-ads",
    name: "GLM-5.3-Flash (Free with ads)",
    reasoningModes: ["low", "high", "max"]
  },
  {
    id: "deepseek/deepseek-v4.1-flash-ads",
    name: "DeepSeek V4.1 Flash (Free with ads)",
    // Capy /app/models 的 limits.context，网关 /v1/models 用 context_window 核对。
    context: 1_048_576,
    reasoningModes: ["none", "low", "high", "max"]
  }
];
const EXTRA_FREE_BY_ID = new Map(EXTRA_FREE_MODELS.map((model) => [model.id, model]));
const FREE_MODEL_IDS = new Set([
  "particle/particle-1",
  ...EXTRA_FREE_MODELS.map(model => model.id),
  "deepseek/deepseek-v4.1-flash-1214-ads"
]);
export function isFreeModel(id) {
  return FREE_MODEL_IDS.has(String(id).trim());
}
function vendorOf(id) {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : "capy";
}
function normalizeModes(modes) {
  if (!modes)
    return [];
  const seen = new Set;
  for (const raw of modes) {
    const mode = String(raw).trim().toLowerCase();
    if (mode)
      seen.add(mode);
  }
  return [...seen];
}
function friendlyNameOf(id, rawName, isAds) {
  const trimmed = String(rawName ?? "").trim();
  const baseName = trimmed && trimmed !== id
    ? trimmed
    : EXTRA_FREE_BY_ID.get(id)?.name || modelDisplayName(id) || id;
  if (isAds && baseName !== id && !/\b(?:ads|free)\b/iu.test(baseName))
    return `${baseName} (Free with ads)`;
  return baseName;
}
export function describeModel(raw, options) {
  const id = String(raw.id).trim();
  const isAds = raw.ads === true || /-ads$/iu.test(id);
  const name = friendlyNameOf(id, raw.name, isAds);
  const reasoningModes = normalizeModes(raw.reasoningModes);
  return {
    id,
    name,
    vendor: vendorOf(id),
    free: raw.free === true || raw.ads === true || isFreeModel(id),
    context: raw.context ?? EXTRA_FREE_BY_ID.get(id)?.context,
    reasoningModes,
    capabilities: {
      text: true,
      image: true,
      pdf: true,
      attachment: true,
      tools: options.toolsEnabled
    }
  };
}
export function freeFirst(models) {
  return [...models].sort((a, b) => Number(b.free) - Number(a.free));
}
export function resolveModelId(requested, models) {
  const wanted = typeof requested === "string" ? requested.trim() : "";
  if (!wanted)
    throw new CapyError("invalid_request", "缺少 model");
  if (models.length === 0)
    throw new CapyError("model_not_found", "Capy 模型目录为空");
  const strip = (value) => value.replace(/^capy\//iu, "");
  const target = strip(wanted);
  const byId = models.find((model) => model.id === wanted || model.id === target);
  if (byId)
    return byId.id;
  const short = target.split("/").pop() ?? target;
  const byShort = models.filter((model) => (model.id.split("/").pop() ?? model.id) === short);
  if (byShort.length === 1)
    return byShort[0]?.id ?? "";
  if (byShort.length > 1)
    throw ambiguousModel(wanted, byShort);
  const normalize = (value) => value.toLowerCase().replace(/[\s._-]+/gu, "");
  const norm = normalize(target);
  const byName = models.find((model) => normalize(model.name) === norm || normalize(model.id) === norm);
  if (byName)
    return byName.id;
  const suggestions = suggestModels(target, models);
  const hint = suggestions.length > 0 ? `（当前账号可用相近模型：${suggestions.join("、")}）` : "";
  throw new CapyError("model_not_found", `Capy 不认识模型 "${wanted}"${hint}`, { detail: wanted });
}
function suggestModels(target, models) {
  const norm = (value) => String(value ?? "").toLowerCase().replace(/[\s._-]+/gu, "");
  const tokens = (value) => String(value ?? "").toLowerCase().split(/[^a-z0-9]+/u).filter((part) => part.length >= 2);
  const targetNorm = norm(target);
  const targetTokens = new Set(tokens(target));
  const targetShort = norm(target.split("/").pop() ?? target);
  const scored = [];
  for (const model of models) {
    const idNorm = norm(model.id);
    const shortNorm = norm(model.id.split("/").pop() ?? model.id);
    const nameNorm = norm(model.name);
    let score = 0;
    if (targetShort && (shortNorm.startsWith(targetShort) || targetShort.startsWith(shortNorm)))
      score += 6;
    else if (targetShort && (idNorm.includes(targetShort) || nameNorm.includes(targetShort)))
      score += 4;
    if (targetNorm && (idNorm.includes(targetNorm) || targetNorm.includes(idNorm)))
      score += 3;
    const modelTokens = tokens(`${model.id} ${model.name}`);
    for (const token of modelTokens) {
      if (targetTokens.has(token))
        score += 2;
    }
    if (score > 0)
      scored.push({ id: model.id, score, free: Boolean(model.free) });
  }
  scored.sort((a, b) => b.score - a.score || Number(b.free) - Number(a.free) || a.id.localeCompare(b.id));
  return scored.slice(0, 3).map((item) => item.id);
}
function ambiguousModel(wanted, candidates) {
  const ids = candidates.map((model) => model.id);
  return new CapyError("model_not_found", `模型 "${wanted}" 有多个候选：${ids.join("、")}，请用完整模型 id`, { detail: ids.join(",") });
}
export function reasoningModeOf(request, model) {
  const raw = String(request.reasoningEffort ?? "").trim().toLowerCase();
  if (!raw || !model)
    return "";
  return model.reasoningModes.includes(raw) ? raw : "";
}
