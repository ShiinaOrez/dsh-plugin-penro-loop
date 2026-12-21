/**
 * PenroArchiveStore: manages lossless line-indexed archives (A_t),
 * multi-level provenance directories & paginated catalogs (G_t),
 * offloaded tool outputs, version checkpoints, fork inheritance,
 * and per-session serialized mutations over `ctx.storageDomain`.
 */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import type { ArchiveLineRecord, DirectorySpanEntry, OffloadRecord, PolicyNode, ProvenanceRecord, SessionCostLedger, VersionCheckpoint } from '../types.js';
import type { PolicyControllerSnapshot } from '../policy/controller.js';
import { type PenroDomain, type SessionMetaRecord } from './domain.js';
export declare function emptyLedger(): SessionCostLedger;
export interface ReadArchiveResult {
    readonly target: string;
    readonly totalLines: number;
    readonly startLine: number;
    readonly endLine: number;
    readonly nextStartLine?: number;
    /** When a single oversized line is clipped mid-line to fit `maxTokens`, continuation offset on `startLine`. */
    readonly nextCharOffset?: number;
    readonly truncated: boolean;
    readonly outOfRange: boolean;
    readonly tokenCount: number;
    readonly content: string;
}
export declare class PenroArchiveStore {
    private readonly domain;
    /** Per-session FIFO promise chain preventing concurrent read-modify-write lost updates. */
    private readonly sessionLocks;
    constructor(domain: PenroDomain);
    /**
     * Serialize all read-modify-write mutations for a single `sessionId`.
     * Guarantees no overlapping async callers can overwrite each other's updates
     * or allocate duplicate node/offload IDs.
     */
    withSessionLock<T>(sessionId: SessionId | string, fn: () => Promise<T>): Promise<T>;
    /** Wait until all queued metadata writes for `sessionId` settle. */
    drainSession(sessionId: SessionId | string): Promise<void>;
    /** Wait until all queued metadata writes across all sessions settle. */
    drainAll(): Promise<void>;
    /**
     * Atomically read the freshest `SessionMetaRecord`, apply `updater`, and persist it
     * under the session's serialized write lock.
     */
    mutateMeta<T = SessionMetaRecord>(sessionId: SessionId | string, updater: (meta: SessionMetaRecord) => Promise<{
        readonly meta: SessionMetaRecord;
        readonly result: T;
    }> | {
        readonly meta: SessionMetaRecord;
        readonly result: T;
    }): Promise<T>;
    /**
     * Read a session's metadata record, verifying embedded `sessionId` ownership
     * to prevent any cross-session key aliasing. Falls back to legacy `s_<escaped>`
     * keys ONLY when embedded `sessionId === sid` matches verbatim.
     */
    getExistingMeta(sessionId: SessionId | string): SessionMetaRecord | undefined;
    getOrCreateMeta(sessionId: SessionId | string): SessionMetaRecord;
    saveMeta(meta: SessionMetaRecord): Promise<void>;
    /**
     * Initialize a seeded/forked child session and reconcile persistence skew against the durable DSH log:
     * - Reconciles `pendingCommitIntent` when JSONL committed ahead of metadata persistence
     * - Prunes stale seq/archive/provenance/checkpoint/offload entries beyond `currentLogLength` when
     *   metadata is ahead of a truncated/rolled-back JSONL log
     * - Copies authorized parent archive chunks, provenance, catalogs, checkpoints, and cut-filtered offloads
     * - For ordinary seeded forks lacking `parentSessionId`, advances `nextHistoryLine` strictly past all
     *   inherited `history.txt` directory references and marks `inheritedUnlinkedLinesUpTo` fail-closed
     * - Advances `nextNodeId` strictly past EVERY observed/inherited node ID
     */
    initializeOrReconcileSession(params: {
        readonly sessionId: SessionId | string;
        readonly parentSessionId?: string;
        readonly isSeeded?: boolean;
        readonly inheritedEventCount: number;
        readonly observedNodeIds: readonly string[];
        readonly currentLogLength?: number;
        readonly allEvents?: readonly SessionEvent[];
        readonly readEvents?: () => Promise<readonly SessionEvent[]>;
        readonly getLiveLogLength?: () => number;
    }): Promise<SessionMetaRecord>;
    /**
     * Internal reconciliation body executed while ALREADY holding `withSessionLock(sessionId)`.
     * Callers that capture a live session snapshot under `withSessionLock` call this directly
     * so snapshot capture and metadata reconciliation share the exact same critical section.
     */
    reconcileSessionUnlocked(params: {
        readonly sessionId: SessionId | string;
        readonly parentSessionId?: string;
        readonly isSeeded?: boolean;
        readonly inheritedEventCount: number;
        readonly observedNodeIds: readonly string[];
        readonly currentLogLength?: number;
        readonly allEvents?: readonly SessionEvent[];
        readonly readEvents?: () => Promise<readonly SessionEvent[]>;
        readonly getLiveLogLength?: () => number;
    }): Promise<SessionMetaRecord>;
    /** Allocate a fresh monotonic node ID (`r000001` or `x000001`). */
    allocateNodeId(meta: SessionMetaRecord, prefix: 'r' | 'x'): {
        readonly id: string;
        readonly meta: SessionMetaRecord;
    };
    /** Ensure every raw atomic group anchored at `startSeq` has a stable `rXXXXXX` ID. */
    ensureRawNodeId(meta: SessionMetaRecord, startSeq: number): {
        readonly id: string;
        readonly meta: SessionMetaRecord;
        readonly allocated: boolean;
    };
    /**
     * Append a complete node verbatim to the line-indexed archive (`history.txt` equivalent)
     * if not already archived with identical contentHash & surfaceSeqs.
     * When `dryRun` is true, computes exact line allocation in memory without publishing to storage.
     */
    archiveNode(meta: SessionMetaRecord, node: PolicyNode, rawMessagesJson?: string, options?: {
        readonly dryRun?: boolean;
    }): Promise<{
        readonly record: ArchiveLineRecord;
        readonly meta: SessionMetaRecord;
    }>;
    /**
     * Build `<penro_directory>` entries covering replaced & transferred deleted nodes:
     * - Archives ALL nodes (including raw nodes, summaries, and corrections) verbatim in canonical order
     * - Inherits prior directory entries when folding existing summaries (and keeps a verbatim
     *   pointer for summaries/corrections that have empty directory entries!)
     * - Flushes raw directory batches whenever archive lines are non-contiguous (`startLine !== prev.endLine + 1`),
     *   making reversed spans like `history.txt:5-4` impossible.
     * - Paginates into `catalog/<summaryId>.md` when inline directory exceeds 800 tokens.
     */
    buildDirectoryAndCatalog(params: {
        readonly meta: SessionMetaRecord;
        readonly summaryNodeId: string;
        readonly replacedNodes: readonly PolicyNode[];
        readonly extraDeletedNodes?: readonly PolicyNode[];
        readonly rawJsonByNodeId?: ReadonlyMap<string, string>;
        readonly dryRun?: boolean;
    }): Promise<{
        readonly meta: SessionMetaRecord;
        readonly entries: DirectorySpanEntry[];
        readonly catalogId?: string;
        readonly inlineDirectoryBlock: string;
        readonly directoryTokens: number;
    }>;
    /** Record a newly created summary/correction provenance record and version checkpoint. */
    recordProvenance(meta: SessionMetaRecord, record: ProvenanceRecord, checkpoint?: Omit<VersionCheckpoint, 'checkpointId'>): SessionMetaRecord;
    /**
     * Atomically allocate the next `t<NN>.ext` offload handle under the session lock
     * so overlapping async/PTC offloads never collide on handle numbers.
     */
    allocateOffloadId(sessionId: SessionId | string, format: 'text' | 'json' | 'ndjson'): Promise<string>;
    /** Store a verbatim offloaded tool output under a pre-allocated or newly allocated `t<NN>` handle. */
    commitOffload(params: {
        readonly sessionId: SessionId | string;
        readonly offloadId?: string;
        readonly toolName: string;
        readonly callId: string;
        readonly format: 'text' | 'json' | 'ndjson';
        readonly fullText: string;
        readonly fullTokens: number;
        readonly previewTokens: number;
        readonly createdAtLogSeq?: number;
        readonly spillLocator?: string;
        readonly retrievalHint?: string;
    }): Promise<OffloadRecord>;
    /** Save policy controller snapshot atomically under the session lock. */
    persistPolicySnapshot(sessionId: SessionId | string, snapshot: PolicyControllerSnapshot): Promise<void>;
    /**
     * Sandbox-safe, token-budgeted reader for `penro_context(action="read")`.
     * - Validates positive integer bounds & rejects reversed ranges (`endLine < startLine`)
     * - Enforces an aggregate token cap (`min(maxTokens, 12000)`) so a single recall
     *   cannot blow up the active window with an unsplittable atomic tool block
     * - Explicitly reports `outOfRange: true` when `startLine > totalLines`
     * - Throws archive-integrity error if a referenced history chunk is missing
     */
    readArchive(params: {
        readonly sessionId: SessionId | string;
        readonly target: string;
        readonly startLine?: number;
        readonly endLine?: number;
        readonly maxLines?: number;
        readonly maxTokens?: number;
        readonly charOffset?: number;
        readonly decodeBody?: boolean;
    }): ReadArchiveResult;
    /** Recursively expand all original source node IDs behind a summary node. */
    resolveTransitiveSources(sessionId: SessionId | string, nodeId: string): string[];
}
//# sourceMappingURL=store.d.ts.map