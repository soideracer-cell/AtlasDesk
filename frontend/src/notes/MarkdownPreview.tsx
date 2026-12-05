import { memo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const components: Components = {
  a: ({ href, children, title }) =>
    href ? (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
};
const remarkPlugins = [remarkGfm];

function webUrl(value: string) {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    return new URL(value).href;
  } catch {
    return undefined;
  }
}

export const MarkdownPreview = memo(function MarkdownPreview({
  text,
  theme,
}: {
  text: string;
  theme?: 'light' | 'dark' | 'warm';
}) {
  return (
    <div className="markdown-preview" data-theme={theme}>
      <Markdown
        skipHtml
        disallowedElements={['img']}
        urlTransform={webUrl}
        components={components}
        remarkPlugins={remarkPlugins}
      >
        {text}
      </Markdown>
    </div>
  );
});
