import { fromMarkdown } from 'mdast-util-from-markdown';

interface SummaryNode {
  type: string;
  value?: string;
  children?: readonly SummaryNode[];
}

const separated = new Set(['root', 'blockquote', 'list', 'listItem']);

export function summarizeMarkdown(markdown: string): string {
  const tree = fromMarkdown(markdown);
  const pending: Array<SummaryNode | string> = [tree];
  const parts: string[] = [];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node === 'string') {
      parts.push(node);
    } else if (node?.type === 'text' || node?.type === 'inlineCode') {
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
  const text = parts.join('').replace(/\s+/gu, ' ').trim();
  return Array.from(text).slice(0, 240).join('');
}
