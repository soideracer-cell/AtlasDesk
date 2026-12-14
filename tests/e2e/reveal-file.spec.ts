import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { CREATE_MARKDOWN_PATH } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('shows what happened when the Markdown folder button does not select a file in front', async ({
  page,
  request,
}) => {
  const board = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(board.root, { init: true });
    const id = randomUUID();
    const token = app.token;
    const created = await request.post(app.origin + CREATE_MARKDOWN_PATH, {
      headers: { Authorization: 'Bearer ' + token },
      data: {
        id,
        expectedRevision: 0,
        x: 80,
        y: 100,
        name: '定位反馈.md',
        markdown: '# Synthetic note',
      },
    });
    expect(created.status()).toBe(201);
    await page.goto(app.origin);
    await connect(page, token);
    const card = page.getByRole('article', { name: '定位反馈.md' });
    const reveal = card.getByRole('button', { name: '在资源管理器中显示' });
    for (const [status, body, message] of [
      [
        200,
        { action: 'file', foreground: false },
        '已请求定位文件。未看到资源管理器窗口时，请查看任务栏。',
      ],
      [200, { action: 'folder', foreground: true }, '文件路径太长，已打开所在文件夹，未选中文件。'],
      [404, { error: { code: 'NOT_FOUND' } }, '找不到原文件，文件可能已移走或删除。'],
      [503, { error: { code: 'STORAGE_UNAVAILABLE' } }, '未能打开资源管理器，请重试。'],
    ] as const) {
      await page.route(
        '**/api/v1/nodes/*/reveal-file',
        async (route) => {
          expect(route.request().method()).toBe('POST');
          await route.fulfill({ status, json: body });
        },
        { times: 1 },
      );
      await reveal.click();
      await expect(page.getByRole('status').filter({ hasText: message })).toBeVisible();
    }
  } finally {
    await app?.stop();
    await board.dispose();
  }
});
