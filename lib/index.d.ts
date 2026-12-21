/**
 * dsh-plugin-penro-loop
 *
 * Penro Loop (arXiv:2612.27532) context self-management, economic tool-output
 * ingress offloading, lossless archival recall, and read-only Contextual Time
 * Travel plugin for DeepSeek Harness (DSH).
 *
 * All optional peer packages use type-only augmentation imports (`import type {}`)
 * so the bundle loads cleanly even when optional DSH peers are absent.
 *
 * @module dsh-plugin-penro-loop
 */
import { PenroLoopEngine } from './engine.js';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        /** Penro Loop model-authored summary or tail correction node. */
        'penro-summary': {
            kind: 'penro-summary';
            nodeId: string;
            editId: string;
        };
        /** Compact receipt replacing a self-consumed `penro_context` tool call. */
        'penro-receipt': {
            kind: 'penro-receipt';
            callId: string;
            editId: string;
        };
        /** Open-step zero-token tombstone representing a pure Penro span deletion. */
        'penro-delete': {
            kind: 'penro-delete';
            editId: string;
        };
    }
}
export declare const name = "penro-loop";
export declare const inject: string[];
export declare const Config: import("@deepseek-ai/schemastery").default<import("./types.js").PenroLoopConfig>;
export default PenroLoopEngine;
export { PenroLoopEngine };
export { DEFAULT_FALLBACK_PRICING, MODEL_PRICING_CATALOG, PenroLoopConfigSchema, computeCallCostUsd, computeUsableWindow, normalizeModelId, resolvePenroConfig, resolvePricingRatios, toPricingRatios, } from './config.js';
export { PolicyController, SessionEstimators, computeFixedCompactionCost, computeReworkCost, evaluateIngressOffload, extractPathsFromShellCommand, extractReadObservation, inventoryContext, selectActivePrefix, } from './policy/index.js';
export { PENRO_DOMAIN_SPEC, PenroArchiveStore } from './archive/index.js';
export { encodeReadableLines, estimateTokens, recoverReadableBody } from './archive/line-codec.js';
export { buildNaturalContextMap, renderContextNotice } from './context-map.js';
export { buildIngressPreviewBody, classifyToolOutput, formatIngressPreviewWithFooter, shouldBypassIngressTool, } from './ingress.js';
export { BASE_SYSTEM_INSTRUCTIONS, FIDELITY_CONTRACT_LINES, PENRO_SYSTEM_SECTION_NAME, buildSystemPromptText, formatDirectoryBlock, formatReceiptMessage, formatSummaryMessage, isReceiptContent, parseSummaryContent, } from './prompts.js';
export { TIME_TRAVEL_PURPOSE, reconstructHistoricalContext, resolveTimeTravelCursor, runTimeTravelConsultation, } from './time-travel.js';
export type * from './types.js';
//# sourceMappingURL=index.d.ts.map