/**
 * Transient Phase Map builder & `<penro_notice>` formatter
 * (arXiv:2612.27532, Section 3.3).
 *
 * Appended ONLY to the tail of an ephemeral outgoing LLM request (`RequestUserInput`)
 * so temporary guidance never enters persistent history or invalidates KV prefix cache.
 */
import { estimateTokens } from './archive/line-codec.js';
/**
 * Render the ephemeral `<penro_notice>` phase map when `decision.shouldNotify` is true.
 * Returns `undefined` when no advisory should be emitted.
 */
export function renderContextNotice(nodes, decision) {
    if (!decision.shouldNotify)
        return undefined;
    const mapText = buildNaturalContextMap(nodes, decision);
    const headline = buildHeadline(decision);
    const summaryCount = nodes.filter(n => n.complete && n.kind === 'summary').length;
    const lines = ['<penro_notice>', headline];
    if (summaryCount > 0 && !decision.foldOnly && decision.piggybackFold) {
        lines.push(`Summaries (${summaryCount} active): you may fold older summaries together with obsolete work in the same penro_context replace call (pass text: null on an earlier summary and reconciled text on a later span for non-adjacent folds).`);
    }
    lines.push('Current context map (in order; K = thousand tokens):');
    lines.push(mapText);
    lines.push('Use listed IDs directly when clear; use penro_context find if you need exact inner boundaries inside a work block or prior-user range. Call penro_context replace alone.');
    lines.push('</penro_notice>');
    return lines.join('\n');
}
/**
 * Build a token-budgeted overview of current active groups (`min(900, max(400, round(0.008 * W)))`).
 */
export function buildNaturalContextMap(nodes, decision) {
    const complete = nodes.filter(n => n.complete && n.kind !== 'receipt');
    if (complete.length === 0)
        return '(empty context)';
    const W = Math.max(8_000, decision.usableWindow);
    const mapTokenBudget = Math.min(900, Math.max(400, Math.round(0.008 * W)));
    const singleStageSplitMin = Math.max(12_000, Math.round(0.2 * W));
    const minTailTokens = Math.max(4_000, Math.round(0.08 * W));
    let activeUserIdx = -1;
    for (let i = complete.length - 1; i >= 0; i -= 1) {
        if (complete[i].kind === 'user') {
            activeUserIdx = i;
            break;
        }
    }
    const protectedStartIdx = decision.protectedTailStartId
        ? complete.findIndex(n => n.id === decision.protectedTailStartId)
        : -1;
    // Group into natural rows
    const rows = [];
    let i = 0;
    while (i < complete.length) {
        const node = complete[i];
        if (node.kind === 'summary') {
            rows.push({
                startId: node.id,
                endId: node.id,
                label: 'summary',
                tokens: node.tokens,
                cue: node.cue,
                kind: 'summary',
            });
            i += 1;
            continue;
        }
        if (node.kind === 'user') {
            // Collapse >= 3 consecutive prior user messages (before activeUserIdx)
            let j = i;
            while (j < complete.length && complete[j].kind === 'user' && j < activeUserIdx) {
                j += 1;
            }
            const runLen = j - i;
            if (runLen >= 3) {
                const slice = complete.slice(i, j);
                rows.push({
                    startId: slice[0].id,
                    endId: slice[slice.length - 1].id,
                    label: `prior-user-msgs (${runLen})`,
                    tokens: sumTokens(slice),
                    cue: 'use penro_context find if needed',
                    kind: 'prior-users',
                });
                i = j;
            }
            else {
                rows.push({
                    startId: node.id,
                    endId: node.id,
                    label: 'user',
                    tokens: node.tokens,
                    cue: node.cue,
                    kind: 'user',
                });
                i += 1;
            }
            continue;
        }
        // Contiguous work run (splitting at protectedStartIdx if inside the run)
        let j = i;
        while (j < complete.length && complete[j].kind === 'work') {
            if (j > i && j === protectedStartIdx)
                break;
            j += 1;
        }
        const workSlice = complete.slice(i, j);
        const isProtected = protectedStartIdx >= 0 && i >= protectedStartIdx;
        if (isProtected) {
            rows.push(makeWorkRow(workSlice, 'work (keep)', 'work-keep'));
        }
        else {
            const splitChunks = splitWorkSlice(workSlice, singleStageSplitMin, minTailTokens);
            for (const chunk of splitChunks) {
                rows.push(makeWorkRow(chunk, 'work', 'work'));
            }
        }
        i = j;
    }
    return enforceMapBudget(rows, mapTokenBudget);
}
function buildHeadline(decision) {
    const netK = formatK(decision.estimatedNetSavings);
    if (decision.reason === 'hard-urgent') {
        const headK = formatK(Math.max(0, decision.headroomTokens));
        return `Context space is low (~${headK} before host automatic compaction). Condense obsolete work now (est. ~${netK} net savings) while preserving active goals and key facts.`;
    }
    if (decision.reason === 'pricing-cliff') {
        const cliffK = formatK(Math.max(0, decision.cliffHeadroomTokens ?? 0));
        return `Context space is low (~${cliffK} before the configured pricing safety margin). Condensing obsolete work now (est. ~${netK} net savings) avoids a pricing-tier jump.`;
    }
    if (decision.foldOnly) {
        return `Multiple summaries are active; folding redundant summaries now saves roughly ~${netK} net tokens per future call. Skip if finishing soon.`;
    }
    return `Context cleanup advisory: condensing obsolete work now saves roughly ~${netK} net tokens per future call. Skip if finishing soon or too little is obsolete.`;
}
function makeWorkRow(slice, label, kind) {
    const first = slice[0];
    const last = slice[slice.length - 1];
    const cues = slice
        .map(n => n.cue)
        .filter(Boolean)
        .slice(0, 4)
        .join('; ');
    return {
        startId: first.id,
        endId: last.id,
        label,
        tokens: sumTokens(slice),
        cue: cues || `${slice.length} steps`,
        kind,
    };
}
function splitWorkSlice(slice, singleStageSplitMin, minTailTokens) {
    const total = sumTokens(slice);
    if (slice.length <= 2 || total < singleStageSplitMin) {
        return [[...slice]];
    }
    const midTarget = Math.max(minTailTokens, Math.floor(total / 2));
    let acc = 0;
    let splitAt = -1;
    for (let i = 0; i < slice.length - 1; i += 1) {
        acc += slice[i].tokens;
        if (acc >= midTarget && total - acc >= minTailTokens) {
            splitAt = i + 1;
            break;
        }
    }
    if (splitAt <= 0 || splitAt >= slice.length)
        return [[...slice]];
    return [slice.slice(0, splitAt), slice.slice(splitAt)];
}
function enforceMapBudget(initialRows, budget) {
    // Pass 1: progressively tighten cue length (56 -> 36 -> 24)
    for (const cueMax of [56, 36, 24]) {
        const rendered = renderRows(initialRows, cueMax);
        if (estimateTokens(rendered) <= budget)
            return rendered;
    }
    // Pass 2: merge adjacent unprotected `work` rows
    const merged = [];
    for (const row of initialRows) {
        const prev = merged.at(-1);
        if (row.kind === 'work' && prev?.kind === 'work') {
            merged[merged.length - 1] = {
                startId: prev.startId,
                endId: row.endId,
                label: 'work',
                tokens: prev.tokens + row.tokens,
                cue: `${prev.cue}; ${row.cue}`,
                kind: 'work',
            };
        }
        else {
            merged.push(row);
        }
    }
    const mergedRendered = renderRows(merged, 24);
    if (estimateTokens(mergedRendered) <= budget)
        return mergedRendered;
    // Pass 3: drop leading rows until within budget, keeping a clear omission marker
    const prefix = 'Earlier groups: use penro_context find for exact boundaries.';
    let drop = 1;
    while (drop < merged.length) {
        const candidate = `${prefix}\n${renderRows(merged.slice(drop), 24)}`;
        if (estimateTokens(candidate) <= budget)
            return candidate;
        drop += 1;
    }
    return `${prefix}\n${renderRows(merged.slice(-1), 24)}`;
}
function renderRows(rows, cueMax) {
    return rows
        .map(row => {
        const span = row.startId === row.endId ? row.startId : `${row.startId}..${row.endId}`;
        const tok = formatK(row.tokens);
        const cue = truncate(row.cue, cueMax);
        return `${span}  ${row.label}  ${tok}  ${cue}`;
    })
        .join('\n');
}
function truncate(text, max) {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= max)
        return clean;
    return clean.slice(0, Math.max(1, max - 1)) + '…';
}
function sumTokens(nodes) {
    let total = 0;
    for (const node of nodes)
        total += node.tokens;
    return total;
}
function formatK(tokens) {
    if (tokens >= 1000)
        return `${(tokens / 1000).toFixed(1)}K`;
    return `${tokens}`;
}
//# sourceMappingURL=context-map.js.map