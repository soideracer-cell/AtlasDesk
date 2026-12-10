import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { BoardState } from '@atlasdesk/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { description, noteText } from './fixture.js';
import { type Blocker } from './regression.js';

export const tokenizer = {
  package: 'js-tiktoken@1.0.21',
  encoding: 'o200k_base',
  sha256: 'de7eb511338b0e23589a3cae2dceb8dd66c2a9fd70dbf7ea778fd9df9f175d45',
};
assert.equal(createHash('sha256').update(JSON.stringify(ranks)).digest('hex'), tokenizer.sha256);
const encoding = new Tiktoken(ranks);
export const measure = (text: string) => ({
  bytes: Buffer.byteLength(text),
  tokens: encoding.encode(text, [], []).length,
});
export const jsonMeasure = (value: unknown) => measure(JSON.stringify(value));

type Args = Record<string, unknown>;
type Data = {
  revision: number;
  items: ({ id?: string; a?: string; b?: string; op?: string } & Record<string, unknown>)[];
  nextCursor: string | null;
} & Record<string, unknown>;
type Quantity = ReturnType<typeof measure>;
const sum = (parts: readonly Quantity[]) =>
  parts.reduce((a, b) => ({ bytes: a.bytes + b.bytes, tokens: a.tokens + b.tokens }), {
    bytes: 0,
    tokens: 0,
  });

export async function discovery(client: Client) {
  const lists = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    lists.push(page);
    cursor = page.nextCursor;
  } while (cursor);
  const tools = lists.flatMap((page) => page.tools);
  const addedIn046 = new Set([
    'find_free_space',
    'create_zone',
    'move_zone',
    'arrange_board',
    'check_overlap',
    'changes_since',
  ]);
  const legacyTools = tools.filter(({ name }) => !addedIn046.has(name));
  const catalog = (listed: typeof tools) => ({
    list: jsonMeasure({ tools: listed }),
    names: sum(listed.map(({ name }) => measure(name))),
    descriptions: sum(listed.map(({ description }) => measure(description ?? ''))),
    schemas: sum(listed.map(({ inputSchema }) => jsonMeasure(inputSchema))),
    tools: listed.map(({ name }) => name).sort(),
  });
  return {
    ...catalog(tools),
    list: sum(lists.map(jsonMeasure)),
    common: catalog(legacyTools),
    instructions: measure(client.getInstructions() ?? ''),
  };
}

export function readResult(
  name: string,
  args: Args,
  result: CallToolResult,
  compact: boolean,
  denial = false,
) {
  const text = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : []));
  const binaries = result.content.filter((part) => part.type === 'image' || part.type === 'audio');
  const withoutBinary = JSON.stringify({
    ...result,
    content: result.content.map((part) =>
      part.type === 'image' || part.type === 'audio' ? { ...part, data: '' } : part,
    ),
  });
  let data: Data | undefined;
  if (text.length === 1) {
    try {
      const value = JSON.parse(text[0]!) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) data = value as Data;
    } catch {
      // SDK validation errors can be plain text.
    }
  }
  const diagnosticText = text.join('\n') + JSON.stringify(result.structuredContent ?? {});
  const list = name === 'search' || name === 'list';
  const isPage = list || name === 'check_overlap' || name === 'changes_since';
  const defaultLimit = args.compact ? 10 : name === 'list' ? 50 : 20;
  const itemCount = data?.items?.length ?? 0;
  const issues: Blocker[] = [];
  if (compact && (text.length !== 1 || result.structuredContent !== undefined))
    issues.push('duplicate-data');
  if (isPage && (itemCount > (Number(args.limit) || defaultLimit) || (args.countOnly && itemCount)))
    issues.push('unbounded-page');
  if (
    list &&
    !denial &&
    ((!JSON.stringify(args.fields ?? []).includes('description') &&
      diagnosticText.includes(description)) ||
      (!JSON.stringify(args.fields ?? []).includes('favicon') &&
        diagnosticText.includes('"favicon"')) ||
      diagnosticText.includes('Synthetic note'))
  )
    issues.push('unrelated-metadata');
  if (
    denial &&
    (!result.isError ||
      diagnosticText.includes('PRIVATE_INBOX_PATH') ||
      diagnosticText.includes('example.invalid') ||
      diagnosticText.includes('FIXTURE_DESCRIPTION') ||
      diagnosticText.includes(noteText.slice(0, 30)))
  )
    issues.push('denial-leak');
  return {
    data,
    issues,
    usage: {
      name,
      error: result.isError === true,
      request: jsonMeasure({ name, arguments: args }),
      body: sum(
        text.length
          ? text.map(measure)
          : result.structuredContent
            ? [jsonMeasure(result.structuredContent)]
            : [],
      ),
      response: {
        bytes: Buffer.byteLength(JSON.stringify(result)),
        tokens: measure(withoutBinary).tokens,
      },
      images: binaries.filter(({ type }) => type === 'image').length,
      ...(binaries.some(({ type }) => type === 'image') &&
        data && {
          imageDimensions: [data.width, data.height],
        }),
      binaryBytes: binaries.reduce(
        (total, part) => total + Buffer.byteLength(part.data, 'base64'),
        0,
      ),
      duplicateRepresentation: text.length > 0 && result.structuredContent !== undefined,
    },
  };
}

export function readsWholeBoard(
  snapshotCalls: number,
  listedIds: ReadonlySet<string>,
  board: BoardState,
) {
  return (
    snapshotCalls > 0 ||
    (board.nodes.length > 0 && board.nodes.every(({ id }) => listedIds.has(id)))
  );
}

export class Trace {
  readonly events: (ReturnType<typeof readResult>['usage'] & { clientTimeout?: boolean })[] = [];
  readonly issues = new Set<Blocker>();
  private snapshotCalls = 0;
  private readonly listedIds = new Set<string>();
  constructor(
    private readonly client: Client,
    private readonly board: BoardState,
    private readonly daily: boolean,
  ) {}

  async call(
    name: string,
    args: Args = {},
    options: { compact?: boolean; error?: boolean; denial?: boolean } = {},
  ) {
    const response = await this.client.callTool({ name, arguments: args }, undefined, {
      timeout: 30_000,
    });
    assert('content' in response);
    return this.record(name, args, response as CallToolResult, options);
  }

  record(
    name: string,
    args: Args,
    response: CallToolResult,
    options: {
      compact?: boolean;
      error?: boolean;
      denial?: boolean;
      timedOut?: boolean;
    } = {},
  ) {
    const { data, issues, usage } = readResult(
      name,
      args,
      response,
      !!options.compact,
      options.denial,
    );
    this.events.push({ ...usage, ...(options.timedOut && { clientTimeout: true }) });
    for (const issue of issues) this.issues.add(issue);
    if (name === 'snapshot') this.snapshotCalls++;
    if (name === 'list' || name === 'search') {
      for (const { id } of data?.items ?? []) if (id) this.listedIds.add(id);
    }
    if (name === 'get' && typeof data?.id === 'string') this.listedIds.add(data.id);
    assert.equal(usage.error, options.error ?? false, `Unexpected status for ${name}`);
    return data ?? (response.structuredContent as Data | undefined);
  }

  report() {
    if (this.daily && readsWholeBoard(this.snapshotCalls, this.listedIds, this.board))
      this.issues.add('full-board-read');
    return {
      calls: this.events.length,
      snapshots: this.snapshotCalls,
      errors: this.events.filter(({ error, clientTimeout }) => error || clientTimeout).length,
      body: sum(this.events.map(({ body }) => body)),
      request: sum(this.events.map(({ request }) => request)),
      response: sum(this.events.map(({ response }) => response)),
      tools: this.events,
      blockers: [...this.issues].sort(),
    };
  }
}
