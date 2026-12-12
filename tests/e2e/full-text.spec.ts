import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { type BoardState, type SearchHit } from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('returns the same bounded full-text matches in Chrome and through paginated MCP on 100 notes', async ({
  page,
}) => {
  test.setTimeout(60000);
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    const folder = join(fixture.root, 'notes');
    await Promise.all([mkdir(folder), mkdir(join(fixture.root, 'assets'))]);
    const notes = Array.from({ length: 100 }, (_, i) => ({
      id: randomUUID(),
      contentId: randomUUID(),
      kind: 'markdown' as const,
      name: '资料' + i + '.md',
      x: i * 400,
      y: 0,
      width: 320,
      height: 220,
      zoneId: null,
    }));
    const query = '中文aBc🚲';
    await Promise.all(
      notes.map((n, i) =>
        writeFile(
          join(folder, n.contentId + '.md'),
          '开头不应返回' +
            '甲'.repeat(80) +
            (i % 3 === 0 ? '中文AbC🚲' : 'other') +
            '尾'.repeat(80),
        ),
      ),
    );
    const ids = notes.filter((_, i) => i % 3 === 0).map((n) => n.id);
    const board: BoardState = {
      schemaVersion: 12,
      boardId: randomUUID(),
      revision: 0,
      nodes: notes,
      zones: [
        {
          id: randomUUID(),
          title: '检索演示',
          settings: { description: '资料库' },
          x: 0,
          y: -800,
          width: 800,
          height: 500,
        },
      ],
      labeling: {
        tags: [{ id: randomUUID(), name: '精选', color: '#223344', nodeIds: ids.slice(0, 5) }],
        filters: [],
      },
    };
    await writeFile(join(fixture.root, 'board.json'), JSON.stringify(board));
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '搜索画布' }).click();
    const results = page.locator('[data-hit-id]');
    const input = page.getByLabel('搜索关键词');
    await input.fill('资料');
    await expect(results).toHaveCount(100);
    await expect(results.first()).toContainText('资料库');
    await page.getByRole('button', { name: '下一页', exact: true }).click();
    await expect(results).toHaveCount(1);
    await expect(results.first()).toHaveAttribute('data-hit-id', notes[99]!.id);
    await input.fill(query);
    await expect(results).toHaveCount(ids.length);
    const hitIds = () =>
      results.evaluateAll((rows) => rows.map((r) => r.getAttribute('data-hit-id')));
    expect(await hitIds()).toEqual(ids);
    agent = await connectMcp(fixture.root);
    async function call(name: string, args: Record<string, unknown>, error = false) {
      const reply = await agent!.client.callTool({ name, arguments: args });
      expect(!!reply.isError).toBe(error);
      if (
        !Array.isArray(reply.content) ||
        reply.content.length !== 1 ||
        reply.content[0]?.type !== 'text'
      )
        throw new Error('Expected a single text block');
      if (name === 'search' && !error) expect(reply.structuredContent).toBeUndefined();
      return JSON.parse(reply.content[0].text);
    }
    const args = { fullText: true, query, limit: 7 };
    let cursor: string | null = null;
    const seen: string[] = [];
    let firstCursor = '';
    do {
      const data = await call('search', { ...args, ...(cursor ? { cursor } : {}) });
      expect(data).toMatchObject({ total: ids.length, incomplete: false });
      expect(data.items.length).toBeLessThanOrEqual(7);
      for (const hit of data.items as SearchHit[]) {
        expect(hit.snippet.match).toBe('中文AbC🚲');
        expect(hit.snippet.before.length).toBeLessThanOrEqual(33);
        expect(hit.snippet.after.length).toBeLessThanOrEqual(33);
        seen.push(hit.id);
      }
      cursor = data.nextCursor;
      if (!firstCursor) firstCursor = cursor!;
      expect(seen.length).toBeLessThanOrEqual(ids.length);
    } while (cursor);
    expect(seen).toEqual(await hitIds());
    expect(
      await call('search', { ...args, cursor: firstCursor, zoneId: null }, true),
    ).toMatchObject({ code: 'VALIDATION_ERROR' });
    await page.getByLabel('搜索类型').selectOption('markdown');
    await page.getByLabel('搜索分区').selectOption('loose');
    await page.getByLabel('搜索标签').selectOption('精选');
    await expect(results).toHaveCount(5);
    const filtered = await call('search', { ...args, kind: 'markdown', zoneId: null, tag: '精选' });
    expect(filtered.items.map((h: SearchHit) => h.id)).toEqual(await hitIds());
    await call('update_node', { nodeId: ids[0], expectedRevision: 0, name: '新标题.md' });
    expect(await call('search', { ...args, cursor: firstCursor }, true)).toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    expect(await call('search', { ...args, query: '新标题', since: '2000-01-01' })).toMatchObject({
      total: 1,
      items: [{ id: ids[0] }],
    });
    await call('delete_node', { nodeId: ids[0], expectedRevision: 1 });
    expect(await call('search', { ...args, countOnly: true })).toMatchObject({
      total: ids.length - 1,
    });
    await expect(results).toHaveCount(4);
  } finally {
    await agent?.close();
    await app?.stop();
    await fixture.dispose();
  }
});
