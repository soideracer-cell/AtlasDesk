import type { BoardSnapshot, BoardState, MarkdownContent } from '@atlasdesk/shared';
import { summarizeMarkdown } from '../media/markdown-summary.js';

export class SnapshotReader {
  private pending = Promise.resolve();

  capture(
    board: BoardState,
    read: (contentId: string) => Promise<MarkdownContent>,
  ): Promise<BoardSnapshot> {
    // Snapshot reads share four slots, independently of the write queue.
    const result = this.pending.then(async () => {
      const notes = board.nodes.filter((node) => node.kind === 'markdown');
      const markdownSummaries: BoardSnapshot['markdownSummaries'] = [];
      for (let offset = 0; offset < notes.length; offset += 4) {
        const group = await Promise.allSettled(
          notes.slice(offset, offset + 4).map(async (note) => ({
            nodeId: note.id,
            text: summarizeMarkdown((await read(note.contentId)).markdown),
          })),
        );
        for (const summary of group) {
          if (summary.status === 'rejected') throw summary.reason;
          markdownSummaries.push(summary.value);
        }
      }
      return { board, markdownSummaries };
    });
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
