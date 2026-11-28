/**
 * Shared Claude auth-expiry detection and reauth messaging.
 *
 * The "re-authenticate" affordance was originally implemented only for the
 * channel-backed Claude path (it scraped the PTY for login prompts). The SDK
 * and direct-CLI backends are now the primary paths, so auth-expiry detection
 * and the user-facing remediation message are centralised here and shared by
 * all three backends. Every profile runs on the native Claude subscription,
 * so the remediation is always the same: run `claude auth login`.
 */

/** Error code surfaced to the client when Claude auth has expired / is invalid. */
export const CLAUDE_AUTH_EXPIRED_CODE = 'CLAUDE_AUTH_EXPIRED';

/**
 * Patterns indicating Claude rejected the request because authentication has
 * expired or is invalid — as opposed to a transient capacity failure (see
 * `claude-transient-errors.ts`).
 */
export const CLAUDE_AUTH_ERROR_PATTERN =
  /(?:please run \/login|claude auth login|invalid authentication credentials|invalid[_ ]api[_ ]key|authentication[_ ]error|oauth token (?:has )?expired|api error:\s*401|\b401\b\s*unauthorized|\bunauthorized\b)/i;

/** True when `text` looks like a Claude authentication failure. */
export function isClaudeAuthError(text: string | null | undefined): boolean {
  if (!text) return false;
  return CLAUDE_AUTH_ERROR_PATTERN.test(text);
}

/** The remediation for an expired Claude Code login (the only auth a profile uses). */
export const CLAUDE_REAUTH_MESSAGE =
  'Claude Code authentication has expired. Run `claude auth login` (or `/login`) on the server, then retry.';

/** Generic fallback for when a reauth error reaches the client with no message. */
export const DEFAULT_REAUTH_MESSAGE =
  'Claude authentication has expired or is invalid. Re-authenticate on the server, then retry.';

/**
 * Build the remediation message for an auth-expiry error: native Claude
 * subscription → `claude auth login`.
 */
export function buildReauthMessage(): string {
  return CLAUDE_REAUTH_MESSAGE;
}
