export interface SecretScanResult {
  sanitized: string;
  count: number;
  types: string[];
}

interface SecretRule {
  type: string;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const SECRET_RULES: SecretRule[] = [
  // 1. Explicit <private>...</private> exclusion spans (strip completely)
  {
    type: "private_span",
    pattern: /<private>[\s\S]*?<\/private>/gi,
    replace: () => "[PRIVATE_OMITTED]",
  },
  // 2. PEM private key blocks
  {
    type: "pem_private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED:pem_private_key]",
  },
  // 3. Anthropic API keys (sk-ant-...)
  {
    type: "anthropic_key",
    pattern: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{12,}\b/g,
    replace: () => "[REDACTED:anthropic_key]",
  },
  // 4. OpenAI / generic sk-* keys (sk-proj-*, sk-live-*, sk-...)
  {
    type: "api_key_sk",
    pattern: /\bsk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED:api_key]",
  },
  // 5. Google / Gemini API keys (AIza...)
  {
    type: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: () => "[REDACTED:google_api_key]",
  },
  // 6. GitHub personal access tokens
  {
    type: "github_token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,})\b/g,
    replace: () => "[REDACTED:github_token]",
  },
  // 7. AWS access key IDs
  {
    type: "aws_access_key",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:aws_access_key]",
  },
  // 8. JSON Web Tokens (header.payload.signature)
  {
    type: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED:jwt]",
  },
  // 9. HTTP Bearer tokens (preserve "Bearer " prefix, redact credential)
  {
    type: "bearer_token",
    pattern: /\b(Bearer\s+)(?!\[REDACTED:)([A-Za-z0-9._~+/-]{16,}=*)/g,
    replace: (_match, prefix) => `${prefix}[REDACTED:bearer_token]`,
  },
  // 10. .env / shell KEY=value secret assignments
  {
    type: "env_secret",
    pattern:
      /(^|[\s;'"])((?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|AUTH_TOKEN|ACCESS_TOKEN|ACCESS_KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CLIENT_SECRET|DATABASE_URL|DB_PASSWORD)[A-Z0-9_]*\s*=\s*)(["']?)(?!\[REDACTED:|\[PRIVATE_OMITTED\])([^\s"'`;,]{6,})(\3)/gm,
    replace: (_match, lead, keyAssign, quote) =>
      `${lead}${keyAssign}${quote}[REDACTED:env_secret]${quote}`,
  },
];

/**
 * Always-on deterministic secret & privacy scrubber.
 * Strips <private>...</private> spans and redacts API keys, tokens, JWTs, PEM blocks, and .env secrets.
 */
export function scrubSecrets(input: string): SecretScanResult {
  if (!input) {
    return { sanitized: "", count: 0, types: [] };
  }

  let sanitized = input;
  let count = 0;
  const foundTypes = new Set<string>();

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    sanitized = sanitized.replace(rule.pattern, (...args: unknown[]) => {
      const match = String(args[0] ?? "");
      // Avoid double-counting already redacted placeholders
      if (match.includes("[REDACTED:") || match.includes("[PRIVATE_OMITTED]")) {
        return match;
      }
      count += 1;
      foundTypes.add(rule.type);
      const groups = args.slice(1, -2).map((g) => (typeof g === "string" ? g : ""));
      return rule.replace(match, ...groups);
    });
  }

  return {
    sanitized,
    count,
    types: Array.from(foundTypes).sort(),
  };
}

/**
 * Returns true if the text contains any unredacted secret or <private> span.
 */
export function containsSecret(input: string): boolean {
  if (!input) return false;
  return scrubSecrets(input).count > 0;
}

/**
 * Scrubs an array of strings and aggregates counts & types.
 */
export function scrubStringArray(items: string[]): {
  sanitized: string[];
  count: number;
  types: string[];
} {
  let count = 0;
  const types = new Set<string>();
  const sanitized = items.map((item) => {
    const res = scrubSecrets(item);
    count += res.count;
    for (const t of res.types) types.add(t);
    return res.sanitized;
  });
  return { sanitized, count, types: Array.from(types).sort() };
}
