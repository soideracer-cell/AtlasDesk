import { open } from 'node:fs/promises';
import {
  BoardSchemaVersion,
  BoardState,
  MAX_BOARD_BYTES,
  isManagedFile,
  referencedAssets,
  type CanvasNode,
} from '@atlasdesk/shared';

export async function readBoardManifest(file: string) {
  const handle = await open(file, 'r');
  let raw: unknown;
  try {
    if ((await handle.stat()).size > MAX_BOARD_BYTES)
      throw new Error('board.json exceeds the file size limit.');
    const data = await handle.readFile();
    if (data.length > MAX_BOARD_BYTES) throw new Error('board.json exceeds the file size limit.');
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch (error) {
      throw new Error('board.json is not valid UTF-8 JSON.', { cause: error });
    }
  } finally {
    await handle.close();
  }
  if (
    raw &&
    typeof raw === 'object' &&
    'schemaVersion' in raw &&
    !BoardSchemaVersion.safeParse(raw.schemaVersion).success
  )
    throw new Error('Unsupported board.json schemaVersion.');
  const parsed = BoardState.safeParse(raw);
  if (!parsed.success)
    throw new Error('board.json failed board schema validation.', { cause: parsed.error });
  return parsed.data;
}

export function nodeReferences(node: CanvasNode) {
  if (isManagedFile(node)) return [{ paths: [`files/${node.id}/${node.name}`], optional: true }];
  if (node.kind === 'markdown')
    return [
      {
        paths: [`notes/${node.contentId}.md`, `legacy-notes/${node.contentId}.md`],
        optional: false,
      },
    ];
  return referencedAssets(node).map(({ id, ext }) => ({
    paths: [`assets/${id}.${ext}`],
    optional: false,
  }));
}
