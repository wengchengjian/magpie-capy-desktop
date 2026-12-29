import { CapyError, isAdsGateMatch } from "../domain/errors.mjs";

export class PublicSseNormalizer {
  partial = new Map;
  finalText = "";
  lastText = "";
  lastCallId = "";
  sawDelta = false;
  sawDone = false;
  sawRunEnd = false;
  dropped = false;
  errored = false;
  finished = false;
  finishEmitted = false;
  push(frame) {
    if (this.errored || this.finished)
      return [];
    switch (frame.event) {
      case "assistant":
        return this.onAssistant(parseJson(frame.data));
      case "transcript":
        return this.onTranscript(parseJson(frame.data));
      case "error":
        return this.onError(parseJson(frame.data));
      case "turn":
        this.onTurn(parseJson(frame.data));
        return [];
      case "run":
        this.onRun(parseJson(frame.data));
        return [];
      case "done":
        this.sawDone = true;
        this.finished = true;
        return [];
      default:
        return [];
    }
  }
  finish() {
    if (this.errored || this.finishEmitted)
      return [];
    this.finishEmitted = true;
    if (!this.completed) {
      this.finished = true;
      return [{
        type: "error",
        error: new CapyError("upstream_unavailable", "上游流在完成前中断")
      }];
    }
    const events = [];
    const text = this.dropped ? "" : this.finalText || this.lastText;
    if (text)
      events.push({ type: "final", text });
    events.push({ type: "done" });
    this.finished = true;
    return events;
  }
  get completed() {
    return this.sawDone || this.sawRunEnd;
  }
  get text() {
    return this.dropped ? "" : this.finalText || this.lastText;
  }
  get hasError() {
    return this.errored;
  }
  onAssistant(payload) {
    if (!payload)
      return [];
    const callId = typeof payload.callId === "string" ? payload.callId : "";
    const piece = typeof payload.text === "string" ? payload.text : "";
    if (!callId || !piece)
      return [];
    if (this.lastCallId && callId !== this.lastCallId) {
      this.finalText = "";
    }
    this.lastCallId = callId;
    const previous = this.partial.get(callId) ?? "";
    if (piece.length < previous.length && previous.startsWith(piece)) {
      this.partial.set(callId, piece);
      this.lastText = piece;
      this.dropped = false;
      return [];
    }
    const grows = piece.startsWith(previous);
    const next = grows ? piece : previous + piece;
    const delta = grows ? piece.slice(previous.length) : piece;
    this.partial.set(callId, next);
    this.lastText = next;
    this.dropped = false;
    if (!delta)
      return [];
    this.sawDelta = true;
    return [{ type: "delta", text: delta }];
  }
  onTranscript(payload) {
    if (!payload || payload.source !== "assistant")
      return [];
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text)
      return [];
    const callId = typeof payload.callId === "string" ? payload.callId : "";
    if (callId && this.lastCallId && callId !== this.lastCallId)
      return [];
    if (callId)
      this.lastCallId = callId;
    const previous = this.lastText;
    this.finalText = text;
    this.lastText = text;
    this.dropped = false;
    if (!this.sawDelta) {
      this.sawDelta = true;
      return [{ type: "delta", text }];
    }
    if (previous && text.startsWith(previous) && text.length > previous.length) {
      return [{ type: "delta", text: text.slice(previous.length) }];
    }
    return [];
  }
  onTurn(payload) {
    if (payload?.phase !== "end" || payload.outcome !== "dropped")
      return;
    this.partial.clear();
    this.finalText = "";
    this.lastText = "";
    this.lastCallId = "";
    this.sawDelta = false;
    this.dropped = true;
  }
  onRun(payload) {
    if (payload?.phase === "end")
      this.sawRunEnd = true;
  }
  onError(payload) {
    const code = typeof payload?.code === "string" ? payload.code : "";
    const message = typeof payload?.message === "string" && payload.message ? payload.message : "Capy 原生流返回错误";
    this.errored = true;
    return [{ type: "error", error: mapStreamError(code, message) }];
  }
}
function mapStreamError(code, message) {
  if (code === "region_unsupported") {
    return new CapyError("region_unsupported", message, { detail: code });
  }
  if (code === "unauthorized") {
    return new CapyError("session_expired", message, { detail: code });
  }
  if (code === "forbidden") {
    return new CapyError("upstream_error", message, { status: 403, detail: code });
  }
  if (code === "rate_limited") {
    return new CapyError("rate_limited", message, { detail: code });
  }
  if (isAdsGateMatch(code, message)) {
    return new CapyError("upstream_error", message, { status: 403, detail: code || "ads_required" });
  }
  return new CapyError("upstream_error", message, { detail: code });
}
function parseJson(value) {
  if (!value)
    return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
