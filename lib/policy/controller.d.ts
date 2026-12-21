/**
 * Penro Loop Context Economics & Three-Tier Policy Controller
 * (arXiv:2612.27532, Sections 2–3 and Appendix C).
 */
import type { IngressOffloadDecision, PolicyDecision, PolicyNode, PricingRatios } from '../types.js';
import { SessionEstimators, type EstimatorsSnapshot } from './estimators.js';
export interface ContextInventory {
    readonly completeNodes: readonly PolicyNode[];
    readonly activeUserIdx: number;
    readonly completedNodes: readonly PolicyNode[];
    readonly activeWorkNodes: readonly PolicyNode[];
    readonly summaryNodes: readonly PolicyNode[];
    readonly completedTokens: number;
    readonly activeTotalTokens: number;
    readonly summaryTokens: number;
    readonly postSummarySuffixTokens: number;
    readonly postDoneNonWorkTokens: number;
}
export interface PolicyControllerSnapshot {
    readonly rentDone: number;
    readonly rentActive: number;
    readonly rentSummary: number;
    readonly rentMixed: number;
    readonly activeSplitUnlocked: boolean;
    readonly justCompacted: boolean;
    readonly lastUrgentHeadroom?: number;
    readonly lastCliffHeadroom?: number;
    readonly lastPromptTokens?: number;
    readonly estimators: EstimatorsSnapshot;
}
/**
 * Layer 1 pure topology partition:
 * splits complete active nodes into completed-turn work, active-turn work,
 * and existing summaries, while retaining receipt tokens in suffix accounting.
 */
export declare function inventoryContext(nodes: readonly PolicyNode[]): ContextInventory;
/** Capped expected summary output tokens for `rawTokens` (matching frozen `v1.0-paper` 4500 cap). */
export declare function expectedSummaryOut(rawTokens: number, summaryRatio: number): number;
/** Capped expected fold output tokens for `summaryTokens`. */
export declare function expectedFoldOut(summaryTokens: number, foldRatio: number): number;
/**
 * Equation (5): Fixed editing + KV-cache rebuild cost in equivalent cached-read tokens.
 */
export declare function computeFixedCompactionCost(currentInputTokens: number, expectedOutputTokens: number, suffixRewriteTokens: number, pricing: PricingRatios): number;
/**
 * Equation (7): Round-trip cost of recalling `itemTokens` archived tokens.
 */
export declare function computeReworkCost(contextTokens: number, itemTokens: number, pricing: PricingRatios): number;
/**
 * Equation (6) & (8): Single forward pass selecting the optimal intra-turn
 * candidate prefix `1..k*` while protecting at least the newest active span.
 */
export declare function selectActivePrefix(activeWorkNodes: readonly PolicyNode[], currentInputTokens: number, tau: number, summaryRatio: number, pricing: PricingRatios): {
    readonly kStar: number;
    readonly olderNodes: readonly PolicyNode[];
    readonly protectedNodes: readonly PolicyNode[];
    readonly expectedRework: number;
    readonly candidateTokens: number;
};
/**
 * Tool-output ingress offloading economic check (Section 3.4 & Appendix C).
 */
export declare function evaluateIngressOffload(params: {
    readonly fullTokens: number;
    readonly previewTokens: number;
    readonly previewBodyTokens?: number;
    readonly currentInputTokens: number;
    readonly pricing: PricingRatios;
    readonly estimators: SessionEstimators;
    readonly isError: boolean;
    readonly isReadTool: boolean;
    readonly rawChars: number;
}): IngressOffloadDecision;
export declare class PolicyController {
    readonly estimators: SessionEstimators;
    private lambda;
    private activeWorkHysteresis;
    private rentDone;
    private rentActive;
    private rentSummary;
    private rentMixed;
    private activeSplitUnlocked;
    private justCompacted;
    private lastUrgentHeadroom?;
    private lastCliffHeadroom?;
    private lastPromptTokens?;
    constructor(estimators: SessionEstimators, lambda?: number, activeWorkHysteresis?: number);
    setTuning(lambda: number, activeWorkHysteresis: number): void;
    getLambda(): number;
    getActiveWorkHysteresis(): number;
    onUserTurn(): void;
    onModelResponseTokens(promptTokens: number): void;
    onCompacted(pools: {
        readonly clearedDone: boolean;
        readonly clearedActive: boolean;
        readonly clearedFold: boolean;
        readonly usedIntraTurnSplit: boolean;
    }): void;
    /**
     * Pure, side-effect-free decision preview (used by `/penro map` and inspection).
     * Clones controller and estimator state so live policy state is never mutated.
     */
    preview(params: {
        readonly nodes: readonly PolicyNode[];
        readonly latestTokens: number;
        readonly usableWindow: number;
        readonly pricing: PricingRatios;
    }): PolicyDecision;
    /**
     * Evaluate whether the runtime should emit a transient `<penro_notice>` advisory
     * before the next LLM call, spending the corresponding rent pools upon delivery.
     */
    decide(params: {
        readonly nodes: readonly PolicyNode[];
        readonly latestTokens: number;
        readonly usableWindow: number;
        readonly pricing: PricingRatios;
        readonly advanceStep?: boolean;
    }): PolicyDecision;
    toSnapshot(): PolicyControllerSnapshot;
    static fromSnapshot(snapshot: PolicyControllerSnapshot, estimators: SessionEstimators, lambda?: number, activeWorkHysteresis?: number): PolicyController;
    private noNotify;
}
//# sourceMappingURL=controller.d.ts.map