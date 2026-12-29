function accumulateChars(text, counts) {
  if (!text)
    return;
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xDC00 && low <= 0xDFFF) {
        code = ((code - 0xD800) << 10) + (low - 0xDC00) + 0x10000;
        i += 1;
      }
    }
    if (isCjkCode(code))
      counts.cjk += 1;
    else
      counts.other += 1;
  }
}
export function estimateTokens(text) {
  if (!text)
    return 0;
  const counts = { cjk: 0, other: 0 };
  accumulateChars(text, counts);
  return counts.cjk + Math.ceil(counts.other / 4);
}
function isCjkCode(code) {
  return (code >= 11904 && code <= 40959)
    || (code >= 63744 && code <= 64255)
    || (code >= 131072 && code <= 195103)
    || (code >= 12352 && code <= 12543)
    || (code >= 44032 && code <= 55215);
}
export const IMAGE_TOKENS = 85;
const PDF_BYTES_PER_CHUNK = 1e5;
const PDF_TOKENS_PER_CHUNK = 100;
export function estimateTokensOfMessages(messages) {
  let tokens = 0;
  for (const message of messages) {
    const counts = { cjk: 0, other: 0 };
    if (typeof message.content === "string") {
      accumulateChars(message.content, counts);
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text")
          accumulateChars(part.text, counts);
        else if (isImagePart(part))
          tokens += IMAGE_TOKENS;
        else if (isFilePart(part))
          tokens += pdfTokens(part);
      }
    }
    for (const call of message.toolCalls ?? []) {
      accumulateChars(call.name, counts);
      accumulateChars(call.arguments, counts);
    }
    tokens += counts.cjk + Math.ceil(counts.other / 4);
  }
  return tokens;
}
function isImagePart(part) {
  return part.type === "image_url" || part.type === "input_image" || part.type === "image";
}
function isFilePart(part) {
  return part.type === "file" || part.type === "input_file";
}
function pdfTokens(part) {
  const mediaType = String(part.mediaType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/pdf")
    return 0;
  const data = typeof part.data === "string" ? part.data : "";
  if (!data)
    return 0;
  const payload = data.startsWith("data:") ? data.split(",", 2)[1] ?? "" : data;
  const compact = payload.replace(/\s/gu, "");
  if (!compact)
    return 0;
  const bytes = Math.floor(compact.length * 3 / 4);
  if (bytes <= 0)
    return 0;
  return Math.ceil(bytes / PDF_BYTES_PER_CHUNK) * PDF_TOKENS_PER_CHUNK;
}
