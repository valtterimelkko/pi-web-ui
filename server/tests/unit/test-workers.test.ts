import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain Node script without types
import { testWorkers } from '../../../scripts/test-workspaces.mjs';

describe('testWorkers', () => {
  it('keeps the small default unless a plain worker count is given', () => {
    expect(testWorkers(undefined)).toBe(2);
    for (const bad of ['', '0', '-1', '6; rm', 'many', '100', '2.5']) expect(testWorkers(bad)).toBe(2);
    expect(testWorkers('6')).toBe(6);
  });
});
