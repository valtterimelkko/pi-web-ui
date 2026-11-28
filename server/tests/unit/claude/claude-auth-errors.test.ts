import { describe, it, expect } from 'vitest';
import {
  CLAUDE_AUTH_EXPIRED_CODE,
  isClaudeAuthError,
  buildReauthMessage,
  DEFAULT_REAUTH_MESSAGE,
} from '../../../src/claude/claude-auth-errors.js';

describe('isClaudeAuthError', () => {
  it('matches the native PTY / CLI auth phrasings (case-insensitive)', () => {
    for (const msg of [
      'Please run /login to authenticate',
      'Run `claude auth login` on the server',
      'Invalid authentication credentials',
      'API Error: 401',
      'invalid_api_key',
      'authentication_error: x',
      'OAuth token has expired',
      '401 Unauthorized',
    ]) {
      expect(isClaudeAuthError(msg), msg).toBe(true);
    }
  });

  it('does not match transient capacity / generic failures', () => {
    for (const msg of [
      'Overloaded',
      'API Error: 529 {"type":"overloaded_error"}',
      'Claude returned an empty response (no output, 0 tokens)',
      'socket hang up',
      'Claude process exited with code=1',
    ]) {
      expect(isClaudeAuthError(msg), msg).toBe(false);
    }
  });

  it('handles null / undefined / empty input', () => {
    expect(isClaudeAuthError(undefined)).toBe(false);
    expect(isClaudeAuthError(null)).toBe(false);
    expect(isClaudeAuthError('')).toBe(false);
  });
});

describe('buildReauthMessage', () => {
  it('always produces the native-subscription remediation (every profile runs on the Claude login)', () => {
    const msg = buildReauthMessage();
    expect(msg).toMatch(/claude auth login/i);
    expect(msg).not.toMatch(/token/i);
    expect(msg).not.toMatch(/Z\.ai|GLM/i);
  });

  it('does not mention "Claude Direct" (legacy wording removed)', () => {
    expect(buildReauthMessage()).not.toMatch(/Claude Direct/i);
  });

  it('exports a stable error code and default fallback message', () => {
    expect(CLAUDE_AUTH_EXPIRED_CODE).toBe('CLAUDE_AUTH_EXPIRED');
    expect(DEFAULT_REAUTH_MESSAGE).toMatch(/re-?authenticate/i);
  });
});
