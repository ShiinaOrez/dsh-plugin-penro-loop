/**
 * Online session estimators for Penro Loop (arXiv:2612.27532, Appendix C).
 *
 * Calibrated to match the frozen paper-v1 reference behavior:
 * - Reuse distance mapped via `d / ln(2)` and blended before final `[4, 40]` clamp
 * - Observation-level winsorization prior to EWMA smoothing
 * - `p90Idx = min(n - 1, floor(0.9 * n))` for dynamic braking margin
 * - Consistent numerator/denominator decay in `experimental`
 * - Capped `Beta(a, b)` reread probability tracking (`N_max = 20`)
 */
import type { PenroPreset } from '../types.js';
export interface PendingOffloadEntry {
    readonly offloadId: string;
    readonly createdStep: number;
    readonly targetPaths: string[];
    readonly discountedAtRegister?: number;
    rereadRecorded: boolean;
}
export interface EstimatorsSnapshot {
    readonly preset: PenroPreset;
    readonly tau: number;
    readonly baseTau: number;
    readonly stageCalls: number;
    readonly stepCounter: number;
    readonly archiveMisses: number;
    readonly doneCompactions: number;
    readonly missLoggedThisTurn: boolean;
    readonly deltas: number[];
    readonly betaA: number;
    readonly betaB: number;
    readonly betaDiscounts: number;
    readonly carrySteps: number;
    readonly lastCompactionStep: number;
    readonly ewmaCompactOut: number;
    readonly ewmaSummaryRatio: number;
    readonly ewmaFoldRatio: number;
    readonly ewmaMixedRatio: number;
    readonly lastSeenFileStep: Record<string, number>;
    readonly pendingOffloads: PendingOffloadEntry[];
}
export declare class SessionEstimators {
    private preset;
    tau: number;
    baseTau: number;
    stageCalls: number;
    stepCounter: number;
    archiveMisses: number;
    doneCompactions: number;
    private missLoggedThisTurn;
    private deltas;
    betaA: number;
    betaB: number;
    private betaDiscounts;
    carrySteps: number;
    private lastCompactionStep;
    ewmaCompactOut: number;
    ewmaSummaryRatio: number;
    ewmaFoldRatio: number;
    ewmaMixedRatio: number;
    private lastSeenFileStep;
    private pendingOffloads;
    constructor(preset?: PenroPreset);
    getPreset(): PenroPreset;
    /** Reset learned parameters on preset switch while preserving external history. */
    resetForPreset(preset: PenroPreset): void;
    /** Advance one model call step and expire mainline pending offloads past `round(tau)`. */
    onStep(): void;
    /** Called on each new user prompt boundary. */
    onUserTurn(): void;
    /** Record positive token growth between consecutive requests for braking-margin quantiles. */
    recordTokenGrowth(deltaTokens: number): void;
    /** Update `tau` and `baseTau` when the same workspace file path is re-read within a turn. */
    recordFileRead(normalizedPath: string): void;
    /** Record an archive recall (miss on previously folded history). */
    recordArchiveMiss(): void;
    /** Register a newly offloaded tool output for Beta reread probability learning. */
    registerOffload(offloadId: string, targetPaths: readonly string[]): void;
    /** Record that the model read back a previously offloaded tool output. */
    recordOffloadReread(offloadIdOrPath: string): boolean;
    /** Record observed compaction output tokens and compression ratios with observation-level clamping. */
    recordCompactionOutcome(params: {
        readonly kind: 'summary' | 'fold' | 'mixed-fold' | 'delete';
        readonly removedRawTokens: number;
        readonly removedSummaryTokens: number;
        readonly summaryTokens: number;
        readonly outputTokens?: number;
        readonly includedCompletedTurn: boolean;
    }): void;
    /** Effective archive miss rate per completed-turn compaction (`doneMissRate`). */
    getDoneMissRate(): number;
    /** Effective Beta reread probability `q_eff` (Appendix C). */
    getOffloadRereadProb(): number;
    /** Horizon used for tool-output ingress carrying cost. */
    getCarryCalls(): number;
    getStepGrowthStats(): {
        readonly gMean: number;
        readonly gP90: number;
        readonly gMax: number;
    };
    /** Dynamic braking margin `B` before physical usable window or pricing cliff. */
    getBrakingMargin(usableWindow: number, readHardCap?: number): number;
    toSnapshot(): EstimatorsSnapshot;
    static fromSnapshot(snapshot: EstimatorsSnapshot): SessionEstimators;
    private recordOffloadTrial;
}
//# sourceMappingURL=estimators.d.ts.map