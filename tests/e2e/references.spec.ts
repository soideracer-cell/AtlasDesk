import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  BOARD_HEADER,
  BOARDS_PATH,
  BOARD_PATH,
  BoardState,
  CREATE_LINK_PATH,
  NODES_PATH,
  REFERENCES_PATH,
  ReferenceIndex,
  SELECTION_PATH,
  TRASH_PATH,
  TrashResponse,
} from '../../shared/src/index.js';
import { connect, test } from './board-fixture.js';

for (const cross of [false, true])
  test(
    cross
      ? 'cross-board source references use both IDs and resolve backlinks'
      : 'rich references survive rename, deletion, recovery and hiding lines',
    async ({ page, request, fixtureBoard: { app } }) => {
      const { origin, token } = app;
      const auth = { Authorization: 'Bearer ' + token };
      const source = BoardState.parse(
        await (await request.get(origin + BOARD_PATH, { headers: auth })).json(),
      ).boardId;
      const target = cross
        ? ((
            await (
              await request.post(origin + BOARDS_PATH, { headers: auth, data: { title: '资料库' } })
            ).json()
          ).id as string)
        : source;
      const headers = { ...auth, [BOARD_HEADER]: target };
      const chosen = randomUUID();
      for (const [i, id] of [randomUUID(), chosen].entries()) {
        const response = await request.post(origin + CREATE_LINK_PATH, {
          headers,
          data: {
            id,
            expectedRevision: i,
            x: 1000 + i * 500,
            y: 20,
            title: '重名收藏',
            url: 'https://example.test/' + i,
          },
        });
        expect(response.ok(), await response.text()).toBeTruthy();
      }
      expect(
        (
          await request.get(origin + REFERENCES_PATH, {
            headers: { Authorization: 'Bearer invalid', [BOARD_HEADER]: target },
          })
        ).status(),
      ).toBe(401);
      await page.goto(origin);
      await connect(page, token);
      const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
      await click('新建便签');
      if (cross) {
        await click('源码');
        await page.getByRole('textbox', { name: 'Markdown 原文' }).fill('# 研究笔记\n\n[[重名]]');
        await page.getByLabel('引用画布').selectOption(target);
      } else {
        await expect(page.getByRole('textbox', { name: 'Markdown 正文' })).toBeFocused();
        await page.keyboard.insertText('[[重名]]');
      }
      const picker = page.getByRole('region', { name: '选择引用卡片' });
      await expect(picker.getByRole('button', { name: /重名收藏/ })).toHaveCount(2);
      await picker.getByLabel('关系说明').fill('参考来源');
      await picker.getByTitle(chosen).click();
      await click('保存便签');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      const read = async () =>
        ReferenceIndex.parse(
          await (await request.get(origin + REFERENCES_PATH, { headers: auth })).json(),
        );
      const index = await read();
      expect(index.links).toEqual([
        { boardId: target, id: chosen, source: expect.any(String), description: '参考来源' },
      ]);
      const note = index.links[0]!.source;
      if (cross) expect(JSON.stringify(index)).not.toContain('重名收藏');
      const open = async () => {
        if (await page.getByRole('button', { name: '展开侧栏' }).isVisible())
          await click('展开侧栏');
        await click('卡片关系');
      };
      await open();
      const dialog = page.getByRole('dialog', { name: '卡片关系' });
      const outgoing = dialog.getByRole('region', { name: '引用', exact: true });
      if (cross) {
        await dialog.getByLabel('关联画布').selectOption(target);
        await expect(outgoing.getByTitle(chosen)).toBeVisible();
        await page.route('**' + REFERENCES_PATH, (route) => route.fulfill({ status: 403 }), {
          times: 1,
        });
        await outgoing.getByTitle(chosen).click();
        await expect(dialog).toContainText('无法访问');
        await expect(dialog).not.toContainText('重名收藏');
        await dialog.getByLabel('关联画布').selectOption(source);
        await dialog.getByLabel('关联画布').selectOption(target);
        await outgoing.getByTitle(chosen).click();
        await expect(page.locator('[data-node-id="' + chosen + '"]')).toHaveAttribute(
          'data-search-highlight',
          'true',
        );
        await open();
        await dialog.getByLabel('关联画布').selectOption(source);
        await dialog.getByRole('region', { name: '反向引用' }).getByTitle(note).click();
        await expect(page.locator('[data-node-id="' + note + '"]')).toHaveAttribute(
          'data-search-highlight',
          'true',
        );
        return;
      }
      await expect(outgoing.getByTitle(chosen)).toContainText('重名收藏');
      await dialog.getByLabel('显示本画布连线').check();
      await click('关闭');
      await expect(page.locator('.reference-lines line')).toHaveCount(1);
      await open();
      await dialog.getByLabel('显示本画布连线').uncheck();
      await expect(page.locator('.reference-lines')).toHaveCount(0);
      expect((await read()).links).toEqual(index.links);
      expect(
        (
          await request.put(origin + NODES_PATH + '/' + chosen + '/link-title', {
            headers,
            data: { expectedRevision: index.revision, title: '改名后' },
          })
        ).ok(),
      ).toBeTruthy();
      await expect(outgoing.getByTitle(chosen)).toContainText('改名后');
      expect(
        (
          await request.post(origin + SELECTION_PATH, {
            headers,
            data: { action: 'delete', expectedRevision: index.revision + 1, nodeIds: [chosen] },
          })
        ).ok(),
      ).toBeTruthy();
      await expect(outgoing).toContainText('卡片不可用');
      await expect(dialog).not.toContainText('改名后');
      await expect(dialog).not.toContainText('重名收藏');
      const trash = TrashResponse.parse(
        await (await request.get(origin + TRASH_PATH, { headers })).json(),
      );
      expect(
        (
          await request.post(origin + TRASH_PATH + '/' + chosen, {
            headers,
            data: {
              action: 'restore',
              deletionId: trash.items[0]!.deletionId,
              expectedRevision: trash.revision,
            },
          })
        ).ok(),
      ).toBeTruthy();
      await expect(outgoing.getByTitle(chosen)).toContainText('改名后');
      await outgoing.getByTitle(chosen).click();
      await expect(page.locator('[data-node-id="' + chosen + '"]')).toHaveAttribute(
        'data-search-highlight',
        'true',
      );
    },
  );
