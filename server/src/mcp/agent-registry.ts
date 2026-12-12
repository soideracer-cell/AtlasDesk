import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import {
  AgentGrant,
  AgentGrantsLimit,
  AgentGrantToken,
  Id,
  type AgentAccessResponse,
  type CreateAgentGrant,
} from '@atlasdesk/shared';
import { allowedZone } from './access-context.js';
import type { BoardState, CardSelection } from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, diskOperations, ReplacedFileSyncError } from '../storage/atomic-write.js';
import { BoardError } from '../storage/board-store.js';
import { checkedFile, hasCode } from '../storage/paths.js';

const file = 'agent-access.json';
const legacyFile = 'agent-legacy.json';
const LegacyPolicy = z.strictObject({ enabled: z.boolean() });
const StoredEntry = AgentGrant.extend({ digest: AgentGrantToken });
const Journal = z.strictObject({ boardId: Id, grants: z.array(StoredEntry).max(AgentGrantsLimit) });
type Journal = z.infer<typeof Journal> & { legacyEnabled: boolean };
type Session = AgentAccessResponse['connections'][number];

export interface AgentAccess {
  grant?: AgentGrant;
  cursorScope?: string;
  selection?: (board: BoardState) => string[];
  assertActive(): void;
}

function expired(grant: AgentGrant) {
  return grant.expiresAt !== null && Date.parse(grant.expiresAt) <= Date.now();
}

function fingerprint(token: Buffer) {
  return createHash('sha256').update(token).digest('hex');
}

function publicGrant(grant: z.infer<typeof StoredEntry>) {
  return AgentGrant.strip().parse(grant);
}

export class AgentRegistry {
  private readonly connections = new Map<string, Session>();
  private readonly shares = new Map<
    string,
    { id: string; selection: CardSelection; end: () => void }
  >();

  share(connection: string, id: string, board: BoardState, input: CardSelection, end: () => void) {
    const session = this.connections.get(connection);
    const grant = session?.grantId ? this.current(session.grantId) : undefined;
    if (!this.isConnected(connection) || board.boardId !== this.state.boardId)
      throw new BoardError('AGENT_ACCESS_DENIED', 'Connection unavailable');
    if (board.revision !== input.expectedRevision)
      throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', board.revision);
    const selected = new Set(input.nodeIds);
    const nodeIds = board.nodes
      .filter((node) => selected.has(node.id) && (!grant || allowedZone(grant, node.zoneId)))
      .map((node) => node.id);
    if (!nodeIds.length) throw new BoardError('AGENT_ACCESS_DENIED', 'No authorized selection');
    this.stopShare(connection);
    this.shares.set(connection, {
      id,
      selection: { expectedRevision: board.revision, nodeIds },
      end,
    });
    return nodeIds.length;
  }

  stopShare(connection: string, id?: string) {
    const share = this.shares.get(connection);
    if (share && (!id || id === share.id)) {
      this.shares.delete(connection);
      share.end();
    }
  }

  private legacyGeneration = 0;
  private writes = Promise.resolve<unknown>(undefined);

  private constructor(
    private readonly root: string,
    private state: Journal,
  ) {}

  static async open(root: string, boardId: string) {
    const legacyEnabled = await checkedFile(root, root, legacyFile)
      .then(async (path) => {
        if ((await stat(path)).size > 1024)
          throw new Error('Legacy Agent policy exceeds its limit');
        return LegacyPolicy.parse(JSON.parse(await readFile(path, 'utf8'))).enabled;
      })
      .catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
        return true;
      });
    try {
      const path = await checkedFile(root, root, file);
      if ((await stat(path)).size > 512 * 1024)
        throw new Error('Agent grant file exceeds its limit');
      const state = Journal.parse(JSON.parse(await readFile(path, 'utf8')));
      if (state.boardId !== boardId || state.grants.some((grant) => grant.boardId !== boardId))
        throw new Error('Agent grants belong to a different board');
      return new AgentRegistry(root, { ...state, legacyEnabled });
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return new AgentRegistry(root, { boardId, legacyEnabled, grants: [] });
    }
  }

  isConnected(id: string) {
    const session = this.connections.get(id);
    return (
      !!session &&
      (session.grantId === null ? this.state.legacyEnabled : !!this.current(session.grantId))
    );
  }

  list() {
    return {
      legacyEnabled: this.state.legacyEnabled,
      grants: this.state.grants.filter((grant) => !expired(grant)).map(publicGrant),
      connections: [...this.connections.values()].filter(({ id }) => this.isConnected(id)),
    };
  }

  private current(id: string) {
    return this.state.grants.find((grant) => grant.id === id && !expired(grant));
  }

  findToken(token: Buffer) {
    const digest = Buffer.from(fingerprint(token), 'hex');
    const stored = this.state.grants.find(
      (grant) => timingSafeEqual(Buffer.from(grant.digest, 'hex'), digest) && !expired(grant),
    );
    return stored && publicGrant(stored);
  }

  openConnection(toolSet: Session['toolSet'], grant?: AgentGrant) {
    const id = randomUUID();
    const generation = this.legacyGeneration;
    const access: AgentAccess = {
      grant,
      cursorScope: grant ? randomBytes(16).toString('hex') : undefined,
      selection: (board) => {
        const selection = this.shares.get(id)?.selection;
        if (
          !selection ||
          selection.expectedRevision !== board.revision ||
          board.boardId !== this.state.boardId
        )
          throw new BoardError(
            'AGENT_ACCESS_DENIED',
            'No current selection. Ask the user to share again.',
          );
        return selection.nodeIds;
      },
      assertActive: () => {
        if (
          grant
            ? !this.current(grant.id)
            : !this.state.legacyEnabled || this.legacyGeneration !== generation
        )
          throw new BoardError(
            'AGENT_ACCESS_DENIED',
            'Agent authorization has expired or been revoked',
          );
      },
    };
    access.assertActive();
    this.connections.set(id, {
      id,
      grantId: grant?.id ?? null,
      toolSet,
      connectedAt: new Date().toISOString(),
    });
    return {
      access,
      close: () => {
        this.stopShare(id);
        this.connections.delete(id);
      },
    };
  }

  issue({ minutes, ...scope }: CreateAgentGrant) {
    return this.write(async () => {
      const grants = this.state.grants.filter((grant) => !expired(grant));
      if (grants.length >= AgentGrantsLimit)
        throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Too many Agent grants');
      if (scope.zoneIds?.length === 0 && !scope.unassigned)
        throw new BoardError('VALIDATION_ERROR', 'Choose at least one zone or unassigned cards');
      const whole = scope.zoneIds === null && scope.unassigned;
      if (scope.targets.length && (scope.role !== 'manage' || !whole || !scope.content))
        throw new BoardError(
          'VALIDATION_ERROR',
          'Cross-board access requires full board and content access',
        );
      if (scope.files && (!scope.unassigned || (scope.role !== 'edit' && scope.role !== 'manage')))
        throw new BoardError(
          'VALIDATION_ERROR',
          'File import requires editing access and unassigned cards',
        );
      const grant = AgentGrant.parse({
        ...scope,
        id: randomUUID(),
        boardId: this.state.boardId,
        expiresAt: minutes === null ? null : new Date(Date.now() + minutes * 60_000).toISOString(),
      });
      const secret = randomBytes(32);
      await this.save({
        ...this.state,
        grants: [...grants, { ...grant, digest: fingerprint(secret) }],
      });
      return { grant, token: secret.toString('hex') };
    });
  }

  revoke(id: string) {
    return this.write(async () => {
      const grants = this.state.grants.filter((grant) => grant.id !== id);
      if (grants.length === this.state.grants.length)
        throw new BoardError('NOT_FOUND', 'Agent grant not found');
      await this.save({ ...this.state, grants });
      for (const [key, session] of this.connections)
        if (session.grantId === id) this.stopShare(key);
    });
  }

  setLegacy(enabled: boolean) {
    return this.write(async () => {
      try {
        await atomicWrite(
          await checkedFile(this.root, this.root, legacyFile, true),
          JSON.stringify({ enabled }),
          diskOperations,
        );
        this.state = { ...this.state, legacyEnabled: enabled };
      } catch (cause) {
        if (cause instanceof ReplacedFileSyncError)
          this.state = { ...this.state, legacyEnabled: false };
        throw new BoardError(
          'STORAGE_UNAVAILABLE',
          'Could not save legacy Agent policy',
          undefined,
          { cause },
        );
      }
      if (!enabled) {
        this.legacyGeneration++;
        for (const [id, connection] of this.connections) {
          if (connection.grantId === null) {
            this.stopShare(id);
            this.connections.delete(id);
          }
        }
      }
    });
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.writes.then(operation);
    this.writes = current.catch(() => undefined);
    return current;
  }

  private async save(state: Journal) {
    try {
      await atomicWrite(
        await checkedFile(this.root, this.root, file, true),
        JSON.stringify({ boardId: state.boardId, grants: state.grants }),
        diskOperations,
      );
      this.state = state;
    } catch (cause) {
      if (cause instanceof ReplacedFileSyncError)
        this.state = { ...state, legacyEnabled: false, grants: [] };
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not save Agent authorization', undefined, {
        cause,
      });
    }
  }
}
