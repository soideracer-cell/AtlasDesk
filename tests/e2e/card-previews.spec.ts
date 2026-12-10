import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';
import { BoardState, NODES_PATH } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

async function sample(filename: string) {
  return readFile(new URL(`../fixtures/original-files/${filename}`, import.meta.url));
}

async function checkImage(card: Locator, label: string, rgb: number[]) {
  const image = card.getByRole('img', { name: label });
  await expect(image).toBeVisible({ timeout: 12_000 });
  await expect
    .poll(() =>
      image.evaluate((element: HTMLImageElement) => {
        if (!element.naturalWidth) return null;
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        if (!context) return null;
        context.drawImage(element, 0, 0);
        return Array.from(context.getImageData(6, 6, 1, 1).data).slice(0, 3);
      }),
    )
    .toEqual(rgb);
}

test('shows note excerpts, the PDF first page and ebook covers, with format badges for other files', async ({
  page,
  request,
}, testInfo) => {
  await page.setViewportSize({ width: 1420, height: 900 });
  const folder = await temporaryBoard(false);
  const filename = {
    note: '项目日志.md',
    pdf: '双页文档.PDF',
    epub: '阅读样本.epub',
    mobi: '电子书样本.mobi',
    broken: '不可预览.pdf',
    office: '项目说明.docx',
  };
  const body = '正文第一句，含有强调文字。 第二段也应出现在摘要里。';
  const files = [
    {
      name: filename.note,
      bytes: Buffer.from(
        '\uFEFF# 项目 **日志**\r\n\r\n正文第一句，含有**强调文字**。\r\n\r\n第二段也应出现在摘要里。\r\n',
      ),
    },
    { name: filename.pdf, bytes: await sample('card-preview.pdf') },
    { name: filename.epub, bytes: await sample('card-preview.epub') },
    { name: filename.mobi, bytes: await sample('card-preview.mobi') },
    { name: filename.broken, bytes: Buffer.from('%PDF-1.7\nIncomplete PDF for fallback test\n') },
    { name: filename.office, bytes: await sample('example.docx') },
  ];
  const responses = new Map<string, number>();
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path.includes('/file-preview/')) responses.set(path, response.status());
  });
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(folder.root, { init: true, offline: true });
    await page.route('**/*', (route) =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort(),
    );
    await page.goto(app.origin);
    await connect(page, app.token);
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (
      await chooser
    ).setFiles(
      files.map(({ name, bytes }) => ({
        name,
        mimeType: 'application/octet-stream',
        buffer: bytes,
      })),
    );
    const card = (name: string) => page.getByRole('article', { name, exact: true });
    await expect(card(filename.note).getByRole('heading', { name: '项目 日志' })).toBeVisible();
    await expect(card(filename.note).getByText(body, { exact: true })).toBeVisible();
    // The second PDF page and the non-cover ebook resources deliberately use other colors.
    await checkImage(card(filename.pdf), 'PDF 首页缩略图', [215, 69, 50]);
    await checkImage(card(filename.epub), '电子书封面', [40, 118, 192]);
    await checkImage(card(filename.mobi), '电子书封面', [119, 68, 180]);

    // Imports run in order, and the earlier previews can load before the final save.
    await expect(card(filename.office)).toContainText('DOCX');
    const manifest = join(folder.root, 'board.json');
    const originalBoard = await readFile(manifest, 'utf8');
    const state = BoardState.parse(JSON.parse(originalBoard));
    expect(state.revision).toBe(files.length);
    const previewPath = (name: string) => {
      const node = state.nodes.find((entry) => entry.kind === 'file' && entry.name === name);
      if (node?.kind !== 'file') throw new Error(`Expected attachment ${name}`);
      return `${NODES_PATH}/${node.id}/file-preview/${node.asset.id}`;
    };
    await expect.poll(() => responses.get(previewPath(filename.broken))).toBe(204);
    expect(responses.has(previewPath(filename.office))).toBe(false);
    await expect(card(filename.broken)).toContainText('PDF');
    await expect(card(filename.broken).getByRole('img')).toHaveCount(0);
    await expect(card(filename.office).getByRole('img')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('card-previews.png') });

    const pdfPreview = `${app.origin}${previewPath(filename.pdf)}`;
    expect((await request.get(pdfPreview)).status()).toBe(401);
    const cached = await request.get(pdfPreview, {
      headers: { Authorization: `Bearer ${app.token}` },
    });
    expect(cached.status()).toBe(200);
    expect(cached.headers()['content-type']).toBe('image/png');

    for (const { name, bytes } of files) {
      const node = state.nodes.find((entry) => entry.kind !== 'link' && entry.name === name)!;
      expect(await readFile(join(folder.root, 'files', node.id, name))).toEqual(bytes);
    }
    expect(await readFile(manifest, 'utf8')).toBe(originalBoard);
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});
