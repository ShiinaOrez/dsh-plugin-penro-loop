/**
 * Economic tool-output ingress preview & offloading (arXiv:2612.27532, Section 3.4).
 *
 * Classifies plain text, JSON, and NDJSON outputs into compact structural
 * previews (head 25 lines + first error excerpt + tail 30 lines, or JSON/NDJSON
 * schema preview), evaluates Penro's economic offload payoff, and stores
 * verbatim payloads in both `PenroArchiveStore` (sandbox-safe `penro_context read`)
 * and DSH's `ctx.spillStore` when mounted.
 */
import { estimateTokens } from './archive/line-codec.js';
const ERROR_LINE_RE = /(?:^|\b)(?:error|exception|traceback|fatal|failed|panic|assertionerror|typeerror|referenceerror|syntaxerror|errno|enoent|econnrefused)\b/i;
const BYPASS_TOOLS = new Set(['penro_context', 'penro_time_travel', 'edit', 'write', 'write_file', 'edit_file']);
/** Check whether a tool should bypass ingress offloading completely. */
export function shouldBypassIngressTool(toolName, args) {
    const norm = toolName.trim().toLowerCase();
    if (BYPASS_TOOLS.has(norm))
        return true;
    if (norm === 'read' || norm === 'read_file') {
        const rec = typeof args === 'object' && args !== null ? args : {};
        const p = String(rec.path ?? rec.file_path ?? rec.filePath ?? rec.Path ?? '');
        if (p.includes('.penro/') || p.includes('dsh-spill-') || p.includes('tool-out/')) {
            return true;
        }
    }
    return false;
}
/** Classify raw tool text into JSON, NDJSON, or plain text. */
export function classifyToolOutput(text) {
    const trimmed = text.trim();
    if (!trimmed)
        return 'text';
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
            JSON.parse(trimmed);
            return 'json';
        }
        catch {
            // Fall through to NDJSON check
        }
    }
    const lines = trimmed.split('\n').filter(l => l.trim().length > 0);
    if (lines.length >= 2 && lines.slice(0, 5).every(l => l.trim().startsWith('{'))) {
        try {
            for (const sample of lines.slice(0, 5)) {
                const parsed = JSON.parse(sample);
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                    return 'text';
                }
            }
            return 'ndjson';
        }
        catch {
            return 'text';
        }
    }
    return 'text';
}
/** Build a compact structural preview body (excluding the offload locator footer). */
export function buildIngressPreviewBody(text) {
    const format = classifyToolOutput(text);
    let previewBody;
    if (format === 'json') {
        previewBody = renderJsonPreview(text);
    }
    else if (format === 'ndjson') {
        previewBody = renderNdjsonPreview(text);
    }
    else {
        previewBody = renderPlainTextPreview(text);
    }
    return {
        format,
        previewBody,
        previewBodyTokens: estimateTokens(previewBody),
    };
}
/** Combine preview body with retrieval footer pointing to Penro archive and/or DSH spill locator. */
export function formatIngressPreviewWithFooter(params) {
    const retrievalParts = [
        `Use penro_context(action="read", target="tool-out/${params.offloadId}", start_line=1, end_line=120)`,
    ];
    if (params.spillRef) {
        retrievalParts.push(`or local spill ${params.spillRef.locator} (${params.spillRef.retrievalHint})`);
    }
    return [
        params.previewBody,
        '',
        `[Penro Loop tool ingress preview: full output ~${params.fullTokens} tokens offloaded to tool-out/${params.offloadId}. ${retrievalParts.join(' ')}.]`,
    ].join('\n');
}
/** Join text blocks from DSH `ContentBlock[]` while preserving non-text blocks separately. */
export function splitTextAndNonTextBlocks(content) {
    const textParts = [];
    const nonTextBlocks = [];
    for (const block of content) {
        if (block.type === 'text') {
            textParts.push(block.text);
        }
        else {
            nonTextBlocks.push(block);
        }
    }
    return {
        joinedText: textParts.join('\n'),
        nonTextBlocks,
        textBlockCount: textParts.length,
    };
}
/**
 * Rebuild `ContentBlock[]` replacing text blocks with the compact preview at the
 * first text block's exact position, preserving interleaved non-text block ordering.
 */
export function replaceTextWithPreview(previewText, nonTextBlocksOrOriginal, originalContent) {
    const previewBlock = { type: 'text', text: previewText };
    if (originalContent) {
        const out = [];
        let inserted = false;
        for (const block of originalContent) {
            if (block.type === 'text') {
                if (!inserted) {
                    out.push(previewBlock);
                    inserted = true;
                }
            }
            else {
                out.push(block);
            }
        }
        if (!inserted)
            out.push(previewBlock);
        return out;
    }
    return [previewBlock, ...nonTextBlocksOrOriginal];
}
function renderPlainTextPreview(text) {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    // Head: up to 25 lines and <= 1200 chars
    const headLines = [];
    let headChars = 0;
    let headEndIdx = 0;
    for (let i = 0; i < Math.min(25, lines.length); i += 1) {
        const line = lines[i];
        if (headLines.length > 0 && headChars + line.length + 1 > 1200)
            break;
        headLines.push(clipLine(line, 400));
        headChars += Math.min(line.length, 400) + 1;
        headEndIdx = i + 1;
    }
    // Tail: up to 30 lines and <= 1400 chars
    const tailLines = [];
    let tailChars = 0;
    let tailStartIdx = lines.length;
    for (let i = lines.length - 1; i >= Math.max(headEndIdx, lines.length - 30); i -= 1) {
        const line = lines[i];
        if (tailLines.length > 0 && tailChars + line.length + 1 > 1400)
            break;
        tailLines.unshift(clipLine(line, 400));
        tailChars += Math.min(line.length, 400) + 1;
        tailStartIdx = i;
    }
    // First error excerpt inside omitted middle region, if any
    let errorExcerpt;
    for (let i = headEndIdx; i < tailStartIdx; i += 1) {
        if (ERROR_LINE_RE.test(lines[i])) {
            const start = Math.max(headEndIdx, i - 2);
            const end = Math.min(tailStartIdx, i + 4);
            const snippet = lines.slice(start, end).join('\n');
            errorExcerpt = clipLine(snippet, 500);
            break;
        }
    }
    const parts = [headLines.join('\n')];
    const omittedLines = Math.max(0, tailStartIdx - headEndIdx);
    if (omittedLines > 0) {
        if (errorExcerpt) {
            parts.push(`\n... [omitted middle lines; first error match] ...\n${errorExcerpt}\n... [${omittedLines} lines omitted total] ...\n`);
        }
        else {
            parts.push(`\n... [${omittedLines} lines omitted] ...\n`);
        }
    }
    if (tailLines.length > 0) {
        parts.push(tailLines.join('\n'));
    }
    return parts.join('');
}
function renderJsonPreview(text) {
    try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
            const head = parsed.slice(0, 2).map(item => clipLine(JSON.stringify(item), 350));
            const last = parsed.length > 2 ? clipLine(JSON.stringify(parsed[parsed.length - 1]), 350) : null;
            const lines = [`JSON Array (length: ${parsed.length})`, 'First items:', ...head.map((h, i) => `  [${i}]: ${h}`)];
            if (last !== null)
                lines.push(`Last item:\n  [${parsed.length - 1}]: ${last}`);
            return lines.join('\n');
        }
        if (typeof parsed === 'object' && parsed !== null) {
            const entries = Object.entries(parsed);
            const summaryLines = [`JSON Object (${entries.length} top-level keys):`];
            let chars = 0;
            for (const [key, val] of entries.slice(0, 18)) {
                const desc = describeJsonValue(val);
                const line = `  - ${key}: ${desc}`;
                if (chars + line.length > 1200)
                    break;
                summaryLines.push(line);
                chars += line.length + 1;
            }
            if (entries.length > 18) {
                summaryLines.push(`  ... (+${entries.length - 18} more keys)`);
            }
            return summaryLines.join('\n');
        }
    }
    catch {
        // Fall back to plain text preview
    }
    return renderPlainTextPreview(text);
}
function renderNdjsonPreview(text) {
    const lines = text.trim().split('\n').filter(l => l.trim().length > 0);
    const keys = new Set();
    for (const sample of lines.slice(0, 20)) {
        try {
            const obj = JSON.parse(sample);
            if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
                for (const k of Object.keys(obj)) {
                    keys.add(k);
                    if (keys.size >= 15)
                        break;
                }
            }
        }
        catch {
            // Ignore malformed sample line
        }
        if (keys.size >= 15)
            break;
    }
    const first = clipLine(lines[0] ?? '', 350);
    const last = lines.length > 1 ? clipLine(lines[lines.length - 1] ?? '', 350) : '';
    const out = [
        `NDJSON (${lines.length} records; keys: ${[...keys].join(', ') || 'unknown'})`,
        `First: ${first}`,
    ];
    if (last)
        out.push(`Last: ${last}`);
    return out.join('\n');
}
function describeJsonValue(val) {
    if (val === null)
        return 'null';
    if (Array.isArray(val))
        return `Array(${val.length})`;
    if (typeof val === 'object') {
        const keys = Object.keys(val);
        return `Object{${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', ...' : ''}}`;
    }
    if (typeof val === 'string')
        return JSON.stringify(clipLine(val, 80));
    return String(val);
}
function clipLine(line, maxChars) {
    if (line.length <= maxChars)
        return line;
    return line.slice(0, Math.max(1, maxChars - 1)) + '…';
}
//# sourceMappingURL=ingress.js.map