import { describe, it, expect } from 'vitest';
import { parseClaudeModelRequest, claudeCatalogueModels } from '../../../src/claude/claude-models.js';

describe('parseClaudeModelRequest', () => {
  it('reads a bare alias as its family, unpinned', () => {
    expect(parseClaudeModelRequest('opus')).toEqual({ family: 'opus', model: 'opus', pinned: false });
  });

  it.each([
    ['claude-opus-5-5', 'opus'],
    ['claude-sonnet-5-6', 'sonnet'],
    ['claude-fable-5-2', 'fable'],
    ['claude-haiku-4-5-20251001', 'haiku'],
  ])('keeps the exact version of %s', (model, family) => {
    expect(parseClaudeModelRequest(model)).toEqual({ family, model, pinned: true });
  });

  it.each(['', 'gpt-6', 'claude-opus', 'opus-5-5', 'claude-opus-5-5-high', 'claude-opus-5-5; rm', '--model'])(
    'does not recognise %j', (model) => {
      expect(parseClaudeModelRequest(model)).toBeUndefined();
    });
});

describe('claudeCatalogueModels', () => {
  it('names the version each alias serves and offers the previous versions as exact ids', () => {
    const names = Object.fromEntries(claudeCatalogueModels().map((m) => [m.id, m.displayName]));
    expect(names).toEqual({
      sonnet: 'Claude Sonnet 5.6',
      opus: 'Claude Opus 5.6',
      haiku: 'Claude Haiku 5.5',
      fable: 'Claude Fable 5.2',
      'claude-sonnet-5-5': 'Claude Sonnet 5.5',
      'claude-opus-5-5': 'Claude Opus 5.5',
    });
  });

  it('only lists ids a create request accepts', () => {
    for (const m of claudeCatalogueModels()) expect(parseClaudeModelRequest(m.id)?.family).toBe(m.family);
  });
});
