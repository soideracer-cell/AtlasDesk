import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState, type CanvasNode, type LinkNode } from '@atlasdesk/shared';
import { fixturePng } from '../../../tests/fixtures/raster-fixture.js';

export const fixtureVersion = 1;
export const sizes = {
  S: [50, 5],
  M: [500, 40],
  L: [2_000, 128],
  reference: [388, 40],
} as const;
export type Size = keyof typeof sizes;
export const startRevision = 10;
export const matchTitle = 'AtlasDesk 唯一站点 Photon';
export const matchGroup = '汇总任务 Orchid';
export const description = 'FIXTURE_DESCRIPTION ' + '合成网页摘要和英文说明。'.repeat(10);
export const noteText = 'A🧪B 中文 note\n' + '合成正文 Synthetic note 🧪\n'.repeat(400);
export const attachment = Buffer.from('AtlasDesk synthetic attachment\n');

export function id(n: number) {
  const h = createHash('sha256').update(`atlasdesk-token-v1:${n}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}` as const;
}

export function fixture(size: Size, options: { spare?: boolean; cluster?: number } = {}) {
  const [cards, zoneCount] = sizes[size];
  const spare = size === 'L' && options.spare ? 1 : 0;
  const zones = Array.from({ length: zoneCount - spare }, (_, i) => ({
    id: id(5_000 + i),
    title: `分区 ${i + 1}`,
    x: 2000 + (i % 16) * 900,
    y: 4000 + Math.floor(i / 16) * 800,
    width: 760,
    height: 650,
  }));
  const nodes = Array.from({ length: cards - spare }, (_, i): CanvasNode => {
    const zone = i >= 5 && i <= 8 ? zones[i === 8 ? 1 : 0] : undefined;
    const box = {
      id: id(i),
      x: zone ? zone.x + 55 + (i % 2) * 290 : 300 + (i % 40) * 225,
      y: zone ? zone.y + 61 + (i - 5) * 163 : -2000 - Math.floor(i / 40) * 170,
      width: 200,
      height: 128,
      zoneId: zone?.id ?? null,
    };
    if (i === 9) return { ...box, kind: 'markdown', name: '合成便签.md', contentId: id(6200) };
    if (i === 10)
      return {
        ...box,
        kind: 'file',
        name: 'sample.txt',
        bytes: attachment.length,
        asset: { id: id(6201), ext: 'bin' },
      };
    if (i === 11) return { ...box, kind: 'image', asset: { id: id(6202), ext: 'png' } };
    const cluster = i >= 20 && i < 20 + (options.cluster ?? 0);
    const link: LinkNode = {
      ...box,
      ...(cluster && { x: -2000, y: -2000 }),
      kind: 'link',
      url: `https://example.invalid/card-${i}`,
      title: i < 5 ? `${matchGroup} ${i + 1}` : i === 8 ? matchTitle : `Card ${i} 中文 🧪`,
      description,
      favicon: { id: id(6202), ext: 'png' },
    };
    return link;
  });
  return BoardState.parse({
    schemaVersion: 10,
    boardId: id(6300),
    revision: startRevision,
    nodes,
    zones,
    zoneGroups: [{ id: id(6301), title: '固定编组', zoneIds: [zones[0]!.id, zones[1]!.id] }],
  });
}

export async function writeFixture(root: string, board: BoardState) {
  await Promise.all([mkdir(join(root, 'assets')), mkdir(join(root, 'notes'))]);
  await Promise.all([
    writeFile(join(root, 'board.json'), JSON.stringify(board)),
    writeFile(join(root, 'notes', `${id(6200)}.md`), noteText),
    writeFile(join(root, 'assets', `${id(6201)}.bin`), attachment),
    writeFile(join(root, 'assets', `${id(6202)}.png`), fixturePng),
  ]);
}
