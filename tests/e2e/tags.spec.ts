import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState, type LinkNode, TAGS_PATH } from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('classifies selected cards, merges a saved filter and reviews a transient Agent suggestion', async ({
  page,
  request,
}, info) => {
  test.setTimeout(60000);
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const manifest = join(fixture.root, 'board.json');
  const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '标签与筛选' });
  const filter = page.getByLabel('按标签筛选');
  const results = page.locator('.result-title strong');
  async function saved(name: string, n: number) {
    const response = page.waitForResponse(
      (r) => r.url().endsWith(TAGS_PATH) && r.request().method() === 'POST',
    );
    await button(name).click();
    expect(await (await response).json()).toMatchObject({ revision: n, changed: true });
    await expect(dialog).toBeHidden();
    return read();
  }
  try {
    await Promise.all(['notes', 'assets'].map((dir) => mkdir(join(fixture.root, dir))));
    const zone = { id: randomUUID(), x: 10, y: 25, width: 520, height: 320, title: '调研' };
    const nodes: LinkNode[] = Array.from({ length: 3 }, (_, i) => ({
      id: randomUUID(),
      kind: 'link',
      title: '资料 ' + i,
      url: 'https://example.test/' + i,
      favicon: null,
      x: 50 + i * 245,
      y: 125,
      width: 215,
      height: 128,
      zoneId: i === 2 ? null : zone.id,
    }));
    await writeFile(
      manifest,
      JSON.stringify(
        BoardState.parse({
          schemaVersion: 11,
          boardId: randomUUID(),
          revision: 0,
          nodes,
          zones: [zone],
        }),
      ),
    );
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    for (const node of nodes.slice(0, 2))
      await page
        .locator('[data-node-id="' + node.id + '"]')
        .click({ modifiers: ['Control'], position: { x: 5, y: 8 } });
    await button('标签').click();
    await dialog.getByLabel('标签名称').fill('素材，参考, 计划');
    await dialog.getByLabel('新标签颜色').fill('#f26745');
    const tagged = await saved('添加标签', 1);
    expect(tagged.schemaVersion).toBe(12);
    expect(tagged.nodes).toEqual(nodes);
    expect(tagged.labeling!.tags.every((t) => t.color === '#f26745')).toBe(true);
    await expect(page.locator('.card-tag-dots')).toHaveCount(2);
    await button('标签').click();
    await expect(dialog.locator('datalist option')).toHaveCount(3);
    await dialog.getByLabel('移除 计划').check();
    await page.screenshot({ path: info.outputPath('tags.png') });
    const removed = await saved('移除所选标签（1/8）', 2);
    expect(removed.labeling!.tags[2]!.nodeIds).toHaveLength(0);
    await expect(page.locator('.card-tag-dots').first()).toHaveAttribute(
      'aria-label',
      '标签 素材、参考',
    );
    await page.keyboard.press('Control+z');
    await expect(page.locator('.card-tag-dots').first()).toHaveAttribute(
      'aria-label',
      '标签 素材、参考、计划',
    );
    await button('展开侧栏').click();
    for (const t of tagged.labeling!.tags) {
      await filter.selectOption(t.id);
      await expect(results).toHaveText(['资料 0', '资料 1']);
      await page.locator('.result-title').first().press('Enter');
      await expect(page.locator('[data-node-id="' + nodes[0]!.id + '"]')).toBeInViewport();
    }
    await filter.selectOption({ label: '素材' });
    await page.getByLabel('筛选卡片').fill('资料 0');
    await button('标签与保存筛选').click();
    await dialog.getByLabel('筛选名称').fill('参考零号');
    await saved('保存当前筛选', 4);
    await expect(page.getByLabel('常用筛选')).toBeVisible();
    await button('标签与保存筛选').click();
    await button('颜色与合并').click();
    await dialog.getByLabel('原标签').selectOption({ label: '素材' });
    await dialog.getByLabel('合并到').selectOption({ label: '参考' });
    const merged = await saved('合并标签', 5);
    expect(merged.nodes).toEqual(nodes);
    expect(merged.labeling!.tags).toHaveLength(2);
    expect(merged.labeling!.filters[0]!.tagId).toBe(tagged.labeling!.tags[1]!.id);
    await app.stop();
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await button('展开侧栏').click();
    await page.getByLabel('常用筛选').selectOption({ label: '参考零号' });
    await expect(results).toHaveText(['资料 0']);
    await expect(filter.locator('option:checked')).toHaveText('参考');
    const before = await readFile(manifest, 'utf8');
    const agent = await connectMcp(fixture.root);
    try {
      const reply = await agent.client.callTool({
        name: 'update_node',
        arguments: { nodeId: nodes[0]!.id, expectedRevision: 5, suggestTags: ['待复核'] },
      });
      expect(reply.structuredContent).toBeUndefined();
      expect(reply.content).toEqual([
        { type: 'text', text: JSON.stringify({ revision: 5, proposed: 1, changed: false }) },
      ]);
      expect((await agent.snapshot()).board).not.toHaveProperty('labeling');
    } finally {
      await agent.close();
    }
    expect((await request.get(app.origin + TAGS_PATH)).status()).toBe(401);
    await button('标签与保存筛选').click();
    await button('Agent 推荐').click();
    await expect(dialog).toContainText('待复核');
    expect(await readFile(manifest, 'utf8')).toBe(before);
    const accepted = await saved('接受推荐', 6);
    expect(accepted.labeling!.tags.at(-1)).toMatchObject({
      name: '待复核',
      nodeIds: [nodes[0]!.id],
    });
    expect(accepted.nodes).toEqual(nodes);

    const presets = page.getByLabel('常用筛选');
    const query = page.getByLabel('筛选卡片');
    await button('清除筛选').click();
    for (const [name, index] of [
      ['01', 0],
      ['02', 1],
    ] as const) {
      await query.fill('资料 ' + index);
      await button('标签与保存筛选').click();
      await dialog.getByLabel('筛选名称').fill(name);
      await saved('保存当前筛选', 7 + index);
    }
    for (const name of ['01', '02', '01']) {
      await presets.selectOption({ label: name });
      await expect(presets.locator('option:checked')).toHaveText(name);
      await expect(results).toHaveText([name === '01' ? '资料 0' : '资料 1']);
    }
    await query.fill('资料 2');
    await expect(presets).toHaveValue('');
    await expect(results).toHaveText(['资料 2']);
    await presets.selectOption({ label: '01' });
    await button('清除筛选').click();
    await expect(results).toHaveCount(3);
    await expect(presets).toHaveValue('');
    await presets.selectOption({ label: '01' });
    await presets.selectOption('');
    await expect(results).toHaveCount(3);
    await presets.selectOption({ label: '02' });
    const boards = page.getByLabel('切换画布', { exact: true });
    const original = await boards.inputValue();
    await button('新建画布').click();
    await page.getByRole('textbox', { name: '画布名称' }).fill('其他主题');
    await button('创建画布').click();
    await expect(
      page.getByRole('combobox', { name: '画布', exact: true }).locator('option:checked'),
    ).toHaveText('其他主题');
    await button('展开侧栏').click();
    await expect(query).toHaveValue('');
    await expect(presets).toHaveCount(0);
    await boards.selectOption(original);
    await button('展开侧栏').click();
    await expect(presets).toHaveValue('');
    await expect(results).toHaveCount(3);
    await presets.selectOption({ label: '01' });
    await expect(results).toHaveText(['资料 0']);
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});
