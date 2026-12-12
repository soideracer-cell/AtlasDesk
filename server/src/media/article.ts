import { parse, type DefaultTreeAdapterTypes } from 'parse5';

const ignored = new Set([
  'head',
  'script',
  'style',
  'template',
  'noscript',
  'iframe',
  'object',
  'embed',
  'svg',
  'canvas',
  'form',
  'nav',
  'footer',
  'audio',
  'video',
]);
const blocks = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'li',
  'br',
  'blockquote',
  'pre',
  'hr',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
type Child = DefaultTreeAdapterTypes.ChildNode;
function visible(node: Child) {
  return (
    !('tagName' in node) ||
    (!ignored.has(node.tagName) &&
      !node.attrs.some(
        (a) => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value === 'true'),
      ))
  );
}

export function articleText(bytes: Buffer) {
  const root = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const todo: Child[] = [...root.childNodes].reverse();
  let main: Child | undefined;
  while (todo.length) {
    const node = todo.pop()!;
    if (!visible(node) || !('tagName' in node)) continue;
    if (node.tagName === 'article') {
      main = node;
      break;
    }
    if (node.tagName === 'main' || node.tagName === 'body') main = node;
    for (let i = node.childNodes.length - 1; i >= 0; i--) todo.push(node.childNodes[i]!);
  }
  if (!main) throw new Error('Missing page body');
  const stack: (Child | null)[] = [main];
  const parts: string[] = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) {
      parts.push('\n');
      continue;
    }
    if (!visible(node)) continue;
    if (node.nodeName === '#text' && 'value' in node) parts.push(node.value.replace(/\s+/g, ' '));
    if (!('tagName' in node)) continue;
    if (blocks.has(node.tagName)) {
      parts.push('\n');
      stack.push(null);
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  const text = parts
    .join('')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  if (!text) throw new Error('Empty page body');
  return text;
}
