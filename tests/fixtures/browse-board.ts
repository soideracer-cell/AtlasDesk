import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState } from '../../shared/src/index.js';

export async function seedBrowseBoard(root: string) {
  const notes = join(root, 'notes');
  const assets = join(root, 'assets');
  await Promise.all([mkdir(notes, { recursive: true }), mkdir(assets, { recursive: true })]);
  const zone = (title: string, x: number, y: number, width: number, height: number) => ({
    id: randomUUID(),
    title,
    x,
    y,
    width,
    height,
  });
  const first = zone('阅读资料', 60, 160, 340, 300);
  const second = zone('项目文件', 422, 178, 310, 294);
  const third = zone('待整理', 790, 220, 260, 230);
  const base = (x: number, y: number, width: number, height: number, zoneId: string | null) => ({
    id: randomUUID(),
    x,
    y,
    width,
    height,
    zoneId,
  });
  const note = {
    ...base(82, 220, 290, 188, first.id),
    kind: 'markdown',
    contentId: randomUUID(),
    name: '浏览体验.md',
  };
  const file = {
    ...base(453, 232, 248, 99, second.id),
    kind: 'file',
    name: '合成清单.txt',
    bytes: 25,
    asset: { id: randomUUID(), ext: 'bin' },
  };
  const image = {
    ...base(452, 353, 205, 101, second.id),
    kind: 'image',
    name: '样图.png',
    asset: { id: randomUUID(), ext: 'png' },
  };
  const link = {
    ...base(310, 43, 245, 111, null),
    kind: 'link',
    title: '示例网页',
    url: 'https://example.com/',
    favicon: null,
  };
  const loose = {
    ...base(600, 55, 248, 90, null),
    kind: 'markdown',
    contentId: randomUUID(),
    name: '浏览模式提示.md',
  };
  const group = { id: randomUUID(), title: '资料编组', zoneIds: [first.id, second.id] };
  const board = BoardState.parse({
    schemaVersion: 12,
    boardId: randomUUID(),
    revision: 0,
    zones: [first, second, third],
    zoneGroups: [group],
    nodes: [note, file, image, link, loose],
  });
  await Promise.all([
    writeFile(
      join(notes, note.contentId + '.md'),
      '# 浏览体验\n\n拖动这张便签试试。浏览模式下只移动视野，双击正文仍可编辑。\n',
    ),
    writeFile(
      join(notes, loose.contentId + '.md'),
      '# 操作提示\n\nH 浏览 · V 编辑 · 按住空格临时平移\n',
    ),
    writeFile(join(assets, file.asset.id + '.bin'), 'name,count\npaper,3\nink,2\n'),
    copyFile(
      new URL('./original-files/example.png', import.meta.url),
      join(assets, image.asset.id + '.png'),
    ),
    writeFile(join(root, 'board.json'), JSON.stringify(board, null, 2)),
  ]);
  return { note, file, image, link, loose, first, second, third, group };
}
