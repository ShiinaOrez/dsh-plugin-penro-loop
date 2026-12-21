/**
 * Fail-closed validation and atomic DSH SurfaceOp commit layer for Penro Loop.
 *
 * Hardened invariants:
 * - Rejects nested PTC (`run_code`) calls fail-closed (native solo call required)
 * - Measures prospective framed summary + directory with `tokenMeter.estimateMessage`
 *   BEFORE applying the experimental non-shrinking rewrite guard
 * - Archives ALL replaced/deleted nodes (including summaries & corrections) in canonical order
 * - Revalidates cancellation, open turn/step ownership, solo call, exact surface seqs, and
 *   tool-pairing balance synchronously right before `session.append(...)` (zero async gap!)
 * - Checkpoints `soloAssistantSeq - 1` (balanced pre-edit log cursor, valid for DeepSeek wire!)
 * - Persists durable `pendingSelfElision` state in `SessionMetaRecord` and only clears after commit
 */
import { type Session } from '@deepseek-ai/dsh-session';
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter';
import type { PenroPreset } from '../types.js';
import type { PenroArchiveStore } from '../archive/store.js';
import type { PendingSelfElisionRecord } from '../archive/domain.js';
import { type SurfaceProjectionSnapshot } from './mapper.js';
export interface ReplaceChangeInput {
    readonly start_id: string;
    readonly end_id?: string;
    readonly text: string | null;
    readonly correction?: boolean;
    readonly override?: boolean;
}
export interface CommitReplaceOutcome {
    readonly editId: string;
    readonly receipt: string;
    readonly createdNodeIds: readonly string[];
    readonly removedRawTokens: number;
    readonly removedSummaryTokens: number;
    readonly newSummaryTokens: number;
    readonly includedCompletedTurn: boolean;
    readonly includedActiveTurn: boolean;
    readonly includedSummaryFold: boolean;
    readonly kind: 'summary' | 'fold' | 'mixed-fold' | 'delete';
    readonly pendingSelfElision?: PendingSelfElisionRecord;
}
/**
 * Validate and atomically commit a `penro_context(action="replace")` edit
 * onto DSH's live session surface under the session's serialized metadata lock.
 */
export declare function commitPenroReplace(params: {
    readonly session: Session;
    readonly projection: SurfaceProjectionSnapshot;
    readonly tokenMeter: TokenMeter;
    readonly archiveStore: PenroArchiveStore;
    readonly preset: PenroPreset;
    readonly changes: readonly ReplaceChangeInput[];
    readonly activeCallId?: string;
    readonly isNestedPtcCall?: boolean;
    readonly signal?: AbortSignal;
}): Promise<CommitReplaceOutcome>;
/**
 * Execute durable, idempotent deferred self-elision at the start of the next `agent/pre-step`:
 * - Matches ONLY a non-error `tool/result` belonging to `pending.callId`
 * - Replaces `[assistantSeq..toolResultSeq]` with `<penro_receipt>` or `<penro_correction>`
 * - Records `experimental` tail-correction provenance & checkpoint ONLY upon real surface install
 * - Marks/clears durable `pendingSelfElision` ONLY after `session.append` succeeds!
 */
export declare function applyPendingSelfElision(params: {
    readonly session: Session;
    readonly archiveStore: PenroArchiveStore;
    readonly heuristicTokensBySeq: ReadonlyMap<number, number>;
}): Promise<'applied' | 'skipped-pending' | 'abandoned'>;
//# sourceMappingURL=commit.d.ts.map