import { fileURLToPath } from 'node:url';
import {
  BoardSnapshot,
  MutationResult,
  type AgentSetup,
  type BatchArrangeRequest,
} from '@atlasdesk/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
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

export async function launchMcp({ command, args }: Pick<AgentSetup, 'command' | 'args'>) {
  const client = new Client({ name: 'atlasdesk-test-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command,
      args,
      stderr: 'inherit',
    }),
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
