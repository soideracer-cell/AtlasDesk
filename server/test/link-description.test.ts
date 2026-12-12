import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { UpdateLinkTitleRequest } from '@atlasdesk/shared';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { BoardStore } from '../src/storage/board-store.js';

it('reverses personal description edits across restarts without reverting new page metadata', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    const id = randomUUID();
    store = await BoardStore.open(fixture.root);
    await store.createLink({
      expectedRevision: 0,
      id,
      x: 0,
      y: 0,
      url: 'https://example.test/one',
    });
    expect(UpdateLinkTitleRequest.safeParse({ expectedRevision: 1 }).success).toBe(false);
    expect(
      UpdateLinkTitleRequest.safeParse({
        expectedRevision: 1,
        personalDescription: 'a'.repeat(1001),
      }).success,
    ).toBe(false);
    const edit = { expectedRevision: 1, personalDescription: '待查资料' };
    await store.updateLinkTitle(id, edit);
    await expect(store.updateLinkTitle(id, edit)).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    expect(await store.updateLinkTitle(id, { ...edit, expectedRevision: 2 })).toMatchObject({
      changed: false,
      revision: 2,
    });
    await store.refreshLink(id, 2, {
      outcome: 'available',
      title: '最新网页',
      description: '新摘要',
    });
    await store.close();
    store = await BoardStore.open(fixture.root);
    const card = () => store!.read().nodes.find((n) => n.id === id);
    const page = { title: '最新网页', description: '新摘要' };
    expect(card()).toMatchObject({ ...page, personalDescription: '待查资料' });
    expect((await store.search('待查资料', new AbortController().signal)).hits).toMatchObject([
      { id },
    ]);
    await store.applyHistory({ expectedRevision: 3, action: 'undo' });
    expect(card()).toMatchObject(page);
    expect(card()).not.toHaveProperty('personalDescription');
    await store.applyHistory({ expectedRevision: 4, action: 'redo' });
    expect(card()).toMatchObject({ ...page, personalDescription: '待查资料' });
    await store.updateLinkTitle(id, { expectedRevision: 5, personalDescription: null });
    expect(card()).not.toHaveProperty('personalDescription');
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});
