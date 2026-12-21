/**
 * PenroLoopEngine — main Cordis Service (`ctx.compaction` provider) for DSH.
 *
 * Hardened against all adversarial review findings:
 * - Passes `sourceCommandId` into `compactCheckpointSource(compactionId, sourceCommandId)` (V4 replay safe)
 * - Synchronous compaction lock reservation + durable unmatched `compaction/start` check (`session/end-seed` aware)
 * - `lifecycleClosed` guard prevents duplicate `compaction/end` on post-commit metadata/flush errors
 * - Full `ManualCompactionError` phase classification + `ctx.sessions.flush(session)` durability checkpoint
 * - Forced compaction retains final balanced unit, enforces complete `stop` finish & route-priced shrink check,
 *   invokes optional `toolResultPruner` & `compaction/summary-error` recovery waterfall
 * - Retry-safe transient `<penro_notice>` keyed by `(turn, step, contentGeneration)`
 * - Per-turn overflow retry budget (`{ turn, attempts }`)
 * - Actual rendered footer/locator pricing BEFORE committing ingress offload
 * - Serialized per-session metadata mutations (`withSessionLock` / `mutateMeta`) & `session/disposed` eviction
 */
import { Context, Service } from '@deepseek-ai/cordis';
import { CompactionEngine, type CompactionAgentContext, type CompactionResult, type CompactionTrigger, type ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import type { PenroLoopConfig, ResolvedPenroConfig } from './types.js';
import { PenroArchiveStore } from './archive/store.js';
type CompactCommandId = Parameters<CompactionEngine['compactNow']>[2];
export declare class PenroLoopEngine extends CompactionEngine {
    static inject: string[];
    static Config: import("@deepseek-ai/schemastery").default<PenroLoopConfig>;
    readonly config: ResolvedPenroConfig;
    private domain?;
    private archiveStore?;
    private readonly sessionStates;
    private readonly activeCompactions;
    private readonly overflowRetries;
    private readonly injectedRequests;
    constructor(ctx: Context, rawConfig?: PenroLoopConfig);
    protected [Service.init](): Promise<void>;
    /** Public read-only accessor for the session-isolated Penro archive store. */
    getArchiveStore(): PenroArchiveStore;
    private getStore;
    private getOrCreateSessionState;
    private resolveRouteInfo;
    private _hasDirectPenroContext;
    private _buildProposedHeader;
    private _registerSystemPrompt;
    private _registerTools;
    private _registerCommand;
    private _registerLogUploadExclusions;
    private _registerSessionHooks;
    /**
     * Append the ephemeral `<penro_notice>` phase map as a trailing `RequestUserInput`
     * on the outgoing LLM request without persisting it into the session log.
     *
     * Retains the notice across same-step retries (matching `contentGeneration`),
     * and clears it only upon `assistant/message` commit, `step/end`, or compaction.
     * Registered WITHOUT `{ prepend: true }` so `session-title` observes the original request first.
     */
    private _registerLlmStreamTransientHook;
    private _registerIngressOffloadHooks;
    private _recordUsage;
    private _observeToolResultReadTargets;
    private _tryToolResultPruner;
    compactIfNeeded(agent: CompactionAgentContext, trigger: CompactionTrigger, signal: AbortSignal, internal?: {
        readonly effectiveTokensOverride?: number;
        readonly routeOverride?: {
            readonly provider?: string;
            readonly model?: string;
        };
    }): Promise<CompactionResult | null>;
    compactNow(agent: ManualCompactAgentContext, signal: AbortSignal, sourceCommandId?: CompactCommandId): Promise<CompactionResult | null>;
    compactRegion(start: SessionSeq, end: SessionSeq, agent: CompactionAgentContext, signal?: AbortSignal): Promise<CompactionResult>;
    private _runCompactionTransaction;
}
export {};
//# sourceMappingURL=engine.d.ts.map