import { describe, expect, it } from 'vitest';
import { description, fixture, noteText } from './tokens/fixture.js';
import { readResult, readsWholeBoard } from './tokens/measure.js';
import { blocksRelease, compareTokens } from './tokens/regression.js';

describe('MCP token regression policy', () => {
  it.each([
    [1000, 1100, 'pass'],
    [1000, 1101, 'warning'],
    [1000, 1250, 'warning'],
    [1000, 1251, 'review'],
    [10, 30, 'pass'],
    [10, 31, 'review'],
    [0, 20, 'pass'],
    [0, 21, 'review'],
    [undefined, 500, 'pass'],
  ] as const)('compares %s with %s', (previous, current, verdict) => {
    expect(compareTokens(previous, current).verdict).toBe(verdict);
    expect(blocksRelease([compareTokens(previous, current)], [])).toBe(verdict === 'review');
  });

  it('blocks a budget overrun despite the growth tolerance or absent comparison', () => {
    expect(compareTokens(100, 101, 100).verdict).toBe('review');
    expect(compareTokens(undefined, 100, 100).verdict).toBe('pass');
    expect(compareTokens(undefined, 101, 100).verdict).toBe('review');
    expect(compareTokens(0, 21).percent).toBeUndefined();
  });

  it('blocks accidental full-board reads even when paged', () => {
    const board = fixture('S');
    const ids = new Set(board.nodes.map(({ id }) => id));
    expect(readsWholeBoard(0, ids, board)).toBe(true);
    ids.delete(board.nodes[0]!.id);
    expect(readsWholeBoard(0, ids, board)).toBe(false);
    expect(readsWholeBoard(1, ids, board)).toBe(true);
    expect(blocksRelease([], ['full-board-read'])).toBe(true);
  });

  it('blocks duplicate representations, leaked metadata and oversized pages', () => {
    const duplicate = {
      content: [{ type: 'text' as const, text: '{"items":[]}' }],
      structuredContent: { items: [] },
    };
    const badPage = {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            items: [{ description, favicon: 'icon', markdown: noteText }, {}],
          }),
        },
      ],
    };
    const results = [
      readResult('search', { compact: true }, duplicate, true),
      readResult('search', { compact: true, limit: 1 }, badPage, true),
    ];
    const issues = results.flatMap(({ issues }) => issues);
    expect(issues.sort()).toEqual(['duplicate-data', 'unbounded-page', 'unrelated-metadata']);
    expect(blocksRelease([], issues)).toBe(true);
    expect(blocksRelease([], ['incorrect-result'])).toBe(true);
  });

  it('blocks denial responses that reflect private parameters or board content', () => {
    const denial = (text: string) => ({
      content: [{ type: 'text' as const, text }],
      isError: true,
    });
    const args = { directory: 'PRIVATE_INBOX_PATH' };
    expect(
      readResult('list_import_files', args, denial('File import disabled'), false, true).issues,
    ).toEqual([]);
    const { issues } = readResult(
      'list_import_files',
      args,
      denial('Access to PRIVATE_INBOX_PATH denied'),
      false,
      true,
    );
    expect(issues).toEqual(['denial-leak']);
    expect(blocksRelease([], issues)).toBe(true);
  });
});
