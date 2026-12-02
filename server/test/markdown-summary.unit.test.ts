import { expect, it } from 'vitest';
import { summarizeMarkdown } from '../src/media/markdown-summary.js';

it('retains headings, nested list text, link labels, emphasis and inline code', () => {
  const markdown = [
    '# 便签 **标题**',
    '',
    '正文包含 *强调*和 `行内代码`。',
    '',
    '- 第一项 [查看资料](https://example.test/internal)',
    '  - 子项 [引用链接][reference]',
    '',
    '> 引用第一行  ',
    '> 引用第二行',
    '',
    '[reference]: https://example.test/reference',
  ].join('\n');
  expect(summarizeMarkdown(markdown)).toBe(
    '便签 标题 正文包含 强调和 行内代码。 第一项 查看资料 子项 引用链接 引用第一行 引用第二行',
  );
});

it('skips raw HTML blocks, fenced and indented code, and image labels and URLs', () => {
  const markdown = [
    '保留此行',
    '',
    '<div>不应出现的 HTML 文本</div>',
    '',
    '```txt',
    '不应出现的围栏代码',
    '```',
    '',
    '    不应出现的缩进代码',
    '',
    '![图片说明](https://example.test/image.png)',
    '',
    '继续保留',
  ].join('\n');
  expect(summarizeMarkdown(markdown)).toBe('保留此行 继续保留');
});

it('collapses whitespace and returns empty text for a blank or image-only note', () => {
  expect(summarizeMarkdown('中文  \n下一行\n\n尾行')).toBe('中文 下一行 尾行');
  expect(summarizeMarkdown('  \n\n')).toBe('');
  expect(summarizeMarkdown('![说明](https://example.test/i.png)')).toBe('');
});

it('truncates to 240 Unicode code points without splitting an emoji', () => {
  const prefix = '测'.repeat(239);
  expect(summarizeMarkdown(`${prefix}🗺️后续`)).toBe(`${prefix}🗺`);
});
