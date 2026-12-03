import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { callMcp, connectMcp } from '../../server/test/mcp-client.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

test('an independent MCP client imports editable notes and images, reads their content and groups them', async ({
  page,
}) => {
  const board = await temporaryBoard(false);
  const inbox = await temporaryBoard(false);
  const noteName = '便笺01.md';
  const imageName = '参考02.png';
  const markdown = '# 展陈设计\n\n这是一份展板说明。';
  const zoneId = '123e4567-e89b-42d3-a456-426614174089';
  const changed = '# 已编辑的展板说明';
  try {
    await writeFile(join(inbox.root, noteName), markdown);
    await writeFile(join(inbox.root, imageName), fixturePng);
    const app = await startBoard(board.root, { init: true, importRoot: inbox.root });
    try {
      const agent = await connectMcp(board.root);
      try {
        const imported = await agent.importItems({
          expectedRevision: 0,
          items: [
            { kind: 'file', path: noteName },
            { kind: 'file', path: imageName },
          ],
        });
        expect(imported.data).toMatchObject({ revision: 1 });
        const [note, image] = (await agent.snapshot()).board.nodes;
        if (note?.kind !== 'markdown' || image?.kind !== 'image')
          throw new Error('Expected editable note and image');

        const content = await callMcp(agent.client, 'read_markdown', { nodeId: note.id });
        expect(content.data).toMatchObject({ name: noteName, markdown });
        const preview = await agent.client.callTool({
          name: 'read_image',
          arguments: { nodeId: image.id },
        });
        expect(preview.structuredContent).toMatchObject({ name: imageName, width: 16, height: 12 });
        expect(preview.content).toContainEqual(
          expect.objectContaining({ type: 'image', mimeType: 'image/jpeg' }),
        );
        const noteContent = content.data as { markdown: string };
        const heading = noteContent.markdown.split('\n')[0]?.slice(2);
        if (!heading) throw new Error('Could not determine the note subject');
        await page.goto(app.origin);
        await connect(page, app.token);
        expect(
          await agent.arrange({
            expectedRevision: 1,
            zoneOps: [
              {
                op: 'upsert',
                zone: { id: zoneId, title: heading, x: 40, y: 70, width: 780, height: 360 },
              },
            ],
            moves: [
              { nodeId: note.id, x: 80, y: 145, zoneId },
              { nodeId: image.id, x: 440, y: 145, zoneId },
            ],
          }),
        ).toEqual({ revision: 2, changed: true });
        await expect(page.getByRole('group', { name: heading })).toBeVisible();
        const card = page.getByRole('article', { name: noteName });
        await expect(card).toHaveAttribute('data-zone-id', zoneId);
        const pictured = page.locator(`[data-node-id="${image.id}"]`);
        await expect(pictured).toHaveAttribute('data-zone-id', zoneId);
        await expect(pictured.getByText(imageName)).toBeVisible();
        await expect(pictured.getByRole('img')).toBeVisible();
        await card.getByRole('button', { name: '编辑' }).click();
        await page.getByLabel('Markdown 原文').fill(changed);
        await page.getByRole('button', { name: '保存便签' }).click();
        await expect(card.getByRole('heading', { name: '已编辑的展板说明' })).toBeVisible();
        expect(await readFile(join(inbox.root, noteName), 'utf8')).toBe(markdown);
      } finally {
        await agent.close();
      }
    } finally {
      await app.stop('SIGKILL');
    }

    await clearTestLock(board.root);
    const reopened = await startBoard(board.root);
    try {
      const agent = await connectMcp(board.root);
      try {
        const [note, image] = (await agent.snapshot()).board.nodes;
        expect([note?.zoneId, image?.zoneId]).toEqual([zoneId, zoneId]);
        expect(
          (await callMcp(agent.client, 'read_markdown', { nodeId: note?.id })).data,
        ).toMatchObject({
          name: noteName,
          markdown: changed,
        });
        await page.goto(reopened.origin);
        await connect(page, reopened.token);
        await expect(page.getByRole('heading', { name: '已编辑的展板说明' })).toBeVisible();
        await expect(page.getByRole('img', { name: '画布图片' })).toBeVisible();
      } finally {
        await agent.close();
      }
    } finally {
      await reopened.stop();
    }
  } finally {
    await board.dispose();
    await inbox.dispose();
  }
});
