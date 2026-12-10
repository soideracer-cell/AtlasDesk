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

  list() {
    return {
      legacyEnabled: this.state.legacyEnabled,
      grants: this.state.grants.filter((grant) => !expired(grant)).map(publicGrant),
      connections: [...this.connections.values()].filter((session) =>
        session.grantId === null ? this.state.legacyEnabled : !!this.current(session.grantId),
      ),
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
          if (connection.grantId === null) this.connections.delete(id);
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
