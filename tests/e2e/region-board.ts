import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState, type LinkNode, type Zone } from '../../shared/src/index.js';

export async function seedRegions(root: string) {
  await Promise.all([mkdir(join(root, 'notes')), mkdir(join(root, 'assets'))]);
  function zone(title: string, x: number): Zone {
    return { id: randomUUID(), title, x, y: 235, width: 300, height: 230 };
  }
  function card(title: string, owner: Zone | null): LinkNode {
    return {
      id: randomUUID(),
      kind: 'link',
      title,
      url: 'https://example.test/',
      favicon: null,
      x: owner ? owner.x + 20 : 790,
      y: owner ? owner.y + 95 : 340,
      width: 170,
      height: 90,
      zoneId: owner?.id ?? null,
    };
  }
  const research = {
    ...zone('研究区', 90),
    color: '#3590af',
    settings: { icon: '旧', description: '保留说明' },
  };
  const library = zone('资料区', 430);
  const group = {
    id: randomUUID(),
    title: '项目资料',
    settings: { description: '组说明' },
    zoneIds: [research.id, library.id],
  };
  const reading = card('研究卡片', research);
  const reference = card('参考卡片', library);
  const loose = card('未分区卡片', null);
  const nodes = [reading, reference, loose];
  const path = join(root, 'board.json');
  const stored = async () => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 12,
      boardId: randomUUID(),
      revision: 0,
      zones: [
        research,
        library,
        zone('新增区', 790),
        { ...zone('锁定区', 1200), settings: { locked: true } },
      ],
      zoneGroups: [group],
      nodes,
    }),
  );
  return { stored, nodes, group };
}
