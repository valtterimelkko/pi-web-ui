/**
 * Claude model names on the `claude` runtime.
 *
 * A bare alias (`opus`) always runs the newest version Claude Code serves for that family. An exact id
 * (`claude-opus-5-5`) runs that version and nothing else, for work that must not move when the alias does
 * (benchmark judges, comparisons). Anything else is not a Claude model and must be refused, never run as the default
 * profile's model.
 */
import { ErrorCode } from '../internal-api/error-codes.js';

export const CLAUDE_FAMILIES = ['sonnet', 'opus', 'haiku', 'fable'] as const;
export type ClaudeFamily = (typeof CLAUDE_FAMILIES)[number];

export interface ClaudeModelRequest {
  family: ClaudeFamily;
  /** What `claude --model` / SDK `options.model` receives. */
  model: string;
  /** True for an exact version, which must win over the profile's own alias. */
  pinned: boolean;
}

const EXACT_ID = /^claude-(sonnet|opus|haiku|fable)-\d+(?:-\d+)*$/;

export function parseClaudeModelRequest(model: string): ClaudeModelRequest | undefined {
  if ((CLAUDE_FAMILIES as readonly string[]).includes(model)) {
    return { family: model as ClaudeFamily, model, pinned: false };
  }
  const exact = EXACT_ID.exec(model);
  return exact ? { family: exact[1] as ClaudeFamily, model, pinned: true } : undefined;
}

export class ClaudeModelNotRecognisedError extends Error {
  readonly code = ErrorCode.INVALID_REQUEST;

  constructor(model: string) {
    super(`Unknown Claude model '${model}': use an alias (${CLAUDE_FAMILIES.join(', ')}), an exact id such as claude-opus-5-5, or a profile:<id>.`);
    this.name = 'ClaudeModelNotRecognisedError';
  }
}

/**
 * The version each alias serves (checked against Claude Code 2.1.356 on 24 Dec 2026), then the previous versions kept
 * selectable by exact id. When a new version ships, change the label here and move the old one down.
 */
const CATALOGUE: ReadonlyArray<{ id: string; displayName: string; family: ClaudeFamily }> = [
  { id: 'sonnet', displayName: 'Claude Sonnet 5.6', family: 'sonnet' },
  { id: 'opus', displayName: 'Claude Opus 5.6', family: 'opus' },
  { id: 'haiku', displayName: 'Claude Haiku 5.5', family: 'haiku' },
  { id: 'fable', displayName: 'Claude Fable 5.2', family: 'fable' },
  { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', family: 'sonnet' },
  { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', family: 'opus' },
];

export function claudeCatalogueModels(): ReadonlyArray<{ id: string; displayName: string; family: ClaudeFamily }> {
  return CATALOGUE;
}
