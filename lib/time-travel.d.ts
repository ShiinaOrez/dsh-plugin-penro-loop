/**
 * Contextual Time Travel (V_t) Engine for DSH (arXiv:2612.27532, Section 3.4 & 4.5).
 *
 * Security & correctness invariants:
 * - Cross-session access is DENIED by default unless explicitly authorized by
 *   `authorizeTimeTravel` callback or `allowCrossSessionTimeTravel: true`,
 *   checked BEFORE reading target metadata or opening cold session data.
 * - Uses true log chronology (`session.seq - 1` or cold handle event count - 1),
 *   rejecting out-of-bounds cursors.
 * - Validates complete `tool-call` / `tool` result pairing across reconstructed
 *   messages before invoking `ctx.llm.stream()` so real provider wire serializers
 *   (DeepSeek, Anthropic, OpenAI) never reject a consultation with dangling calls.
 * - Bills auxiliary consultation usage & USD cost into the live session's ledger.
 */
import type { Context } from '@deepseek-ai/cordis';
import { type Session } from '@deepseek-ai/dsh-session';
import { type LlmRequestPurpose, type Message } from '@deepseek-ai/dsh-llm';
import type { ResolvedPenroConfig, TimeTravelResult, VersionCheckpoint } from './types.js';
import type { PenroArchiveStore } from './archive/store.js';
export declare const TIME_TRAVEL_PURPOSE: LlmRequestPurpose;
export interface ReconstructedVersion {
    readonly sessionId: string;
    readonly cursorSeq: number;
    readonly latestSeq: number;
    readonly messages: readonly Message[];
    readonly provider?: string;
    readonly model?: string;
}
/**
 * Authorize access from `callerSessionId` to `targetSessionId`.
 * Throws a uniform denial error before any metadata or session log access occurs.
 */
export declare function assertTimeTravelAuthorized(params: {
    readonly callerSessionId: string;
    readonly targetSessionId: string;
    readonly route?: {
        readonly provider?: string;
        readonly model?: string;
    };
    readonly config: Pick<ResolvedPenroConfig, 'allowCrossSessionTimeTravel' | 'authorizeTimeTravel'>;
}): Promise<void>;
/** Read true latest committed log sequence number for a live or cold session. */
export declare function readSessionLatestSeq(params: {
    readonly ctx: Context;
    readonly liveSession?: Session;
    readonly targetSessionId: string;
}): Promise<number>;
/**
 * Validate that every `tool-call` in `messages` has its matching `tool` result
 * immediately following (and no dangling orphan `tool` results exist).
 */
export declare function assertBalancedToolHistory(messages: readonly Message[]): void;
/**
 * Reconstruct the exact historical `Message[]` visible to the model at `cursorSeq`
 * (inclusive) from either a live Session or a cold persisted session via `ctx.sessionData`.
 */
export declare function reconstructHistoricalContext(params: {
    readonly ctx: Context;
    readonly liveSession?: Session;
    readonly targetSessionId: string;
    readonly cursorSeq: number;
}): Promise<ReconstructedVersion>;
/**
 * Resolve a `checkpoint_id` (e.g. `v000001`) or numeric `cursor_seq` into an exact cursor.
 */
export declare function resolveTimeTravelCursor(params: {
    readonly checkpoints: readonly VersionCheckpoint[];
    readonly checkpointId?: string;
    readonly cursorSeq?: number;
}): {
    readonly cursorSeq: number;
    readonly checkpointId?: string;
};
/**
 * Execute a read-only Contextual Time Travel consultation against a sealed
 * historical context version, returning only the distilled answer & cache stats.
 */
export declare function runTimeTravelConsultation(params: {
    readonly ctx: Context;
    readonly archiveStore: PenroArchiveStore;
    readonly liveSession: Session;
    readonly config: Pick<ResolvedPenroConfig, 'allowCrossSessionTimeTravel' | 'authorizeTimeTravel' | 'pricing'>;
    readonly targetSessionId?: string;
    readonly checkpointId?: string;
    readonly cursorSeq?: number;
    readonly question: string;
    readonly fallbackProvider?: string;
    readonly fallbackModel?: string;
    readonly maxTokens: number;
    readonly signal?: AbortSignal;
}): Promise<TimeTravelResult>;
//# sourceMappingURL=time-travel.d.ts.map