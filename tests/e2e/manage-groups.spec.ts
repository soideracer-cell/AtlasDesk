import { seedRegions } from './region-board.js';
import { expect } from '@playwright/test';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('manage zone groups', async ({ page }, info) => {
  const { root, dispose } = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const { stored, nodes } = await seedRegions(root);
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);

    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const open = async () => {
      await button('整理').click();
      await button('分区编组').click();
    };
    const manager = page.getByRole('region', { name: '管理编组' });
    await open();
    await expect(manager).toContainText('2 个分区');
    await button('定位').click();
    await expect(button('管理编组')).toBeVisible();
    await button('管理编组').click();
    await manager.getByLabel('组名').fill('工作资料');
    await expect(manager.getByLabel('锁定区', { exact: false })).toBeDisabled();
    await manager.getByLabel('新增区').check();
    await manager.screenshot({ path: info.outputPath('members.png') });
    await button('保存修改').click();
    const titles = async () => (await stored()).zoneGroups?.map((g) => [g.title, g.zoneIds.length]);
    const changed = [['工作资料', 3]];
    await expect.poll(titles).toEqual(changed);
    await expect(manager).toBeHidden();
    await page.keyboard.press('Control+z');
    await expect.poll(titles).toEqual([['项目资料', 2]]);
    await page.keyboard.press('Control+y');
    await expect.poll(titles).toEqual(changed);
    await app.stop();
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await open();
    await expect(manager).toContainText('工作资料');
    await expect(manager).toContainText('3 个分区');
    await manager.screenshot({ path: info.outputPath('list.png') });
    await button('编辑').click();
    await manager.getByLabel('新增区').uncheck();
    await button('保存修改').click();
    await expect.poll(titles).toEqual([['工作资料', 2]]);
    await button('管理编组').click();
    await manager.getByLabel('研究区').uncheck();
    page.once('dialog', (dialog) => dialog.dismiss());
    await button('解散编组').click();
    await expect.poll(titles).toEqual([['工作资料', 2]]);
    page.once('dialog', (dialog) => dialog.accept());
    await button('解散编组').click();
    await expect.poll(titles).toEqual([]);
    await expect(manager).toBeHidden();
    await page.keyboard.press('Control+z');
    await expect.poll(titles).toEqual([['工作资料', 2]]);
    await page.keyboard.press('Control+y');
    await expect.poll(titles).toEqual([]);
    expect((await stored()).nodes).toEqual(nodes);
    expect((await stored()).zones).toHaveLength(4);
  } finally {
    await app?.stop();
    await dispose();
  }
});
