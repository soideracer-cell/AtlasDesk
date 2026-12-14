import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import {
  AgentGrant,
  AgentGrantsLimit,
  AgentGrantToken,
  Id,
  CardSelection,
  ShareName,
  type AgentAccessResponse,
  type CreateAgentGrant,
} from '@atlasdesk/shared';
import { allowedZone } from './access-context.js';
import type { BoardState } from '@atlasdesk/shared';
import { z } from 'zod';
import {
  atomicWrite,
  diskOperations,
  ReplacedFileSyncError,
  type DiskOperations,
} from '../storage/atomic-write.js';
import { BoardError } from '../storage/board-store.js';
import { checkedFile, hasCode } from '../storage/paths.js';

const file = 'agent-access.json';
const legacyFile = 'agent-legacy.json';
const LegacyPolicy = z.strictObject({ enabled: z.boolean() });
const StoredEntry = AgentGrant.extend({ digest: AgentGrantToken });
const maxJournalBytes = 512 * 1024;
const maxShares = 128;
const SavedShare = ShareName.extend({
  id: Id,
  grantId: Id,
  nodeIds: CardSelection.shape.nodeIds,
});
type SavedShare = z.infer<typeof SavedShare>;
const Journal = z.strictObject({
  boardId: Id,
  grants: z.array(StoredEntry).max(AgentGrantsLimit),
  shares: z.array(SavedShare).max(maxShares).default([]),
});
type Journal = z.infer<typeof Journal> & { legacyEnabled: boolean };
type Session = AgentAccessResponse['connections'][number];

export interface AgentAccess {
  connectionId?: string;
  grant?: AgentGrant;
  cursorScope?: string;
  shareGeneration?: (key: string) => string | undefined;
  batchShare?: (
    board: BoardState,
    id: string,
  ) => { nodeIds: string[]; initial: number; generation: string };
  selection?: (board: BoardState, selector: true | string) => Record<string, unknown>;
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
    {
      generation: string;
      connection: string;
      name: string;
      nodeIds: string[];
      end: () => void;
    }
  >();

  share(
    connection: string,
    id: string,
    board: BoardState,
    input: CardSelection,
    end: () => void,
    name = '共享选区',
  ) {
    if (this.shares.has(id) || this.state.shares.some((s) => s.id === id))
      throw new BoardError('ID_EXISTS', 'Share already exists');
    if (board.revision !== input.expectedRevision)
      throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', board.revision);
    const nodeIds = this.available(connection, board, input.nodeIds);
    if (!nodeIds.length) throw new BoardError('AGENT_ACCESS_DENIED', 'No authorized selection');
    this.shares.set(id, { generation: randomUUID(), connection, name, nodeIds, end });
    return nodeIds;
  }

  private available(connection: string, board: BoardState, ids: string[]) {
    if (!this.isConnected(connection) || board.boardId !== this.state.boardId)
      throw new BoardError('AGENT_ACCESS_DENIED', 'Connection unavailable');
    const grantId = this.connections.get(connection)?.grantId;
    const grant = grantId ? this.current(grantId) : undefined;
    if (grantId && !grant) throw new BoardError('AGENT_ACCESS_DENIED', 'Grant unavailable');
    return this.visibleIds(board, ids, grant);
  }

  private visibleIds(board: BoardState, ids: string[], grant?: AgentGrant) {
    if (board.boardId !== this.state.boardId)
      throw new BoardError('AGENT_ACCESS_DENIED', 'Selection belongs to another board');
    const visible = new Set(
      board.nodes.filter((node) => !grant || allowedZone(grant, node.zoneId)).map(({ id }) => id),
    );
    return [...new Set(ids)].filter((id) => visible.has(id));
  }

  get hasPersistentShares() {
    return this.state.shares.some((share) => !!this.current(share.grantId));
  }

  private savedShare(id: string) {
    const share = this.state.shares.find((entry) => entry.id === id);
    return share && this.current(share.grantId) ? share : undefined;
  }

  private ownedShare(connection: string, id: string) {
    if (!this.isConnected(connection)) return;
    const temporary = this.shares.get(id);
    if (temporary?.connection === connection) return temporary;
    const saved = this.savedShare(id);
    if (saved && saved.grantId === this.connections.get(connection)?.grantId)
      return { ...saved, generation: saved.id };
  }

  private requireSavedShare(id: string) {
    const share = this.savedShare(id);
    if (!share) throw new BoardError('NOT_FOUND', 'Share unavailable');
    return share;
  }

  persistentCards(id: string, board: BoardState) {
    const share = this.requireSavedShare(id);
    return this.visibleIds(board, share.nodeIds, this.current(share.grantId));
  }

  persistentShares(board: BoardState) {
    return this.state.shares.flatMap(({ id, grantId, name, nodeIds }) => {
      const grant = this.current(grantId);
      return grant
        ? [
            {
              id,
              name,
              grantId,
              label: grant.label,
              expiresAt: grant.expiresAt,
              online: [...this.connections.values()].some((session) => session.grantId === grantId),
              available: this.visibleIds(board, nodeIds, grant).length,
              initial: nodeIds.length,
            },
          ]
        : [];
    });
  }

  createPersistentShare(grantId: string, board: BoardState, input: CardSelection, name: string) {
    return this.write(async () => {
      const grant = this.current(grantId);
      if (!grant) throw new BoardError('AGENT_ACCESS_DENIED', 'Grant unavailable');
      if (board.revision !== input.expectedRevision)
        throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', board.revision);
      const nodeIds = this.visibleIds(board, input.nodeIds, grant);
      if (!nodeIds.length) throw new BoardError('AGENT_ACCESS_DENIED', 'No authorized selection');
      const shares = this.state.shares.filter((entry) => !!this.current(entry.grantId));
      if (shares.length >= maxShares)
        throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Too many active shares on this board');
      const id = randomUUID();
      await this.save({
        ...this.state,
        shares: [...shares, SavedShare.parse({ id, grantId, name, nodeIds })],
      });
      return { id, nodeIds };
    });
  }

  renamePersistentShare(id: string, name: string) {
    return this.write(async () => {
      this.requireSavedShare(id);
      await this.save({
        ...this.state,
        shares: this.state.shares.map((share) => (share.id === id ? { ...share, name } : share)),
      });
    });
  }

  stopPersistentShare(id: string) {
    return this.write(async () => {
      const shares = this.state.shares.filter((share) => share.id !== id);
      if (shares.length !== this.state.shares.length) await this.save({ ...this.state, shares });
    });
  }

  shareCards(connection: string, id: string, board: BoardState) {
    const share = this.ownedShare(connection, id);
    if (!share)
      throw new BoardError(
        'AGENT_ACCESS_DENIED',
        'Selection unavailable. Ask the user to share again.',
      );
    return this.available(connection, board, share.nodeIds);
  }

  renameShare(connection: string, id: string, name: string) {
    const share = this.shares.get(id);
    if (!share || share.connection !== connection || !this.isConnected(connection))
      throw new BoardError('AGENT_ACCESS_DENIED', 'Share unavailable');
    share.name = name;
  }

  stopShare(connection: string, id?: string) {
    for (const [key, share] of this.shares) {
      if (share.connection !== connection || (id && key !== id)) continue;
      this.shares.delete(key);
      share.end();
    }
  }

  stopPersistentShares() {
    return this.write(async () => {
      if (this.state.shares.length) await this.save({ ...this.state, shares: [] });
    });
  }

  private readSelection(connection: string, board: BoardState, selector: true | string) {
    if (!this.isConnected(connection))
      throw new BoardError('AGENT_ACCESS_DENIED', 'Connection unavailable');
    const grantId = this.connections.get(connection)?.grantId;
    const owned = [
      ...this.state.shares
        .filter((share) => share.grantId === grantId)
        .map((share) => [share.id, share] as const),
      ...[...this.shares].filter(([, share]) => share.connection === connection),
    ];
    if (selector === 'list' || (selector === true && owned.length > 1)) {
      return {
        shares: owned.map(([id, share]) => ({
          id,
          name: share.name,
          count: this.shareCards(connection, id, board).length,
        })),
        choose: 'Use selection:<id>',
      };
    }
    const id = selector === true ? owned[0]?.[0] : selector;
    const nodeIds = this.shareCards(connection, id ?? '', board);
    const initial = this.ownedShare(connection, id!)!.nodeIds.length;
    return {
      revision: board.revision,
      nodeIds,
      ...(initial !== nodeIds.length && { available: nodeIds.length, initial }),
    };
  }

  private legacyGeneration = 0;
  private storageUncertain = false;
  private writes = Promise.resolve<unknown>(undefined);

  private constructor(
    private readonly root: string,
    private state: Journal,
    private readonly disk: DiskOperations,
  ) {}

  static async open(root: string, boardId: string, disk = diskOperations) {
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
      if ((await stat(path)).size > maxJournalBytes)
        throw new Error('Agent grant file exceeds its limit');
      const state = Journal.parse(JSON.parse(await readFile(path, 'utf8')));
      if (state.boardId !== boardId || state.grants.some((grant) => grant.boardId !== boardId))
        throw new Error('Agent grants belong to a different board');
      const grants = new Set(state.grants.map(({ id }) => id));
      if (
        grants.size !== state.grants.length ||
        new Set(state.shares.map(({ id }) => id)).size !== state.shares.length ||
        state.shares.some(({ grantId }) => !grants.has(grantId))
      )
        throw new Error('Invalid stored Agent share ownership');
      return new AgentRegistry(root, { ...state, legacyEnabled }, disk);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      return new AgentRegistry(root, { boardId, legacyEnabled, grants: [], shares: [] }, disk);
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
    return this.storageUncertain
      ? undefined
      : this.state.grants.find((grant) => grant.id === id && !expired(grant));
  }

  findToken(token: Buffer) {
    if (this.storageUncertain) return;
    const digest = Buffer.from(fingerprint(token), 'hex');
    const stored = this.state.grants.find(
      (grant) => timingSafeEqual(Buffer.from(grant.digest, 'hex'), digest) && !expired(grant),
    );
    return stored && publicGrant(stored);
  }

  openConnection(toolSet: Session['toolSet'], grant?: AgentGrant) {
    const id = randomUUID();
    const generation = this.legacyGeneration;
    let closed = false;
    const access: AgentAccess = {
      connectionId: id,
      grant,
      cursorScope: grant ? randomBytes(16).toString('hex') : undefined,
      batchShare: (board, key) => {
        const nodeIds = this.shareCards(id, key, board);
        const share = this.ownedShare(id, key)!;
        return { nodeIds, initial: share.nodeIds.length, generation: share.generation };
      },
      shareGeneration: (key) => this.ownedShare(id, key)?.generation,
      selection: (board, selector) => this.readSelection(id, board, selector),
      assertActive: () => {
        if (
          closed ||
          (grant
            ? !this.current(grant.id)
            : !this.state.legacyEnabled || this.legacyGeneration !== generation)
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
        closed = true;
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
        shares: this.state.shares.filter((share) => grants.some(({ id }) => id === share.grantId)),
      });
      return { grant, token: secret.toString('hex') };
    });
  }

  revoke(id: string) {
    return this.write(async () => {
      const grants = this.state.grants.filter((grant) => grant.id !== id);
      if (grants.length === this.state.grants.length)
        throw new BoardError('NOT_FOUND', 'Agent grant not found');
      await this.save({
        ...this.state,
        grants,
        shares: this.state.shares.filter((share) => share.grantId !== id),
      });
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
    const current = this.writes.then(() => {
      if (this.storageUncertain)
        throw new BoardError(
          'STORAGE_UNAVAILABLE',
          'Restart AtlasDesk to reload Agent authorizations',
        );
      return operation();
    });
    this.writes = current.catch(() => undefined);
    return current;
  }

  private async save(state: Journal) {
    const { boardId, grants, shares } = state;
    Journal.parse({ boardId, grants, shares });
    // Keep the old on-disk shape when there is nothing to persist beyond grants.
    const encoded = JSON.stringify({ boardId, grants, ...(shares.length > 0 && { shares }) });
    if (Buffer.byteLength(encoded) > maxJournalBytes)
      throw new BoardError(
        'BOARD_LIMIT_EXCEEDED',
        'Agent authorizations and shares exceed storage limit',
      );
    try {
      await atomicWrite(await checkedFile(this.root, this.root, file, true), encoded, this.disk);
      this.state = state;
    } catch (cause) {
      if (cause instanceof ReplacedFileSyncError) {
        this.storageUncertain = true;
        this.state = { ...this.state, legacyEnabled: false, grants: [], shares: [] };
      }
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not save Agent authorization', undefined, {
        cause,
      });
    }
  }
}
