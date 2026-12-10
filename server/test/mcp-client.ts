import { fileURLToPath } from 'node:url';
import {
  BoardSnapshot,
  MutationResult,
  type AgentSetup,
  type BatchArrangeRequest,
} from '@atlasdesk/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  type StdioServerParameters,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { ImportRequest } from '../src/mcp/import-request.js';

export async function callMcp(client: Client, name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 12_000 });
  if (!('content' in response) || !Array.isArray(response.content))
    throw new Error('Invalid MCP tool response');
  if (!response.isError) {
    const data = response.structuredContent;
    if (typeof data !== 'object' || data === null || Array.isArray(data))
      throw new Error('Expected structured MCP data');
    return { data: data as Record<string, unknown> };
  }
  const item = response.content[0];
  if (item?.type !== 'text') throw new Error('Expected a text MCP error');
  return {
    error: JSON.parse(item.text) as { code: string; message: string; currentRevision?: number },
  };
}

export function connectMcp(root: string) {
  const entry = fileURLToPath(new URL('../dist/mcp/main.js', import.meta.url));
  return launchMcp({ command: process.execPath, args: [entry, '--data-dir', root] });
}

class TestStdioTransport extends StdioClientTransport {
  constructor(
    options: StdioServerParameters,
    private readonly drop: (message: JSONRPCMessage) => boolean,
  ) {
    super(options);
  }

  override start() {
    const deliver = this.onmessage;
    this.onmessage = (message) => {
      if (!this.drop(message)) deliver?.(message);
    };
    return super.start();
  }
}

export async function launchMcp(
  { command, args }: Pick<AgentSetup, 'command' | 'args'>,
  drop?: (message: JSONRPCMessage) => boolean,
) {
  const client = new Client({ name: 'atlasdesk-test-client', version: '1.0.0' });
  const options = { command, args, stderr: 'inherit' as const };
  await client.connect(
    drop ? new TestStdioTransport(options, drop) : new StdioClientTransport(options),
    { timeout: 8000 },
  );
  return {
    client,
    close: () => client.close(),
    snapshot: async () => BoardSnapshot.parse((await callMcp(client, 'snapshot')).data),
    arrange: async (batch: BatchArrangeRequest) =>
      MutationResult.parse((await callMcp(client, 'batch_arrange', batch)).data),
    importItems: (request: ImportRequest) => callMcp(client, 'import_items', request),
  };
}
