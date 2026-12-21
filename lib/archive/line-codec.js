/**
 * Lossless line-budget archive codec for Penro Loop (`history.txt` format).
 *
 * Guarantees every rendered physical line stays under MAX_LINE_BYTES (2900)
 * and MAX_LINE_TOKENS (2048), while preserving exact byte-for-byte recovery
 * (including `\r\n` line endings, leading/trailing whitespace, `@@ ...` header
 * collisions, and Unicode surrogate pairs) via `@@continued` JSON chunks.
 */
const MAX_LINE_BYTES = 2900;
const MAX_LINE_TOKENS = 2048;
const HEADER_COLLISION_RE = /^@@(?:\s?[rx]\d+\s|continued\s|json-layout\s)/;
/** Fast, dependency-free token estimator (conservative ~3.8 ascii chars/token, CJK aware). */
export function estimateTokens(text) {
    if (!text)
        return 0;
    let ascii = 0;
    let nonAscii = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code <= 0x7f)
            ascii += 1;
        else
            nonAscii += 1;
    }
    return Math.max(1, Math.ceil(ascii / 3.8 + nonAscii * 0.75));
}
/**
 * Encode arbitrary verbatim text into line-budgeted archive lines.
 * Preserves exact line endings (`\r\n`, `\r`, `\n`), whitespace, and header-collision lines.
 */
export function encodeReadableLines(body) {
    const rawLines = body.split('\n');
    const out = [];
    for (const line of rawLines) {
        const hasCarriageReturn = line.includes('\r');
        const needsSplit = hasCarriageReturn ||
            Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES ||
            estimateTokens(line) > MAX_LINE_TOKENS ||
            HEADER_COLLISION_RE.test(line);
        if (!needsSplit) {
            out.push(line);
            continue;
        }
        const chunks = splitBudgetedChunks(line);
        out.push(`@@continued ${chunks.length}`);
        for (const chunk of chunks) {
            out.push(JSON.stringify(chunk));
        }
    }
    return out;
}
/**
 * Reconstruct exact original text byte-for-byte from lines encoded by `encodeReadableLines`.
 */
export function recoverReadableBody(lines) {
    const decoded = [];
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const contMatch = /^@@continued (\d+)$/.exec(line);
        if (contMatch) {
            const count = Number(contMatch[1]);
            let joined = '';
            for (let j = 0; j < count && i + 1 < lines.length; j += 1) {
                i += 1;
                joined += JSON.parse(lines[i]);
            }
            decoded.push(joined);
            continue;
        }
        decoded.push(line);
    }
    return decoded.join('\n');
}
function splitBudgetedChunks(line) {
    if (line.length === 0)
        return [''];
    const chunks = [];
    let start = 0;
    while (start < line.length) {
        let end = Math.min(line.length, start + 1400);
        let slice = line.slice(start, end);
        while (end > start + 1 &&
            (Buffer.byteLength(JSON.stringify(slice), 'utf8') > MAX_LINE_BYTES ||
                estimateTokens(slice) > MAX_LINE_TOKENS)) {
            end = start + Math.max(1, Math.floor((end - start) * 0.75));
            slice = line.slice(start, end);
        }
        if (end < line.length) {
            const lastCode = line.charCodeAt(end - 1);
            if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
                end -= 1;
                slice = line.slice(start, end);
            }
        }
        chunks.push(slice);
        start = end;
    }
    return chunks;
}
//# sourceMappingURL=line-codec.js.map