import { getEncoding, type Tiktoken } from "js-tiktoken";

let cachedEncoding: Tiktoken | null = null;

/**
 * Returns the cached cl100k_base BPE tokenizer singleton.
 */
export function getTokenizer(): Tiktoken {
  if (!cachedEncoding) {
    cachedEncoding = getEncoding("cl100k_base");
  }
  return cachedEncoding;
}

/**
 * Counts exact BPE tokens using cl100k_base.
 */
export function countTokens(text: string): number {
  if (!text) return 0;
  return getTokenizer().encode(text).length;
}

/**
 * Truncates text to fit within maxTokens BPE tokens, appending an ellipsis marker if trimmed.
 */
export function truncateToTokens(text: string, maxTokens: number, suffix = "…"): string {
  if (!text || maxTokens <= 0) return "";
  const enc = getTokenizer();
  const tokens = enc.encode(text);
  if (tokens.length <= maxTokens) {
    return text;
  }
  const suffixTokens = suffix ? enc.encode(suffix).length : 0;
  const keepCount = Math.max(1, maxTokens - suffixTokens);
  const sliced = enc.decode(tokens.slice(0, keepCount));
  return `${sliced}${suffix}`;
}

/**
 * Counts BPE tokens of a JSON-serialized value.
 */
export function countJsonTokens(value: unknown): number {
  return countTokens(JSON.stringify(value));
}
