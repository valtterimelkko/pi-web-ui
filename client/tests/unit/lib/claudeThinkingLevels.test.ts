import { describe, it, expect } from 'vitest';
import {
  ALL_THINKING_LEVELS,
  LEGACY_THINKING_LEVELS,
  claudeAvailableThinkingLevels,
} from '../../../src/lib/claudeThinkingLevels';

describe('claudeAvailableThinkingLevels', () => {
  it('grants max to Fable by claudeModel on a profile entry', () => {
    const profiles = [{ id: 'profile:claude-fable-sdk', claudeModel: 'fable', provider: 'anthropic' }];
    expect(claudeAvailableThinkingLevels('profile:claude-fable-sdk', profiles)).toEqual(ALL_THINKING_LEVELS);
  });

  it('grants max to a resolved Fable model id on the session', () => {
    expect(claudeAvailableThinkingLevels('claude-fable-5-2', [])).toEqual(ALL_THINKING_LEVELS);
  });

  it('keeps Haiku on the legacy ceiling', () => {
    const profiles = [{ id: 'profile:claude-haiku-sdk', claudeModel: 'haiku', provider: 'anthropic' }];
    expect(claudeAvailableThinkingLevels('profile:claude-haiku-sdk', profiles)).toEqual(LEGACY_THINKING_LEVELS);
  });

  it('derives the levels from the Claude model alone: a provider label never widens them', () => {
    // GLM/Z.ai Claude profiles are retired (contract 1.72.0); an entry's
    // `provider` string no longer buys the max level on its own.
    const oddProvider = [{ id: 'profile:odd', claudeModel: 'haiku', provider: 'zai' }];
    expect(claudeAvailableThinkingLevels('profile:odd', oddProvider)).toEqual(LEGACY_THINKING_LEVELS);
    const unlabelled = [{ id: 'profile:unlabelled', provider: 'zai' }];
    expect(claudeAvailableThinkingLevels('profile:unlabelled', unlabelled)).toEqual(LEGACY_THINKING_LEVELS);
  });
});
