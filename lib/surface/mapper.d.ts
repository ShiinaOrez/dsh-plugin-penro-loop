/**
 * Maps DSH's live `Session.surface.nodes` + `TokenMeasurement` into Penro Loop's
 * atomic node groups (`rXXXXXX` raw groups, `xXXXXXX` summaries, `<penro_receipt>`).
 *
 * Security & correctness invariants:
 * - Uses `session.deriveEventMessage(event)` so DSH message projections (e.g. image-offload) apply.
 * - Authenticates Penro metadata strictly via DSH `source.kind` — user-typed XML can never spoof tags.
 * - Only `source.kind === 'user'` marks genuine user requests (`isUserRequest: true`); runtime context
 *   and plugin reminders stay `kind: 'work'` so latest-user protection can never be bypassed.
 * - Reconciles seeded/forked child sessions via `initializeOrReconcileSession` and rejects duplicate IDs.
 * - Uses full `measurement.totalTokens` (including request envelope, tool schemas, and usage anchor).
 */
import { type EpochHeader, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import type { ContentBlock, Message, ToolCallId } from '@deepseek-ai/dsh-llm';
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter';
import type { PolicyNode } from '../types.js';
import type { PenroArchiveStore } from '../archive/store.js';
import type { SessionMetaRecord } from '../archive/domain.js';
export interface SurfaceProjectionSnapshot {
    readonly nodes: readonly PolicyNode[];
    /** Full DSH `tokenMeter.measure(session).totalTokens` (includes envelope, tools, usage anchor). */
    readonly totalTokens: number;
    /** Sum of visible surface node tokens (excluding tool schemas / envelope overhead). */
    readonly surfaceNodeTokens: number;
    readonly systemTokens: number;
    readonly meta: SessionMetaRecord;
    readonly metaDirty: boolean;
    /** Exact surface-node heuristic token map (`seq -> heuristicTokens`) for `compaction/prune`. */
    readonly heuristicTokensBySeq: ReadonlyMap<number, number>;
    /** Exact surface-node route-priced token map (`seq -> tokens`). */
    readonly tokensBySeq: ReadonlyMap<number, number>;
    /** Raw surface events keyed by `SessionSeq`. */
    readonly eventsBySeq: ReadonlyMap<number, SessionEvent>;
    /** Serialized structured messages JSON per node ID for lossless verbatim archival. */
    readonly rawJsonByNodeId: ReadonlyMap<string, string>;
    /** Active open turn & step numbers inferred from the session log, if any. */
    readonly openTurn: number | null;
    readonly openStep: number | null;
    /** Latest unmatched `compaction/start` after the last `session/end-seed`, if any. */
    readonly unmatchedCompactionStart?: SessionEvent<'compaction/start'>;
    readonly latestEndSeedSeq?: number;
}
export interface LogLifecycleState {
    readonly openTurn: number | null;
    readonly openStep: number | null;
    readonly unmatchedCompactionStart?: SessionEvent<'compaction/start'>;
    readonly latestEndSeedSeq?: number;
    readonly eventsBySeq: ReadonlyMap<number, SessionEvent>;
}
/**
 * Scan session log events to derive exact live turn/step ownership and
 * unmatched durable `compaction/start` lock state (respecting `session/end-seed`).
 */
export declare function inspectLogLifecycle(allEvents: readonly SessionEvent[]): LogLifecycleState;
/**
 * Inspect the live DSH session surface and build Penro's atomic node list.
 */
export declare function projectSessionSurface(params: {
    readonly session: Session;
    readonly tokenMeter: TokenMeter;
    readonly archiveStore: PenroArchiveStore;
    readonly requestHeader?: EpochHeader;
}): Promise<SurfaceProjectionSnapshot>;
export declare function parseToolCallArgs(raw: string): Record<string, unknown>;
export declare function extractToolCalls(content: readonly ContentBlock[]): {
    readonly id: ToolCallId;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
}[];
/**
 * Render message blocks verbatim without stripping leading/trailing whitespace,
 * preserving attachment IDs, tool call IDs, and block boundaries.
 */
export declare function renderMessageText(message: Message, toolNameHint?: string): string;
//# sourceMappingURL=mapper.d.ts.map