/**
 * Lossless line-budget archive codec for Penro Loop (`history.txt` format).
 *
 * Guarantees every rendered physical line stays under MAX_LINE_BYTES (2900)
 * and MAX_LINE_TOKENS (2048), while preserving exact byte-for-byte recovery
 * (including `\r\n` line endings, leading/trailing whitespace, `@@ ...` header
 * collisions, and Unicode surrogate pairs) via `@@continued` JSON chunks.
 */
/** Fast, dependency-free token estimator (conservative ~3.8 ascii chars/token, CJK aware). */
export declare function estimateTokens(text: string): number;
/**
 * Encode arbitrary verbatim text into line-budgeted archive lines.
 * Preserves exact line endings (`\r\n`, `\r`, `\n`), whitespace, and header-collision lines.
 */
export declare function encodeReadableLines(body: string): string[];
/**
 * Reconstruct exact original text byte-for-byte from lines encoded by `encodeReadableLines`.
 */
export declare function recoverReadableBody(lines: readonly string[]): string;
//# sourceMappingURL=line-codec.d.ts.map