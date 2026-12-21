/**
 * Static KV-cache-safe prompt instructions, XML metadata framing, and
 * receipt/summary recognition helpers for Penro Loop.
 */
import type { DirectorySpanEntry } from './types.js';
export declare const PENRO_SYSTEM_SECTION_NAME = "penro-loop:instructions";
export declare const BASE_SYSTEM_INSTRUCTIONS: string;
export declare const FIDELITY_CONTRACT_LINES: readonly ["1. Preserve the latest request and all binding constraints.", "2. Keep exact names, numbers, units, and source references.", "3. Distinguish observations from assumptions and proposals.", "4. Record unresolved questions, failures, and next actions.", "5. Check original evidence before correcting a fact."];
export declare const TIME_TRAVEL_INSTRUCTION = "When revisiting why an earlier decision was made or consulting a prior sealed context version, use penro_time_travel to run a read-only consultation against that version without rolling back workspace files.";
export declare const READ_ONLY_SYSTEM_INSTRUCTIONS: string;
export declare function buildSystemPromptText(options: {
    readonly fidelityContract: boolean;
    readonly enableTimeTravel: boolean;
    readonly allowReplace?: boolean;
}): string;
export declare function escapeXmlText(text: string): string;
export declare function unescapeXmlText(text: string): string;
export declare function formatDirectoryBlock(entries: readonly DirectorySpanEntry[], catalogRef?: {
    readonly catalogId: string;
    readonly totalSpans: number;
    readonly totalGroups: number;
}): string;
export declare function formatSummaryMessage(params: {
    readonly nodeId: string;
    readonly fromId: string;
    readonly toId: string;
    readonly summaryText: string;
    readonly directoryBlock?: string;
    readonly isCorrection?: boolean;
}): string;
export declare function formatReceiptMessage(text: string): string;
export declare function isReceiptContent(text: string): boolean;
export interface ParsedSummaryTag {
    readonly kind: 'summary' | 'correction';
    readonly nodeId: string;
    readonly fromId: string;
    readonly toId: string;
    readonly bodyWithoutDirectory: string;
    readonly hasDirectory: boolean;
}
export declare function parseSummaryContent(text: string): ParsedSummaryTag | null;
export declare function hasForbiddenDirectoryTag(text: string): boolean;
//# sourceMappingURL=prompts.d.ts.map