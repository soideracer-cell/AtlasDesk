import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { callMcp, connectMcp, launchMcp } from '../../server/test/mcp-client.js';
import {
  AGENT_ACCESS_PATH,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
  NOTE_VERSIONS_SUFFIX,
  CanvasNode,
  IssueAgentGrant,
  Revision,
} from '../../shared/src/index.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { demoNodeId, demoNote, temporaryBoard } from '../fixtures/temporary-board.js';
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
        const current = await callMcp(agent.client, 'revision');
        const imported = await agent.importItems({
          expectedRevision: Revision.parse(current.data?.revision),
          items: [
            { kind: 'file', path: noteName },
            { kind: 'file', path: imageName },
          ],
        });
        expect(imported.data).toMatchObject({
          revision: 1,
          fileMoves: [
            { path: noteName, outcome: 'moved' },
            { path: imageName, outcome: 'moved' },
          ],
        });
        const [note, image] = CanvasNode.array().parse(imported.data?.nodes);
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
          (
            await callMcp(agent.client, 'batch_arrange', {
              expectedRevision: Revision.parse(imported.data?.revision),
              zoneOps: [
                {
                  op: 'upsert',
                  zone: {
                    id: zoneId,
                    title: heading,
                    x: 40,
                    y: 70,
                    width: 780,
                    height: 100,
                    color: '#b04e66',
                  },
                },
              ],
              moves: [
                { nodeId: note.id, placeInZone: zoneId },
                { nodeId: image.id, placeInZone: zoneId },
              ],
            })
          ).data,
        ).toEqual({ revision: 2, changed: true });
        const group = page.getByRole('group', { name: heading });
        await expect(group).toBeVisible();
        await expect(group).toHaveCSS('border-top-color', 'rgb(176, 78, 102)');
        const card = page.getByRole('article', { name: noteName });
        await expect(card).toHaveAttribute('data-zone-id', zoneId);
        const pictured = page.locator(`[data-node-id="${image.id}"]`);
        await expect(pictured).toHaveAttribute('data-zone-id', zoneId);
        await expect(pictured.getByText(imageName)).toBeVisible();
        await expect(pictured.getByRole('img')).toBeVisible();
        await card.getByRole('button', { name: '编辑' }).click();
        await page.getByRole('button', { name: '源码' }).click();
        await page.getByLabel('Markdown 原文').fill(changed);
        await page.getByRole('button', { name: '保存便签' }).click();
        await expect(card.getByRole('heading', { name: '已编辑的展板说明' })).toBeVisible();
        expect(await readdir(inbox.root)).toEqual([]);
        expect(await readFile(join(board.root, 'files', note.id, noteName), 'utf8')).toBe(changed);
        expect(await readFile(join(board.root, 'files', image.id, imageName))).toEqual(fixturePng);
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
        await expect(page.getByRole('group', { name: '展陈设计' })).toHaveCSS(
          'border-top-color',
          'rgb(176, 78, 102)',
        );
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

test('migrates old notes and keeps Inbox Markdown editable after restarting without notes', async ({
  page,
}) => {
  const board = await temporaryBoard();
  const inbox = await temporaryBoard(false);
  const oldName = '便签-123e4567.md';
  const newName = 'Agent 收件便签.markdown';
  const oldBytes = Buffer.from('\uFEFF# 迁移前的原稿\r\n\r\n旧版便签。\r\n');
  const newBytes = Buffer.from('\uFEFF# Agent 导入原稿\r\n\r\n收件便签。\r\n');
  const updated = ['# 旧便签已编辑', '# 收件便签已编辑'];
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    await writeFile(join(board.root, 'notes', demoNote), oldBytes);
    await writeFile(join(inbox.root, newName), newBytes);
    app = await startBoard(board.root, { importRoot: inbox.root, offline: true });
    agent = await connectMcp(board.root);
    const initial = await agent.snapshot();
    const imported = await agent.importItems({
      expectedRevision: initial.board.revision,
      items: [{ kind: 'file', path: newName }],
    });
    expect(imported.error).toBeUndefined();
    const added = (await agent.snapshot()).board.nodes.find(
      (node) => node.kind === 'markdown' && node.name === newName,
    );
    if (!added) throw new Error('Agent did not create the new note');
    const notes = [
      { id: demoNodeId, name: oldName, bytes: oldBytes },
      { id: added.id, name: newName, bytes: newBytes },
    ];
    for (const { id, name, bytes } of notes) {
      expect(await readFile(join(board.root, 'files', id, name))).toEqual(bytes);
      expect(await readdir(join(board.root, 'files', id))).toEqual([name]);
    }
    expect(await readdir(board.root)).not.toContain('notes');
    expect(await readFile(join(board.root, 'legacy-notes', demoNote))).toEqual(oldBytes);
    expect(await readdir(inbox.root)).toEqual([]);
    await agent.close();
    await app.stop();

    app = await startBoard(board.root, { importRoot: inbox.root, offline: true });
    agent = await connectMcp(board.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    for (const [index, { id, name, bytes }] of notes.entries()) {
      const result = await callMcp(agent.client, 'read_markdown', { nodeId: id });
      expect(result.data).toMatchObject({ nodeId: id, name, markdown: bytes.toString('utf8') });
      const card = page.locator(`[data-node-id="${id}"]`);
      await card.getByRole('button', { name: '编辑' }).click();
      await page.getByRole('button', { name: '源码' }).click();
      await page.getByLabel('Markdown 原文').fill(updated[index]!);
      await page.getByRole('button', { name: '保存便签' }).click();
      await expect(card.getByRole('heading')).toHaveText(updated[index]!.slice(2));
    }
    await agent.close();
    await app.stop();

    app = await startBoard(board.root, { importRoot: inbox.root, offline: true });
    agent = await connectMcp(board.root);
    for (const [index, { id, name }] of notes.entries()) {
      const result = await callMcp(agent.client, 'read_markdown', { nodeId: id });
      expect(result.data).toMatchObject({ nodeId: id, name, markdown: updated[index] });
      expect(await readFile(join(board.root, 'files', id, name), 'utf8')).toBe(updated[index]);
      expect(await readdir(join(board.root, 'files', id))).toEqual([name]);
    }
    expect(await readdir(board.root)).not.toContain('notes');
    expect(await readdir(inbox.root)).toEqual([]);
  } finally {
    await agent?.close();
    await app?.stop();
    await board.dispose();
    await inbox.dispose();
  }
});

test('100-02 incremental MCP edits round trip through browser history and restart', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let peer: Awaited<ReturnType<typeof launchMcp>> | undefined;
  const nodeId = randomUUID();
  const markdown =
    '# 合成标题 🧪\r\n\r\n```md\r\n唯一原文\r\n```\r\n' +
    '重复段\r\n'.repeat(1000) +
    '尾部  \r\n  ';
  const final = markdown.replace('唯一原文', () => '新值 $& 📝');
  try {
    app = await startBoard(folder.root, { init: true });
    const headers = { Authorization: `Bearer ${app.token}` };
    const post = (path: string, data: object) =>
      request.post(app!.origin + path, { headers, data });
    const created = await post(CREATE_MARKDOWN_PATH, {
      id: nodeId,
      expectedRevision: 0,
      x: 0,
      y: 0,
      markdown,
      appearance: 'ruled',
    });
    expect(created.status(), await created.text()).toBe(201);
    const grant = await post(AGENT_ACCESS_PATH, {
      label: '100-02 browser test',
      role: 'edit',
      zoneIds: null,
      unassigned: true,
      content: true,
      files: false,
      targets: [],
      minutes: 60,
    });
    expect(grant.status(), await grant.text()).toBe(201);
    peer = await launchMcp({
      command: process.execPath,
      args: [
        fileURLToPath(new URL('../../server/dist/mcp/main.js', import.meta.url)),
        '--data-dir',
        folder.root,
        '--grant-token',
        IssueAgentGrant.parse(await grant.json()).token,
      ],
    });
    const tool = async (name: string, args: object) => {
      const reply = await peer!.client.callTool({ name, arguments: { ...args } });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      if (!Array.isArray(reply.content) || reply.content[0]?.type !== 'text')
        throw new Error('Expected tool result text');
      return JSON.parse(reply.content[0].text);
    };
    const version = await tool('get', { nodeIds: [nodeId], compact: false });
    expect(version.items[0]).not.toHaveProperty('markdown');
    const { name, appearance, contentId } = version.items[0];
    expect(appearance).toBe('ruled');
    const write = await tool('write_markdown', {
      nodeId,
      expectedRevision: version.revision,
      expectedContentId: contentId,
      operation: 'replace',
      find: '唯一原文',
      markdown: '新值 $& 📝',
    });
    expect(write).toEqual({
      revision: version.revision + 1,
      contentId: expect.any(String),
      changed: true,
    });
    await peer.close();
    peer = undefined;
    const file = join(folder.root, 'files', nodeId, name);
    const expectFile = async (text: string) =>
      expect(await readFile(file)).toEqual(Buffer.from(text, 'utf8'));
    await expectFile(final);
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '操作历史', exact: true }).click();
    const history = page.getByRole('dialog', { name: '操作历史' });
    await history.getByRole('button', { name: '撤销', exact: true }).first().click();
    await expect(history.getByRole('status')).toHaveText('已撤销。');
    await expectFile(markdown);
    await history.getByRole('button', { name: '重做', exact: true }).first().click();
    await expect(history.getByRole('status')).toHaveText('已重做。');
    await expectFile(final);
    await app.stop();
    app = await startBoard(folder.root);
    await expectFile(final);
    const readHeaders = { Authorization: `Bearer ${app.token}` };
    const noteUrl = app.origin + NODES_PATH + '/' + nodeId;
    const note = await request.get(noteUrl + '/markdown', { headers: readHeaders });
    expect(note.ok()).toBe(true);
    expect((await note.json()).markdown).toBe(final);
    const previous = await request.get(noteUrl + NOTE_VERSIONS_SUFFIX, { headers: readHeaders });
    expect(previous.ok()).toBe(true);
    const versions = (await previous.json()) as { revision: number; items: { id: string }[] };
    const versionsUrl = noteUrl + NOTE_VERSIONS_SUFFIX;
    let originalId: string | undefined;
    for (const { id } of versions.items) {
      const version = await request.get(versionsUrl + '/' + id, { headers: readHeaders });
      expect(version.ok()).toBe(true);
      if ((await version.json()).markdown === markdown) originalId = id;
    }
    expect(originalId).toBeDefined();
    const restored = await request.post(versionsUrl + '/' + originalId, {
      headers: readHeaders,
      data: { expectedRevision: versions.revision },
    });
    expect(restored.ok(), await restored.text()).toBe(true);
    expect((await restored.json()).node.appearance).toBe('ruled');
    await expectFile(markdown);
  } finally {
    await peer?.close();
    await app?.stop();
    await folder.dispose();
  }
});
