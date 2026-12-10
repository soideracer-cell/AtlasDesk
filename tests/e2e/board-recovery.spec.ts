import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BOARD_SEARCH_PATH,
  BoardSearchResult,
  BoardState,
  CREATE_LINK_PATH,
  CREATE_MANAGED_FILE_PATH,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
  NOTE_VERSIONS_SUFFIX,
  TRASH_PATH,
  TrashResponse,
} from '../../shared/src/index.js';
import { callMcp, connectMcp } from '../../server/test/mcp-client.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('restores browser and Agent deletions after restart, with safe zone and filename choices', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(folder.root, { init: true });
    let { origin, token } = app;
    let headers = { Authorization: `Bearer ${token}` };
    const disk = async () =>
      BoardState.parse(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8')));
    const post = async (path: string, data: object) => {
      const response = await request.post(origin + path, { headers, data });
      expect(response.ok(), await response.text()).toBe(true);
    };
    const zone = { id: randomUUID(), title: '临时归档区', x: 100, y: 90, width: 800, height: 420 };
    await post(ARRANGE_PATH, { expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] });
    const link = {
      id: randomUUID(),
      title: '回收网页示例',
      url: 'https://example.test/recycle-web',
      x: 160,
      y: 155,
      zoneId: zone.id,
    };
    await post(CREATE_LINK_PATH, { ...link, expectedRevision: 1 });
    const note = {
      id: randomUUID(),
      name: '回收便签示例.md',
      markdown: '# 保留的便签正文\n\n测试 🧪',
      x: 490,
      y: 550,
    };
    await post(CREATE_MARKDOWN_PATH, { ...note, expectedRevision: 2 });
    const photo = {
      id: randomUUID(),
      name: '回收图片示例.png',
      mimeType: 'image/png',
      bytes: fixturePng,
      x: 150,
      y: 660,
    };
    const attachment = {
      id: randomUUID(),
      name: '回收附件示例.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('original attachment\r\n'),
      x: -450,
      y: 220,
    };
    for (const [index, item] of [photo, attachment].entries()) {
      const { id, name, x, y, mimeType, bytes } = item;
      const upload = await request.post(origin + CREATE_MANAGED_FILE_PATH, {
        headers,
        multipart: {
          meta: JSON.stringify({ expectedRevision: 3 + index, id, name, x, y }),
          file: { name, mimeType, buffer: bytes },
        },
      });
      expect(upload.ok(), await upload.text()).toBe(true);
    }
    const original = await disk();
    const filePath = (id: string, name: string) => join(folder.root, 'files', id, name);
    const files = [note, photo, attachment];
    const hashes = await Promise.all(
      files.map(async ({ id, name }) => sha256(await readFile(filePath(id, name)))),
    );
    await page.goto(origin);
    await connect(page, token);
    const linkCard = page.locator(`[data-node-id="${link.id}"]`);
    page.once('dialog', (dialog) => void dialog.accept());
    await linkCard.getByRole('button', { name: '删除网页卡片' }).click();
    await expect(linkCard).toHaveCount(0);
    const deletedNote = await request.delete(`${origin}${NODES_PATH}/${note.id}`, {
      headers,
      data: { expectedRevision: 6 },
    });
    expect(deletedNote.ok()).toBe(true);
    const agent = await connectMcp(folder.root);
    try {
      for (const [index, { id }] of [photo, attachment].entries())
        expect(
          (await callMcp(agent.client, 'delete_node', { nodeId: id, expectedRevision: 7 + index }))
            .data,
        ).toMatchObject({ revision: 8 + index });
      const search = await agent.client.callTool({
        name: 'search',
        arguments: { query: '回收附件示例', countOnly: true },
      });
      expect(search).toMatchObject({
        content: [{ type: 'text', text: '{"revision":9,"total":0}' }],
      });
      const { tools } = await agent.client.listTools();
      expect(
        tools.map(({ name }) => name).filter((name) => /trash|purge|restore/.test(name)),
      ).toEqual([]);
    } finally {
      await agent.close();
    }
    await post(ARRANGE_PATH, {
      expectedRevision: 9,
      zoneOps: [{ op: 'delete', zoneId: zone.id }],
      moves: [],
    });
    await app.stop();
    app = await startBoard(folder.root);
    ({ origin, token } = app);
    headers = { Authorization: `Bearer ${token}` };
    expect((await disk()).nodes).toEqual([]);
    expect((await request.get(origin + TRASH_PATH)).status()).toBe(401);
    expect(
      (await request.get(`${origin}${NODES_PATH}/${note.id}/markdown`, { headers })).status(),
    ).toBe(404);
    for (const query of [link.title, '保留的便签正文', photo.name, attachment.name]) {
      const search = await request.get(`${origin}${BOARD_SEARCH_PATH}`, {
        headers,
        params: { q: query },
      });
      expect(BoardSearchResult.parse(await search.json()).hits).toEqual([]);
    }
    const deleted = TrashResponse.parse(
      await (await request.get(origin + TRASH_PATH, { headers })).json(),
    );
    expect(deleted.total).toBe(4);
    const filenameBlocker = filePath(attachment.id, attachment.name);
    await writeFile(filenameBlocker, '独立同名文件', { flag: 'wx' });
    await page.goto(origin);
    await connect(page, token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '回收站', exact: true }).click();
    const trash = page.getByRole('dialog', { name: '回收站' });
    const item = (title: string) => trash.getByRole('listitem').filter({ hasText: title });
    const restore = (title: string) =>
      item(title).getByRole('button', { name: '恢复', exact: true }).click();
    await expect(item(photo.name)).toContainText('Agent');
    await expect(item(link.title)).toContainText(zone.title);
    await restore(link.title);
    await expect(trash.getByRole('alert')).toContainText('原分区已删除');
    await trash.getByRole('button', { name: '按原坐标恢复' }).click();
    await expect(item(link.title)).toHaveCount(0);
    await restore(note.name);
    await expect(item(note.name)).toHaveCount(0);
    await restore(photo.name);
    await expect(item(photo.name)).toHaveCount(0);
    await restore(attachment.name);
    await expect(trash.getByRole('alert')).toContainText('文件名已被占用');
    const alternate = '回收附件恢复.txt';
    await trash.getByRole('textbox', { name: '恢复文件名' }).fill(alternate);
    await trash.getByRole('button', { name: '使用新文件名恢复' }).click();
    await expect(trash.getByText('本画布的回收站为空。')).toBeVisible();
    const final = await disk();
    for (const previous of original.nodes) {
      const current = final.nodes.find(({ id }) => id === previous.id);
      const expected =
        previous.id === link.id
          ? { ...previous, zoneId: null }
          : previous.id === attachment.id
            ? { ...previous, name: alternate }
            : previous;
      expect(current).toEqual(expected);
    }
    expect(
      await Promise.all(
        files.map(async ({ id, name }) =>
          sha256(await readFile(filePath(id, id === attachment.id ? alternate : name))),
        ),
      ),
    ).toEqual(hashes);
    expect(await readFile(filenameBlocker, 'utf8')).toBe('独立同名文件');
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});

test('previews a saved note version, preserves drafts and confirms permanent purge separately', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const { origin, token } = app;
  const headers = { Authorization: `Bearer ${token}` };
  const id = '123e4567-e89b-42d3-a456-426614174001';
  const note = `${origin}${NODES_PATH}/${id}/markdown`;
  const archive = `${origin}${NODES_PATH}/${id}${NOTE_VERSIONS_SUFFIX}`;
  const original = (await (await request.get(note, { headers })).json()).markdown as string;
  const altered = '# 新版内容，需要能够找回';
  expect(
    (await request.put(note, { headers, data: { expectedRevision: 0, markdown: altered } })).ok(),
  ).toBe(true);
  expect((await request.get(archive)).status()).toBe(401);
  await page.goto(origin);
  await connect(page, token);
  async function openEditor() {
    await page.locator(`[data-node-id="${id}"]`).dblclick({ position: { x: 100, y: 90 } });
    const dialog = page.getByRole('dialog', { name: '编辑 Markdown 便签' });
    await dialog.getByRole('button', { name: '源码' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Markdown 原文' })).toBeVisible();
    return dialog;
  }
  const editor = await openEditor();
  const draft = editor.getByRole('textbox', { name: 'Markdown 原文' });
  await draft.fill('一段未保存的草稿');
  const versions = page.getByRole('dialog', { name: '便签版本' });
  await editor.getByRole('button', { name: '便签版本' }).click();
  await versions.getByRole('button', { name: '查看原文' }).click();
  await expect(versions.getByRole('button', { name: '恢复此版本' })).toBeDisabled();
  await versions.getByRole('button', { name: '关闭' }).click();
  await expect(draft).toHaveValue('一段未保存的草稿');
  await draft.fill(altered);
  await editor.getByRole('button', { name: '便签版本' }).click();
  await versions.getByRole('button', { name: '查看原文' }).click();
  await expect(versions.locator('pre')).toHaveText(original.trim());
  await versions.getByRole('button', { name: '恢复此版本' }).click();
  await expect(editor).toHaveCount(0);
  expect((await (await request.get(note, { headers })).json()).markdown).toBe(original);
  const current = await openEditor();
  await current.getByRole('button', { name: '便签版本' }).click();
  await versions.getByRole('button', { name: '查看原文' }).first().click();
  await expect(versions.locator('pre')).toHaveText(altered);
  await versions.getByRole('button', { name: '关闭' }).click();
  await current.getByRole('button', { name: '删除便签' }).click();
  await current.getByRole('button', { name: '确认移入回收站' }).click();
  await expect(current).toHaveCount(0);
  const {
    revision,
    items: [entry],
  } = TrashResponse.parse(await (await request.get(origin + TRASH_PATH, { headers })).json());
  const purgePath = `${origin}${TRASH_PATH}/${id}`;
  const purge = { action: 'purge', expectedRevision: revision, deletionId: entry!.deletionId };
  expect((await request.post(purgePath, { data: { ...purge, confirm: true } })).status()).toBe(401);
  expect((await request.post(purgePath, { headers, data: purge })).status()).toBe(422);
  await page.getByRole('button', { name: '画布菜单' }).click();
  await page.getByRole('button', { name: '回收站', exact: true }).click();
  const trash = page.getByRole('dialog', { name: '回收站' });
  await trash.getByRole('button', { name: '永久清除', exact: true }).click();
  await trash.getByRole('button', { name: '取消', exact: true }).click();
  await expect(trash.getByRole('listitem')).toHaveCount(1);
  await trash.getByRole('button', { name: '永久清除', exact: true }).click();
  await trash.getByRole('button', { name: '确认永久清除' }).click();
  await expect(trash.getByText('本画布的回收站为空。')).toBeVisible();
  await expect(readFile(join(root, 'recovery', `note-${id}.json`))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});
