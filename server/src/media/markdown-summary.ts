import { fromMarkdown } from 'mdast-util-from-markdown';

interface SummaryNode {
  type: string;
  value?: string;
  children?: readonly SummaryNode[];
}

const separated = new Set(['root', 'blockquote', 'list', 'listItem']);

export function summarizeMarkdown(markdown: string): string {
  return Array.from(plainText(fromMarkdown(markdown)))
    .slice(0, 240)
    .join('');
}

export function summarizeMarkdownCard(markdown: string) {
  const { children } = fromMarkdown(markdown);
  const heading = children.find(({ type }) => type === 'heading');
  return {
    title: heading ? abbreviate(plainText(heading), 180) || null : null,
    excerpt: abbreviate(
      plainText(
        {
          type: 'root',
          children: children.filter((node) => node !== heading),
        },
        true,
      ),
      240,
    ),
  };
}

function abbreviate(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length <= limit
    ? text
    : `${chars
        .slice(0, limit - 1)
        .join('')
        .trimEnd()}…`;
}

function plainText(root: SummaryNode, includeCode = false) {
  const pending: Array<SummaryNode | string> = [root];
  const parts: string[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === 'string') {
      parts.push(node);
    } else if (
      node?.type === 'text' ||
      node?.type === 'inlineCode' ||
      (includeCode && node?.type === 'code')
    ) {
      parts.push(node.value ?? '');
    } else if (node?.type === 'break') {
      parts.push(' ');
    } else if (node?.children) {
      for (let index = node.children.length - 1; index >= 0; index--) {
        const child = node.children[index];
        if (child) pending.push(child);
        if (index > 0 && separated.has(node.type)) pending.push(' ');
      }
    }
  }
  return parts.join('').replace(/\s+/gu, ' ').trim();
}
