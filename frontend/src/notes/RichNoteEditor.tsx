import { MAX_MARKDOWN_BYTES } from '@atlasdesk/shared';
import { CrepeBuilder } from '@milkdown/crepe/builder';
import { listItem } from '@milkdown/crepe/feature/list-item';
import { table } from '@milkdown/crepe/feature/table';
import '@milkdown/crepe/theme/common/list-item.css';
import '@milkdown/crepe/theme/common/prosemirror.css';
import '@milkdown/crepe/theme/common/table.css';
import { commandsCtx, editorViewCtx, editorViewOptionsCtx, parserCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import {
  createCodeBlockCommand,
  listItemSchema,
  linkSchema,
  wrapInBlockTypeCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark';
import { insertTableCommand } from '@milkdown/kit/preset/gfm';
import type { Node } from '@milkdown/kit/prose/model';
import { Plugin } from '@milkdown/kit/prose/state';
import { $prose } from '@milkdown/kit/utils';
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import { referenceQuery, type ReferencePrompt } from './ReferencePicker.js';
import { editableLink, markdownStructure } from './rich-markdown.js';

export type RichMarkdownReader = () => { markdown: string; safe: boolean };

const formats: { label: string; run: (ctx: Ctx) => void }[] = [
  { label: '段落', run: (ctx) => ctx.get(commandsCtx).call(wrapInHeadingCommand.key, 0) },
  { label: '一级标题', run: (ctx) => ctx.get(commandsCtx).call(wrapInHeadingCommand.key, 1) },
  { label: '二级标题', run: (ctx) => ctx.get(commandsCtx).call(wrapInHeadingCommand.key, 2) },
  { label: '无序列表', run: (ctx) => ctx.get(commandsCtx).call(wrapInBulletListCommand.key) },
  { label: '有序列表', run: (ctx) => ctx.get(commandsCtx).call(wrapInOrderedListCommand.key) },
  {
    label: '待办',
    run: (ctx) =>
      ctx.get(commandsCtx).call(wrapInBlockTypeCommand.key, {
        nodeType: listItemSchema.type(ctx),
        attrs: { checked: false },
      }),
  },
  {
    label: '表格',
    run: (ctx) => ctx.get(commandsCtx).call(insertTableCommand.key, { row: 2, col: 2 }),
  },
  { label: '代码块', run: (ctx) => ctx.get(commandsCtx).call(createCodeBlockCommand.key) },
];

const preserveSupportedContent = $prose(
  () =>
    new Plugin({
      filterTransaction(transaction) {
        if (!transaction.docChanged) return true;
        let safe = true;
        transaction.doc.descendants((node) => {
          if (
            node.type.name === 'image' ||
            node.type.name === 'html' ||
            node.marks.some((mark) => mark.type.name === 'link' && !editableLink(mark.attrs.href))
          ) {
            safe = false;
          }
          return safe;
        });
        return safe;
      },
    }),
);

function documentShape(doc: Node) {
  const blocks: Node[] = [];
  doc.forEach((block) => blocks.push(block));
  // The editor may append empty paragraphs to host the cursor after a block.
  while (blocks.at(-1)?.type.name === 'paragraph' && blocks.at(-1)?.content.size === 0)
    blocks.pop();
  return JSON.stringify(blocks, (_, value) => {
    // These attributes are generated for display and have no Markdown representation.
    if ((value?.type === 'heading' || value?.type === 'list_item') && value.attrs) {
      const attrs = { ...value.attrs };
      if (value.type === 'heading') delete attrs.id;
      else {
        delete attrs.label;
        delete attrs.listType;
        // Markdown has no loose spacing within a single-block list item.
        if (value.content?.length === 1) delete attrs.spread;
      }
      return { ...value, attrs };
    }
    return value;
  });
}

export default function RichNoteEditor({
  source,
  disabled,
  theme,
  readDraft,
  ask,
  change,
  fallback,
}: {
  source: string;
  disabled: boolean;
  theme: 'light' | 'dark' | 'warm';
  readDraft: RefObject<RichMarkdownReader | null>;
  ask: (prompt?: ReferencePrompt) => void;
  change: (markdown: string) => void;
  fallback: (message: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<CrepeBuilder | null>(null);
  const [ready, setReady] = useState(false);
  const reportPrompt = useEffectEvent(ask);
  const reportChange = useEffectEvent(change);
  const openSource = useEffectEvent(fallback);

  useEffect(() => {
    const root = host.current;
    if (!root) return;
    const input = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const sourceOnly = '这份便签含有无法可靠转换的格式，已打开原文，可继续编辑源码。';
    const structure =
      new TextEncoder().encode(source).length <= MAX_MARKDOWN_BYTES
        ? markdownStructure(input)
        : null;
    if (structure === null) {
      openSource(sourceOnly);
      return;
    }

    const mount = document.createElement('div');
    root.append(mount);
    const crepe = new CrepeBuilder({ root: mount, defaultValue: input })
      .addFeature(listItem)
      .addFeature(table);
    crepe.setReadonly(true);
    const picker = $prose(
      (ctx) =>
        new Plugin({
          view: () => ({
            update(view, previous) {
              const { doc, selection } = view.state;
              if (doc === previous.doc) return;
              const { $from, empty, from } = selection;
              const parent = $from.parent;
              const query =
                empty && !parent.type.spec.code && parent.isTextblock
                  ? referenceQuery(
                      parent.textBetween(
                        Math.max(0, $from.parentOffset - 184),
                        $from.parentOffset,
                        '',
                        '\uFFFC',
                      ),
                    )
                  : undefined;
              if (query === undefined) {
                reportPrompt();
                return;
              }
              reportPrompt({
                query,
                insert(href, description) {
                  if (view.isDestroyed || view.state.doc !== doc) return;
                  const mark = linkSchema.type(ctx).create({ href });
                  const schema = view.state.schema;
                  const tr = view.state.tr
                    .replaceWith(from - query.length - 4, from, schema.text(description, [mark]))
                    .setStoredMarks([]);
                  view.dispatch(tr.scrollIntoView());
                  view.focus();
                },
              });
            },
          }),
        }),
    );
    crepe.editor
      .use(picker)
      .use(preserveSupportedContent)
      .config((ctx) => {
        ctx.update(editorViewOptionsCtx, (options) => ({
          ...options,
          attributes: {
            role: 'textbox',
            'aria-label': 'Markdown 正文',
            'aria-multiline': 'true',
            spellcheck: 'false',
          },
          handleDOMEvents: {
            paste(view, event) {
              event.preventDefault();
              const plainText = event.clipboardData?.getData('text/plain');
              if (plainText) view.pasteText(plainText);
              return true;
            },
            drop(_view, event) {
              // Preserve the editor's own drag operations and block external HTML and files.
              if (
                !event.dataTransfer?.files.length &&
                !event.dataTransfer?.types.includes('text/html')
              )
                return false;
              event.preventDefault();
              return true;
            },
            click(_view, event) {
              if (event.target instanceof Element && event.target.closest('a'))
                event.preventDefault();
              return false;
            },
          },
        }));
      });

    let cancelled = false;
    let reader: RichMarkdownReader | undefined;
    crepe.on((listener) =>
      listener.markdownUpdated((_ctx, markdown) => {
        if (!cancelled && reader) reportChange(markdown);
      }),
    );
    const initialized = crepe.create();
    void initialized
      .then(() => {
        if (cancelled) return;
        if (structure !== markdownStructure(crepe.getMarkdown())) {
          openSource(sourceOnly);
          return;
        }
        reader = crepe.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const parse = ctx.get(parserCtx);
          const original = documentShape(view.state.doc);
          return () => {
            try {
              const current = documentShape(view.state.doc);
              if (current === original) return { markdown: source, safe: true };
              const markdown = crepe.getMarkdown();
              const rebuilt = parse(markdown);
              return { markdown, safe: rebuilt !== null && documentShape(rebuilt) === current };
            } catch {
              return { markdown: source, safe: false };
            }
          };
        });
        editor.current = crepe;
        readDraft.current = reader;
        reportChange(source);
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) openSource('正文编辑器加载失败，已打开原文，可继续编辑源码。');
      });

    return () => {
      cancelled = true;
      if (readDraft.current === reader) readDraft.current = null;
      if (editor.current === crepe) editor.current = null;
      mount.remove();
      void initialized.then(() => crepe.destroy()).catch(() => undefined);
    };
  }, [readDraft, source]);

  useEffect(() => {
    if (ready) editor.current?.setReadonly(disabled);
  }, [disabled, ready]);

  useEffect(() => {
    const dialog = host.current?.closest('dialog');
    if (ready && dialog?.querySelector('[data-view-mode="rich"]') === document.activeElement) {
      editor.current?.editor.action((ctx) => ctx.get(editorViewCtx).focus());
    }
  }, [ready]);

  return (
    <div className="note-rich-editor">
      <div className="note-rich-formats" role="group" aria-label="正文格式">
        {formats.map(({ label, run }) => (
          <button
            key={label}
            type="button"
            disabled={disabled || !ready}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() =>
              editor.current?.editor.action((ctx) => {
                run(ctx);
                ctx.get(editorViewCtx).focus();
              })
            }
          >
            {label}
          </button>
        ))}
      </div>
      {!ready && <p role="status">正在加载正文编辑器</p>}
      <div
        ref={host}
        inert={!ready}
        className="note-editor-preview note-rich-workspace"
        data-reading={theme}
      />
    </div>
  );
}
