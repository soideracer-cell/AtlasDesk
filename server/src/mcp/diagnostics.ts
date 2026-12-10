import { createHmac, randomBytes } from 'node:crypto';
import type { AgentDiagnosticMetrics, AgentDiagnosticReport } from '@atlasdesk/shared';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { BoardStore } from '../storage/board-store.js';

const retention = 32;
const maxPending = 128;
const retryWindowMs = 60_000;

type Metrics = Omit<AgentDiagnosticMetrics, 'operation'>;
type Connection = {
  id: number;
  active: boolean;
  operations: Map<string, Metrics>;
};
type Request = {
  metrics: Metrics;
  started: number;
  fingerprint?: string;
};

class Diagnostics {
  private nextId = 0;
  private generation = 0;
  private readonly connections = new Map<number, Connection>();

  open(knownTools: ReadonlySet<string>) {
    const connection: Connection = { id: ++this.nextId, active: true, operations: new Map() };
    this.connections.set(connection.id, connection);
    const key = randomBytes(32);
    const pending = new Map<RequestId, Request>();
    const recent = new Map<string, { at: number; error: boolean }>();
    let generation = this.generation;

    const sync = () => {
      if (generation === this.generation) return;
      generation = this.generation;
      pending.clear();
      recent.clear();
    };
    const finish = (request: Request, responseBytes: number, error: boolean) => {
      const { metrics, fingerprint, started } = request;
      const now = performance.now();
      metrics.elapsedMs += now - started;
      metrics.responseBytes += responseBytes;
      metrics.maxResponseBytes = Math.max(metrics.maxResponseBytes, responseBytes);
      if (error) metrics.errors++;
      if (!fingerprint) return;
      recent.delete(fingerprint);
      if (recent.size >= maxPending) recent.delete(recent.keys().next().value!);
      recent.set(fingerprint, { at: now, error });
    };

    return {
      receive: (message: JSONRPCMessage) => {
        sync();
        if (!('method' in message) || !('id' in message)) return;
        const { method, params } = message;
        const name = typeof params?.name === 'string' ? params.name : '';
        const tool = method === 'tools/call' && knownTools.has(name) ? name : undefined;
        const operation =
          tool ??
          (method === 'initialize' || method === 'tools/list' || method === 'ping'
            ? method
            : method === 'tools/call'
              ? 'unknown_tool'
              : 'other_request');
        const args = params?.arguments as Record<string, unknown> | undefined;
        let metrics = connection.operations.get(operation);
        if (!metrics) {
          metrics = {
            calls: 0,
            errors: 0,
            requestBytes: 0,
            responseBytes: 0,
            maxResponseBytes: 0,
            elapsedMs: 0,
            fullSnapshots: 0,
            retries: 0,
            repeats: 0,
            internalRetries: 0,
          };
          connection.operations.set(operation, metrics);
        }
        const started = performance.now();
        metrics.calls++;
        metrics.requestBytes += Buffer.byteLength(JSON.stringify(message));
        if (
          tool === 'snapshot' &&
          args?.zoneIds === undefined &&
          args?.limit === undefined &&
          args?.cursor === undefined
        )
          metrics.fullSnapshots++;
        const fingerprint = tool
          ? createHmac('sha256', key)
              .update(JSON.stringify([tool, args ?? {}]))
              .digest('base64url')
          : undefined;
        if (fingerprint) {
          const previous = recent.get(fingerprint);
          if (previous && started - previous.at <= retryWindowMs) {
            if (previous.error) metrics.retries++;
            else metrics.repeats++;
          }
        }
        if (pending.size >= maxPending) {
          const oldest = pending.entries().next().value!;
          pending.delete(oldest[0]);
          finish(oldest[1], 0, true);
        }
        pending.set(message.id, { metrics, started, fingerprint });
      },
      send: (message: JSONRPCMessage) => {
        sync();
        if (!('id' in message) || 'method' in message || message.id === undefined) return;
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        finish(
          request,
          Buffer.byteLength(JSON.stringify(message)),
          'error' in message || message.result.isError === true,
        );
      },
      internalRetry: (id: RequestId) => {
        sync();
        const request = pending.get(id);
        if (request) request.metrics.internalRetries++;
      },
      close: () => {
        sync();
        for (const request of pending.values()) finish(request, 0, true);
        pending.clear();
        recent.clear();
        connection.active = false;
        const closed = [...this.connections.values()].filter(({ active }) => !active);
        for (const { id } of closed.slice(0, Math.max(0, closed.length - retention)))
          this.connections.delete(id);
      },
    };
  }

  report(): AgentDiagnosticReport {
    return {
      version: 1,
      byteScope: 'json-rpc-utf8-without-newline',
      connections: [...this.connections.values()]
        .filter(({ operations }) => operations.size)
        .map(({ id, active, operations }) => ({
          id,
          active,
          operations: [...operations.entries()].map(([operation, metrics]) => ({
            operation,
            ...metrics,
            elapsedMs: Math.round(metrics.elapsedMs * 100) / 100,
          })),
        })),
    };
  }

  clear() {
    this.generation++;
    for (const [id, connection] of this.connections) {
      if (connection.active) connection.operations.clear();
      else this.connections.delete(id);
    }
  }
}

const byBoard = new WeakMap<BoardStore, Diagnostics>();

export function diagnosticsFor(store: BoardStore) {
  let diagnostics = byBoard.get(store);
  if (!diagnostics) {
    diagnostics = new Diagnostics();
    byBoard.set(store, diagnostics);
  }
  return diagnostics;
}
