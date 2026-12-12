import { referenceTarget } from '@atlasdesk/shared';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';

const markdown = remark().use(remarkGfm);
const supportedNodes = new Set([
  'root',
  'paragraph',
  'heading',
  'blockquote',
  'list',
  'listItem',
  'thematicBreak',
  'code',
  'inlineCode',
  'text',
  'emphasis',
  'strong',
  'delete',
  'break',
  'link',
  'table',
  'tableRow',
  'tableCell',
]);

export function editableLink(value: string) {
  try {
    return (
      !!referenceTarget(value) ||
      (/^https?:\/\//i.test(value) && new URL(value).hostname.length > 0)
    );
  } catch {
    return false;
  }
}

interface SyntaxNode {
  type: string;
  children?: readonly SyntaxNode[];
  url?: string;
}

export function markdownStructure(text: string) {
  // These delimiters may wrap metadata rather than ordinary Markdown blocks.
  const opener = /^(---|\+\+\+)[ \t]*\n/.exec(text);
  if (
    opener &&
    text
      .slice(opener[0].length)
      .split('\n')
      .some((line) => line.trim() === opener[1] || (opener[1] === '---' && line.trim() === '...'))
  ) {
    return null;
  }

  try {
    const syntax = markdown.parse(text);
    const pending: SyntaxNode[] = [syntax];
    while (pending.length) {
      const node = pending.pop()!;
      if (
        !supportedNodes.has(node.type) ||
        (node.type === 'link' && !editableLink(node.url ?? ''))
      ) {
        return null;
      }
      if (node.children) for (const child of node.children) pending.push(child);
    }
    return JSON.stringify(syntax, (key, value: unknown) =>
      key === 'position' ? undefined : value,
    );
  } catch {
    return null;
  }
}
