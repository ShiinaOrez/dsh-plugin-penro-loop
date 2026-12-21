/**
 * Shared types for dsh-plugin-penro-loop.
 *
 * Implements the Penro Loop context self-management model (arXiv:2612.27532)
 * over DeepSeek Harness (DSH) native SurfaceOp, storageDomain, spillStore,
 * and CompactionEngine seams.
 */
export type PenroPreset = 'paper-v1' | 'latest' | 'experimental';
/** Per-million-token pricing rates in USD (or any consistent currency unit). */
export interface ModelPricingEntry {
    /** Exact model ID or prefix/glob pattern (e.g. `deepseek-chat`, `claude-sonnet-*`). */
    readonly model: string;
    /** Optional provider filter (e.g. `deepseek-official`, `anthropic`). */
    readonly provider?: string;
    /** Uncached input price per 1M tokens (`p_u`). */
    readonly inputPerMTok: number;
    /** Cached input read price per 1M tokens (`p_c`). */
    readonly cacheReadPerMTok: number;
    /** Output price per 1M tokens (`p_o`). */
    readonly outputPerMTok: number;
    /** Optional explicit cache-write price per 1M tokens (`p_cw`). Defaults to `inputPerMTok`. */
    readonly cacheWritePerMTok?: number;
    /** Optional long-context pricing cliff threshold in tokens (e.g. 200_000). */
    readonly pricingCliffTokens?: number;
    /** Optional multiplier above `pricingCliffTokens` (default 2). */
    readonly pricingCliffMultiplier?: number;
}
/** Normalized pricing ratios relative to cached-read token cost (`p_c`). */
export interface PricingRatios {
    readonly inputPerMTok: number;
    readonly cacheReadPerMTok: number;
    readonly outputPerMTok: number;
    readonly cacheWritePerMTok: number;
    /** Cache write multiplier `c_w = p_cw / p_u` (default 1). */
    readonly cacheWriteMultiplier: number;
    /** `k_out = p_o / p_c`. */
    readonly kOut: number;
    /** `k_in = (c_w * p_u) / p_c`. */
    readonly kIn: number;
    /** `k_rewrite = max(0, k_in - 1)`. */
    readonly kRewrite: number;
    readonly pricingCliffTokens?: number;
    readonly pricingCliffMultiplier: number;
}
/** Plugin configuration accepted via Cordis `cordis.patch.yml`. */
export interface PenroLoopConfig {
    /** Policy preset: `'paper-v1'` (frozen paper baseline), `'latest'` (default), or `'experimental'`. */
    preset?: PenroPreset;
    /** Advisory conservatism multiplier `lambda_m >= 1` (e.g. `2` for lightweight models). Ignored in `paper-v1`. */
    lambda?: number;
    /** Initial intra-turn split hysteresis multiplier (default `2.0`). Ignored in `paper-v1`. */
    activeWorkHysteresis?: number;
    /** Append the 5-line evidence fidelity contract to the system prompt (ignored in `paper-v1`). */
    fidelityContract?: boolean;
    /** Fallback usable context window when the adapter does not advertise one (default `112_000`). */
    defaultUsableWindow?: number;
    /** Reserved output/system headroom subtracted from the advertised context window (default `16_000`). */
    windowReserveTokens?: number;
    /** Enable economic tool-output ingress offloading via `tools/post-execute` (default `true`). */
    enableIngressOffload?: boolean;
    /** Enable the read-only `penro_time_travel` consultation tool (default `true`). */
    enableTimeTravel?: boolean;
    /** Allow `penro_time_travel` to consult sessions other than the caller's session (default `false`). */
    allowCrossSessionTimeTravel?: boolean;
    /** Optional host authorization callback for cross-session time travel (takes precedence over boolean flag). */
    authorizeTimeTravel?: (callerSessionId: string, targetSessionId: string, route?: {
        readonly provider?: string;
        readonly model?: string;
    }) => boolean | Promise<boolean>;
    /** Inject ephemeral `<penro_notice>` advisories into outgoing `llm/stream` requests (default `true`; disable to keep `PreparedDispatch` untouched). */
    enableTransientNotice?: boolean;
    /** Maximum tokens returned by one `penro_context(action="read")` archive recall (default `6000`, capped at `12000`). */
    maxRecallTokens?: number;
    /** Enable automatic emergency compaction fallback on hard overflow or critical pressure (default `true`). */
    autoCompactionFallback?: boolean;
    /** Maximum output tokens for fallback/manual LLM summarization & time travel consultations (default `4096`). */
    maxSummaryTokens?: number;
    /** Maximum overflow recovery retries per agent turn (default `2`). */
    maxOverflowRetries?: number;
    /** Optional provider override for fallback/manual compaction summarization. */
    summarizationProvider?: string;
    /** Optional model override for fallback/manual compaction summarization. */
    summarizationModel?: string;
    /** Custom per-model pricing overrides prepended ahead of the built-in catalog. */
    pricing?: ModelPricingEntry[];
    /** Also register the `/penro` human slash command when `ctx.commands` is available (default `true`). */
    enableCommands?: boolean;
}
export interface ResolvedPenroConfig {
    readonly preset: PenroPreset;
    readonly lambda: number;
    readonly activeWorkHysteresis: number;
    readonly fidelityContract: boolean;
    /** Original user-configured non-paper tuning retained across live `/penro preset` switches. */
    readonly configuredLambda: number;
    readonly configuredHysteresis: number;
    readonly configuredFidelityContract: boolean;
    readonly defaultUsableWindow: number;
    readonly windowReserveTokens: number;
    readonly enableIngressOffload: boolean;
    readonly enableTransientNotice: boolean;
    readonly enableTimeTravel: boolean;
    readonly allowCrossSessionTimeTravel: boolean;
    readonly authorizeTimeTravel?: (callerSessionId: string, targetSessionId: string, route?: {
        readonly provider?: string;
        readonly model?: string;
    }) => boolean | Promise<boolean>;
    readonly maxRecallTokens: number;
    readonly autoCompactionFallback: boolean;
    readonly maxSummaryTokens: number;
    readonly maxOverflowRetries: number;
    readonly summarizationProvider: string;
    readonly summarizationModel: string;
    readonly pricing: readonly ModelPricingEntry[];
    readonly enableCommands: boolean;
}
/** Classification of an active context node in Penro's Layer-1 topology. */
export type PolicyNodeKind = 'user' | 'work' | 'summary' | 'receipt';
/** Lightweight node view consumed by `PolicyController` and `context-map`. */
export interface PolicyNode {
    readonly id: string;
    readonly kind: PolicyNodeKind;
    readonly tokens: number;
    readonly complete: boolean;
    /** Short human-readable cue for the transient context map. */
    readonly cue: string;
    /** Tool names or file paths touched inside this group. */
    readonly targets?: readonly string[];
    /** Starting DSH surface sequence number (inclusive). */
    readonly startSeq: number;
    /** Ending DSH surface sequence number (inclusive). */
    readonly endSeq: number;
    /** All DSH surface sequence numbers belonging to this atomic group. */
    readonly surfaceSeqs: readonly number[];
    /** Full searchable visible text of this group. */
    readonly visibleText: string;
    /** Whether this node represents a non-receipt user request. */
    readonly isUserRequest: boolean;
}
export type AdvisoryReason = 'none' | 'hard-urgent' | 'pricing-cliff' | 'done-economic' | 'active-economic' | 'fold-economic';
export interface PolicyDecision {
    readonly shouldNotify: boolean;
    readonly urgent: boolean;
    readonly foldOnly: boolean;
    readonly reason: AdvisoryReason;
    readonly estimatedNetSavings: number;
    readonly fixedCost: number;
    readonly headroomTokens: number;
    readonly cliffHeadroomTokens?: number;
    /** Recommended candidate node IDs (advisory only; fail-closed checks structural invariants). */
    readonly candidateIds: readonly string[];
    /** First node ID of the protected active tail (`work (keep)` in context map). */
    readonly protectedTailStartId?: string;
    readonly emergencyTailRelaxed: boolean;
    readonly piggybackFold: boolean;
    readonly latestTokens: number;
    readonly usableWindow: number;
}
export interface UsageSample {
    /** Total prompt input tokens (uncached + cached + cacheWrite). */
    readonly inputTokens: number;
    /** Uncached input tokens (`U_i`). */
    readonly uncachedInputTokens: number;
    /** Prompt cache hit tokens (`A_i`). */
    readonly cacheReadTokens: number;
    /** Prompt cache write tokens. */
    readonly cacheWriteTokens: number;
    /** Billed output tokens (`O_i`, including reasoning tokens). */
    readonly outputTokens: number;
}
export interface IngressOffloadDecision {
    readonly shouldOffload: boolean;
    readonly reason: string;
    readonly fullTokens: number;
    readonly previewTokens: number;
    readonly estimatedCarrySavings: number;
    readonly estimatedRecallCost: number;
}
export interface DirectorySpanEntry {
    readonly cue: string;
    readonly groupCount: number;
    readonly ref: string;
    readonly firstLine: number;
    readonly lastLine: number;
    readonly tokens: number;
}
export interface ArchiveLineRecord {
    readonly nodeId: string;
    readonly revision: string;
    /** SHA-256 over canonical `[surfaceSeqs, visibleText, rawMessagesJson]` verifying source identity across restarts. */
    readonly contentHash?: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly bodyLineCount: number;
    readonly tokens: number;
    readonly cue: string;
    readonly surfaceSeqs: number[];
}
export interface ProvenanceRecord {
    readonly nodeId: string;
    readonly kind: 'summary' | 'correction' | 'compaction';
    readonly sources: string[];
    readonly startId: string;
    readonly endId: string;
    readonly surfaceSeq: number;
    readonly catalogId?: string;
    readonly directoryEntries: DirectorySpanEntry[];
    readonly createdAt: string;
}
export interface OffloadRecord {
    readonly offloadId: string;
    readonly toolName: string;
    readonly callId: string;
    readonly format: 'text' | 'json' | 'ndjson';
    readonly fullTokens: number;
    readonly previewTokens: number;
    readonly bytes: number;
    /** Session log length (`Number(session.seq)`) when this offload was recorded, for exact fork cut filtering. */
    readonly createdAtLogSeq?: number;
    readonly spillLocator?: string;
    readonly retrievalHint?: string;
    readonly createdAt: string;
}
export interface VersionCheckpoint {
    readonly checkpointId: string;
    /** Last balanced committed log seq BEFORE the edit/compaction (safe for wire serialization). */
    readonly cursorSeq: number;
    readonly kind: 'edit' | 'compaction' | 'manual';
    readonly label: string;
    readonly summaryNodeId?: string;
    readonly activeTokensBefore: number;
    readonly activeTokensAfter: number;
    readonly createdAt: string;
}
export interface SessionCostLedger {
    readonly calls: number;
    readonly totalUncachedInputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly totalCacheWriteTokens: number;
    readonly totalOutputTokens: number;
    readonly estimatedCostUsd: number;
    readonly editsCompleted: number;
    readonly summariesCreated: number;
    readonly foldsCompleted: number;
    readonly deletionsCompleted: number;
    readonly offloadsCompleted: number;
    readonly offloadTokensSaved: number;
    readonly archiveRecalls: number;
    readonly timeTravelQueries: number;
    readonly advisoriesEmitted: number;
}
export interface TimeTravelResult {
    readonly sessionId: string;
    readonly cursorSeq: number;
    readonly checkpointId?: string;
    readonly answer: string;
    readonly provider: string;
    readonly model: string;
    readonly usage?: UsageSample;
    readonly cacheHitRatio?: number;
}
//# sourceMappingURL=types.d.ts.map