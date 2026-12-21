/**
 * Structured read-target & archive-recall extraction for online estimator updates.
 *
 * Supports:
 * - `paper-v1`: regex path matching (faithful to frozen paper baseline)
 * - `latest` / `experimental`: quote-aware shell lexer that tokenizes BEFORE
 *   splitting operators, handles read-bearing flags (`grep -f`), ignores
 *   output redirects and failed calls, and distinguishes real Penro archive/spill
 *   references from ordinary workspace files named `history.txt`.
 */
import type { PenroPreset } from '../types.js';
export interface ExtractedReadObservation {
    readonly filePaths: readonly string[];
    readonly archiveRecalled: boolean;
    readonly offloadRefs: readonly string[];
}
/**
 * Extract read file paths, archive recall events, and offloaded-output rereads
 * from a single tool call invocation.
 */
export declare function extractReadObservation(params: {
    readonly preset: PenroPreset;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
    readonly isError: boolean;
    readonly knownSpillLocators?: ReadonlySet<string>;
}): ExtractedReadObservation;
/**
 * Quote-aware shell read-path extractor:
 * tokenizes quotes and operators FIRST so pipes inside quotes (`grep "a|b" file.ts`)
 * are never split, handles read-bearing flags (`-f patterns.txt`), and skips redirects (`>`).
 */
export declare function extractPathsFromShellCommand(command: string): string[];
//# sourceMappingURL=read-targets.d.ts.map