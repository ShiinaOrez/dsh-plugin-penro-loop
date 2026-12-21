/**
 * Economic tool-output ingress preview & offloading (arXiv:2612.27532, Section 3.4).
 *
 * Classifies plain text, JSON, and NDJSON outputs into compact structural
 * previews (head 25 lines + first error excerpt + tail 30 lines, or JSON/NDJSON
 * schema preview), evaluates Penro's economic offload payoff, and stores
 * verbatim payloads in both `PenroArchiveStore` (sandbox-safe `penro_context read`)
 * and DSH's `ctx.spillStore` when mounted.
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
/** Structural spill reference compatible with DSH spill stores without requiring the optional peer. */
export interface SpillRefLike {
    readonly locator: string;
    readonly retrievalHint: string;
}
export type ClassifiedFormat = 'text' | 'json' | 'ndjson';
export interface RenderedIngressPreview {
    readonly format: ClassifiedFormat;
    readonly previewBody: string;
    readonly previewBodyTokens: number;
}
/** Check whether a tool should bypass ingress offloading completely. */
export declare function shouldBypassIngressTool(toolName: string, args: unknown): boolean;
/** Classify raw tool text into JSON, NDJSON, or plain text. */
export declare function classifyToolOutput(text: string): ClassifiedFormat;
/** Build a compact structural preview body (excluding the offload locator footer). */
export declare function buildIngressPreviewBody(text: string): RenderedIngressPreview;
/** Combine preview body with retrieval footer pointing to Penro archive and/or DSH spill locator. */
export declare function formatIngressPreviewWithFooter(params: {
    readonly previewBody: string;
    readonly fullTokens: number;
    readonly offloadId: string;
    readonly spillRef?: SpillRefLike;
}): string;
/** Join text blocks from DSH `ContentBlock[]` while preserving non-text blocks separately. */
export declare function splitTextAndNonTextBlocks(content: readonly ContentBlock[]): {
    readonly joinedText: string;
    readonly nonTextBlocks: ContentBlock[];
    readonly textBlockCount: number;
};
/**
 * Rebuild `ContentBlock[]` replacing text blocks with the compact preview at the
 * first text block's exact position, preserving interleaved non-text block ordering.
 */
export declare function replaceTextWithPreview(previewText: string, nonTextBlocksOrOriginal: readonly ContentBlock[], originalContent?: readonly ContentBlock[]): ContentBlock[];
//# sourceMappingURL=ingress.d.ts.map