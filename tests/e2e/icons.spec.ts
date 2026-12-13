import { seedRegions } from './region-board.js';
import { expect } from '@playwright/test';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('region icons', async ({ page }, info) => {
  const { root, dispose } = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const { stored, group } = await seedRegions(root);
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);

    const cases = [
      ['分区 研究区', '📚'],
      ['编组 项目资料', '👩‍💻'],
    ] as const;

    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const panel = page.locator('.zone-selection');
    const handle = (name: string) => button('移动' + name);
    await expect(handle(cases[0][0])).toContainText('旧');
    for (const [name, icon] of cases) {
      await handle(name).click();
      await button('编辑图标和说明').click();
      if (icon === '📚') {
        await panel.getByLabel('图标', { exact: true }).fill('ABC');
        await expect(panel.getByLabel('预览')).toHaveText('ABC');
        await button(icon).click();
      } else {
        await button('工作').click();
        await button('💼').press('ArrowRight');
        await expect(button(icon)).toBeFocused();
        await expect(panel.getByLabel('预览')).toHaveText(icon);
        await page.keyboard.press('Enter');
        await panel.screenshot({ path: info.outputPath('picker.png') });
      }
      await expect(panel.getByLabel('图标', { exact: true })).toHaveValue(icon);
      await button('保存图标和说明').click();
      await expect(handle(name)).toContainText(icon);
      await expect(panel.locator('strong')).toContainText(icon);
    }
    await page.screenshot({ path: info.outputPath('icons.png') });
    for (const [name, icon] of cases) {
      await handle(name).click();
      await button('折叠').click();
      await expect(button('展开')).toBeVisible();
      await expect(handle(name)).toContainText(icon);
    }
    await app.stop();
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(handle(cases[1][0])).toContainText('👩‍💻');

    await button('整理').click();
    await button('分区编组').click();
    const manager = page.getByRole('region', { name: '管理编组' });
    await expect(manager).toContainText('👩‍💻');
    await manager.screenshot({ path: info.outputPath('groups.png') });
    await button('编辑').click();
    await expect(manager).toContainText('📚');
    await manager.screenshot({ path: info.outputPath('members-icons.png') });
    await manager.getByText('关闭').click();
    for (const [name, icon] of [...cases].reverse()) {
      await expect(handle(name)).toContainText(icon);
      await handle(name).screenshot({ path: info.outputPath(name + '-folded.png') });
      await handle(name).click();
      await button('展开').click();
      await expect(button('折叠')).toBeVisible();
      await button('编辑图标和说明').click();
      await button('清除').click();
      await button('保存图标和说明').click();
      await expect(handle(name).locator('.region-icon')).toHaveCount(0);
      await expect(panel.locator('.region-icon')).toHaveCount(0);
    }
    const board = await stored();
    expect(board.zoneGroups).toEqual([group]);
    expect(board.zones[0]).toMatchObject({
      color: '#3590af',
      settings: { description: '保留说明' },
    });
    expect(board.zones[0]?.settings?.icon).toBeUndefined();
  } finally {
    await app?.stop();
    await dispose();
  }
});
