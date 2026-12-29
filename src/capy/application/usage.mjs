import { usage as buildUsageShape, usageWindow } from "../../quota.mjs";
import { isAuthError } from "../domain/errors.mjs";
import { keyHash } from "./key-hash.mjs";

const DEFAULT_TTL_MS = 60000;

export class UsageUseCase {
  options;
  constructor(options) {
    this.options = options;
  }

  async load(apiKey, signal) {
    const key = `usage:${await keyHash(apiKey)}`;
    const hit = this.options.cache?.get(key);
    if (hit)
      return hit;
    try {
      const [usageData, balance] = await Promise.all([
        this.options.publicApi.usage(apiKey, signal),
        this.options.publicApi.balance(apiKey, signal)
      ]);
      const snapshot = buildUsage(usageData, balance);
      this.options.cache?.set(key, snapshot, this.options.cacheTtlMs ?? DEFAULT_TTL_MS);
      return snapshot;
    } catch (error) {
      if (isAuthError(error))
        throw error;
      return {
        windows: [],
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean")
    return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function buildUsage(usageData, balance) {
  const data = usageData && typeof usageData === "object" ? usageData : {};
  const wallet = balance && typeof balance === "object" ? balance : {};
  const windows = [];
  const currency = String(wallet.currency ?? "USD").toUpperCase();
  const unlimited = wallet.unlimited === true;
  const remainingDollars = finiteNumber(wallet.remainingDollars);
  const remainingCents = finiteNumber(wallet.remainingCents);
  const remaining = remainingDollars !== null ? remainingDollars : remainingCents !== null ? remainingCents / 100 : null;
  const hasRemaining = remaining !== null;
  const limitDollars = finiteNumber(wallet.limitDollars ?? wallet.totalDollars ?? wallet.monthlyLimitDollars);
  const usedDollars = finiteNumber(wallet.usedDollars ?? wallet.spentDollars);
  const totalDollars = limitDollars !== null && limitDollars > 0
    ? limitDollars
    : hasRemaining && usedDollars !== null && usedDollars >= 0 && usedDollars + remaining > 0
      ? usedDollars + remaining
      : null;
  const resetsAt = isoOf(wallet.periodEnd);
  if (unlimited) {
    windows.push(usageWindow({ name: "余额", used: 0, display: "无限额度", unit: currency }));
  } else if (hasRemaining) {
    const usedPct = totalDollars !== null
      ? Math.max(0, Math.min(100, Math.round(((totalDollars - remaining) / totalDollars) * 100)))
      : remaining > 0 ? 0 : 100;
    const display = remaining <= 0
      ? "余额已用尽"
      : totalDollars !== null
        ? `${money(remaining, currency)} / ${money(totalDollars, currency)} 可用`
        : `${money(remaining, currency)} 可用`;
    windows.push(usageWindow({
      name: "余额",
      used: usedPct,
      display,
      unit: currency,
      ...resetsAt ? { resetsAt } : {}
    }));
  } else {
    windows.push(usageWindow({
      name: "余额",
      used: 100,
      display: "余额未知",
      ...resetsAt ? { resetsAt } : {}
    }));
  }
  const tokens = tokensText(data.tokens);
  if (tokens) {
    windows.push(usageWindow({ name: "Token", used: 0, aside: true, display: tokens, unit: "tokens" }));
  }
  return buildUsageShape({
    windows,
    ...unlimited ? { plan: "Unlimited" } : {},
    ...hasRemaining ? { balance: money(remaining, currency) } : {}
  });
}

export function withDeviceWindow(snapshot, device) {
  const deviceWindow = usageWindow({
    name: "无头设备",
    used: device.connected ? 0 : 100,
    aside: true,
    display: device.connected ? `已连接${device.name ? ` · ${device.name}` : ""}` : "未连接（点击对话后自动连接）"
  });
  return buildUsageShape({
    ...snapshot,
    windows: [...(snapshot.windows ?? []), deviceWindow]
  });
}

export function money(value, currency = "USD") {
  const symbol = currency === "USD" ? "$" : `${currency} `;
  if (!Number.isFinite(value))
    return `${symbol}0`;
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const body = Number.isInteger(abs) ? String(abs) : abs.toFixed(2);
  return `${sign}${symbol}${body}`;
}

function tokensText(tokens) {
  const input = Number(tokens?.inputTokens);
  const output = Number(tokens?.outputTokens);
  if (!Number.isFinite(input) && !Number.isFinite(output))
    return "";
  const compact = (value) => {
    if (!Number.isFinite(value))
      return "0";
    if (value >= 1e9)
      return `${(value / 1e9).toFixed(2)}B`;
    if (value >= 1e6)
      return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1000)
      return `${(value / 1000).toFixed(1)}k`;
    return String(value);
  };
  return `输入 ${compact(input)} / 输出 ${compact(output)} tokens`;
}

function isoOf(value) {
  if (value === null || value === undefined || value === "")
    return;
  if (typeof value === "number") {
    return new Date(value > 1000000000000 ? value : value * 1000).toISOString();
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
