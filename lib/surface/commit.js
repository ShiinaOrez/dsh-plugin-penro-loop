/**
 * Fail-closed validation and atomic DSH SurfaceOp commit layer for Penro Loop.
 *
 * Hardened invariants:
 * - Rejects nested PTC (`run_code`) calls fail-closed (native solo call required)
 * - Measures prospective framed summary + directory with `tokenMeter.estimateMessage`
 *   BEFORE applying the experimental non-shrinking rewrite guard
 * - Archives ALL replaced/deleted nodes (including summaries & corrections) in canonical order
 * - Revalidates cancellation, open turn/step ownership, solo call, exact surface seqs, and
 *   tool-pairing balance synchronously right before `session.append(...)` (zero async gap!)
 * - Checkpoints `soloAssistantSeq - 1` (balanced pre-edit log cursor, valid for DeepSeek wire!)
 * - Persists durable `pendingSelfElision` state in `SessionMetaRecord` and only clears after commit
 */
import { randomUUID } from 'node:crypto';
import { SessionLogOffset, SessionSeq, } from '@deepseek-ai/dsh-session';
import { createDeveloperMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import { toolPairingBalancedAfter, toolPairingBalancedBefore, } from '@deepseek-ai/dsh-compaction';
import { extractToolCalls, inspectLogLifecycle } from './mapper.js';
import { formatReceiptMessage, formatSummaryMessage, hasForbiddenDirectoryTag, } from '../prompts.js';
import { estimateTokens } from '../archive/line-codec.js';
const NODE_ID_RE = /^[rx][0-9]{6,}$/;
/**
 * Validate and atomically commit a `penro_context(action="replace")` edit
 * onto DSH's live session surface under the session's serialized metadata lock.
 */
export async function commitPenroReplace(params) {
    const { session, projection, tokenMeter, archiveStore, preset, changes, activeCallId, isNestedPtcCall, signal, } = params;
    signal?.throwIfAborted();
    if (isNestedPtcCall) {
        throw new Error('penro_context replace must be called directly as a solo native tool call (nested run_code/PTC invocations are unsupported).');
    }
    if (!Array.isArray(changes) || changes.length === 0) {
        throw new Error('penro_context replace requires at least one change entry.');
    }
    // 1. Validate solo-call invariant when invoked from a live tool call
    let soloAssistantSeq;
    if (activeCallId !== undefined) {
        const incompleteTail = projection.nodes.at(-1);
        if (!incompleteTail || incompleteTail.complete) {
            throw new Error('penro_context replace must run from an active pending tool call.');
        }
        const tailEvent = projection.eventsBySeq.get(incompleteTail.startSeq);
        if (!tailEvent || tailEvent.type !== 'assistant/message') {
            throw new Error('penro_context replace tail event is not an assistant/message.');
        }
        const calls = extractToolCalls(tailEvent.data.message.content);
        if (calls.length !== 1 || String(calls[0].id) !== activeCallId) {
            throw new Error('Call penro_context replace alone (no sibling tool calls in the same assistant turn).');
        }
        soloAssistantSeq = incompleteTail.startSeq;
    }
    // 2. Locate complete selectable nodes and latest GENUINE user request boundary
    const completeNodes = projection.nodes.filter(n => n.complete);
    const indexById = new Map();
    for (let i = 0; i < completeNodes.length; i += 1) {
        indexById.set(completeNodes[i].id, i);
    }
    let latestUserIdx = -1;
    for (let i = completeNodes.length - 1; i >= 0; i -= 1) {
        if (completeNodes[i].isUserRequest) {
            latestUserIdx = i;
            break;
        }
    }
    const validated = [];
    const surfaceOrder = session.surface.nodes;
    for (const change of changes) {
        if (!NODE_ID_RE.test(change.start_id)) {
            throw new Error(`Invalid start_id "${change.start_id}". Expected format r000001 or x000001.`);
        }
        const endId = change.end_id ?? change.start_id;
        if (!NODE_ID_RE.test(endId)) {
            throw new Error(`Invalid end_id "${endId}". Expected format r000001 or x000001.`);
        }
        if ((change.correction || change.override) && preset !== 'experimental') {
            throw new Error('correction and override flags are only available in the experimental preset.');
        }
        if (change.correction) {
            if (changes.length !== 1) {
                throw new Error('correction: true must be the sole entry in changes.');
            }
            if (change.end_id !== undefined && change.end_id !== change.start_id) {
                throw new Error('correction: true must target a single summary node.');
            }
            if (typeof change.text !== 'string' || change.text.trim().length === 0) {
                throw new Error('correction: true requires non-empty text.');
            }
        }
        if (change.text !== null) {
            if (typeof change.text !== 'string' || change.text.trim().length === 0) {
                throw new Error('Replacement text must be a non-empty string or null.');
            }
            if (hasForbiddenDirectoryTag(change.text)) {
                throw new Error('Replacement text must not contain <penro_directory> tags.');
            }
        }
        const startIdx = indexById.get(change.start_id);
        const endIdx = indexById.get(endId);
        if (startIdx === undefined) {
            throw new Error(`Node "${change.start_id}" is not an active complete node.`);
        }
        if (endIdx === undefined) {
            throw new Error(`Node "${endId}" is not an active complete node.`);
        }
        if (startIdx > endIdx) {
            throw new Error(`Range ${change.start_id}..${endId} is reversed.`);
        }
        const slice = completeNodes.slice(startIdx, endIdx + 1);
        if (change.correction) {
            if (slice.length !== 1 || slice[0].kind !== 'summary') {
                throw new Error(`correction: true requires targeting an active summary node (got ${change.start_id}).`);
            }
        }
        else if (latestUserIdx >= startIdx && latestUserIdx <= endIdx) {
            throw new Error(`Cannot replace or delete the latest user request (${completeNodes[latestUserIdx].id}).`);
        }
        const firstSeq = slice[0].startSeq;
        const lastSeq = slice[slice.length - 1].endSeq;
        const surfStart = surfaceOrder.indexOf(SessionSeq(firstSeq));
        const surfEnd = surfaceOrder.indexOf(SessionSeq(lastSeq));
        if (surfStart < 0 || surfEnd < 0 || surfStart > surfEnd) {
            throw new Error(`Range ${change.start_id}..${endId} does not map to a valid contiguous surface span.`);
        }
        if (surfStart === 0 && projection.eventsBySeq.get(firstSeq)?.type === 'system/message') {
            throw new Error('Cannot replace the protected system prompt head.');
        }
        if (!toolPairingBalancedBefore(session, SessionSeq(firstSeq))) {
            throw new Error(`Range start ${change.start_id} splits an active tool-call block.`);
        }
        if (!toolPairingBalancedAfter(session, SessionSeq(lastSeq))) {
            throw new Error(`Range end ${endId} splits an active tool-call block.`);
        }
        const exactSurfaceSeqs = surfaceOrder.slice(surfStart, surfEnd + 1).map(s => Number(s));
        let heuristicTokens = 0;
        let routeTokens = 0;
        for (const seq of exactSurfaceSeqs) {
            heuristicTokens += projection.heuristicTokensBySeq.get(seq) ?? 0;
            routeTokens += projection.tokensBySeq.get(seq) ?? 0;
        }
        validated.push({
            input: change,
            startIdx,
            endIdx,
            slice,
            startSeq: firstSeq,
            endSeq: lastSeq,
            surfaceSeqs: exactSurfaceSeqs,
            heuristicTokens,
            routeTokens,
        });
    }
    validated.sort((a, b) => a.startIdx - b.startIdx);
    for (let i = 1; i < validated.length; i += 1) {
        if (validated[i].startIdx <= validated[i - 1].endIdx) {
            throw new Error('Changes must specify disjoint ranges.');
        }
    }
    const hasPureDelete = validated.some(v => v.input.text === null);
    if (hasPureDelete && (projection.openTurn === null || projection.openStep === null)) {
        throw new Error('Pure deletion (text: null) requires an open agent turn and step; pass replacement summary text instead.');
    }
    const nonNullCount = validated.filter(v => v.input.text !== null).length;
    if (hasPureDelete && nonNullCount > 1) {
        throw new Error('Ambiguous batch: mixing text: null deletions with multiple summary replacements is disallowed. Pass one reconciled summary or delete in a separate call.');
    }
    const editId = `edit_${randomUUID().slice(0, 12)}`;
    // Last balanced pre-edit log position (strictly BEFORE solo editing assistant call!)
    const preEditCursorSeq = soloAssistantSeq !== undefined && soloAssistantSeq > 0
        ? soloAssistantSeq - 1
        : Math.max(0, Number(session.seq) - 1);
    return archiveStore.withSessionLock(session.id, async () => {
        signal?.throwIfAborted();
        const baseMeta = archiveStore.getOrCreateMeta(session.id);
        let meta = baseMeta;
        // ── Special path: Experimental prefix-preserving tail correction ────────
        if (validated.length === 1 && validated[0].input.correction) {
            const target = validated[0];
            const targetSummary = target.slice[0];
            const alloc = archiveStore.allocateNodeId(meta, 'x');
            meta = alloc.meta;
            const correctionId = alloc.id;
            const formatted = formatSummaryMessage({
                nodeId: correctionId,
                fromId: targetSummary.id,
                toId: targetSummary.id,
                summaryText: target.input.text,
                isCorrection: true,
            });
            const pending = soloAssistantSeq !== undefined && activeCallId !== undefined
                ? {
                    assistantSeq: soloAssistantSeq,
                    callId: activeCallId,
                    editId,
                    replacementText: formatted,
                    sourceKind: 'penro-summary',
                    nodeId: correctionId,
                    targetSummaryId: targetSummary.id,
                    checkpointCursorSeq: preEditCursorSeq,
                    activeTokensBefore: projection.totalTokens,
                    status: 'pending',
                }
                : undefined;
            // Persist durable pending correction intent (provenance is recorded ONLY when
            // applyPendingSelfElision actually installs the correction on the surface!)
            meta = {
                ...meta,
                ...(pending ? { pendingSelfElision: pending } : {}),
            };
            await archiveStore.saveMeta(meta);
            const receipt = `Scheduled tail correction ${correctionId} for ${targetSummary.id}.`;
            return {
                editId,
                receipt,
                createdNodeIds: [correctionId],
                removedRawTokens: 0,
                removedSummaryTokens: 0,
                newSummaryTokens: estimateTokens(formatted),
                includedCompletedTurn: false,
                includedActiveTurn: false,
                includedSummaryFold: false,
                kind: 'summary',
                pendingSelfElision: pending,
            };
        }
        // 4. Identify deleted nodes & single primary non-null summary for provenance transfer
        const deletedNodes = [];
        let primaryNonNullIdx = -1;
        for (let i = 0; i < validated.length; i += 1) {
            if (validated[i].input.text === null) {
                deletedNodes.push(...validated[i].slice);
            }
            else {
                primaryNonNullIdx = i;
            }
        }
        const deletedRouteTokensTotal = validated
            .filter(v => v.input.text === null)
            .reduce((acc, v) => acc + v.routeTokens, 0);
        // 5a-pre. Verify active tool call is still pending BEFORE touching archive storage
        if (activeCallId !== undefined) {
            const earlyLog = await session.readEvents(SessionLogOffset(0));
            if (earlyLog.some(ev => ev.type === 'tool/result' && String(ev.data.message.toolCallId) === activeCallId)) {
                throw new Error(`penro_context replace aborted: active tool call "${activeCallId}" has already settled.`);
            }
        }
        // 5a. Dry-run experimental non-shrinking rewrite guard BEFORE publishing ANY archive/catalog chunks!
        if (preset === 'experimental') {
            let dryMeta = meta;
            for (const v of validated) {
                for (const node of v.slice) {
                    const dryArch = await archiveStore.archiveNode(dryMeta, node, projection.rawJsonByNodeId.get(node.id), { dryRun: true });
                    dryMeta = dryArch.meta;
                }
            }
            const drySurface = session.surface.nodes;
            for (let idx = 0; idx < validated.length; idx += 1) {
                const v = validated[idx];
                if (v.input.text === null)
                    continue;
                const alloc = archiveStore.allocateNodeId(dryMeta, 'x');
                dryMeta = alloc.meta;
                const drySummaryId = alloc.id;
                const transferredDeleted = idx === primaryNonNullIdx ? deletedNodes : [];
                const orderedCovered = [...v.slice, ...transferredDeleted].sort((a, b) => drySurface.indexOf(SessionSeq(a.startSeq)) - drySurface.indexOf(SessionSeq(b.startSeq)));
                const dryDir = await archiveStore.buildDirectoryAndCatalog({
                    meta: dryMeta,
                    summaryNodeId: drySummaryId,
                    replacedNodes: orderedCovered,
                    rawJsonByNodeId: projection.rawJsonByNodeId,
                    dryRun: true,
                });
                dryMeta = dryDir.meta;
                if (!v.input.override && v.slice.length === 1 && v.slice[0].kind === 'summary') {
                    const firstNode = v.slice[0];
                    const lastNode = v.slice[v.slice.length - 1];
                    const dryFormatted = formatSummaryMessage({
                        nodeId: drySummaryId,
                        fromId: firstNode.id,
                        toId: lastNode.id,
                        summaryText: v.input.text,
                        directoryBlock: dryDir.inlineDirectoryBlock || undefined,
                    });
                    const dryMsg = createUserMessage({
                        content: [{ type: 'text', text: dryFormatted }],
                        source: { kind: 'penro-summary', nodeId: drySummaryId, editId },
                    });
                    const prospectiveTokens = tokenMeter.estimateMessage(dryMsg);
                    const removedBudget = v.routeTokens + (idx === primaryNonNullIdx ? deletedRouteTokensTotal : 0);
                    if (prospectiveTokens >= removedBudget) {
                        throw new Error(`Non-shrinking in-place rewrite of ${v.slice[0].id} blocked in experimental preset (~${prospectiveTokens} >= ~${removedBudget} tokens). Pass override: true to force or correction: true to append a prefix-preserving tail correction.`);
                    }
                }
            }
        }
        // 5b. Archive ALL source nodes (replaced + deleted, raw + summary) in CANONICAL order first
        //     so physical line numbers increase monotonically and never reverse!
        const allCanonicalNodes = [];
        for (const v of validated) {
            allCanonicalNodes.push(...v.slice);
        }
        for (const node of allCanonicalNodes) {
            const archived = await archiveStore.archiveNode(meta, node, projection.rawJsonByNodeId.get(node.id));
            meta = archived.meta;
        }
        // 6. Build prospective formatted summaries & directories, and apply experimental guard
        //    on the ACTUAL framed replacement message measured by `tokenMeter.estimateMessage`!
        const batchEvents = [];
        const createdNodeIds = [];
        const receiptParts = [];
        let removedRawTokens = 0;
        let removedSummaryTokens = 0;
        let newSummaryTokens = 0;
        let includedCompletedTurn = false;
        let includedActiveTurn = false;
        let includedSummaryFold = false;
        let summaryCountCreated = 0;
        let foldCountCreated = 0;
        let deletionCountCreated = 0;
        const pendingProvenance = [];
        // Re-read live lifecycle right before constructing & appending batch (ZERO async gap after this!)
        signal?.throwIfAborted();
        const freshLogEvents = await session.readEvents(SessionLogOffset(0));
        const freshLifecycle = inspectLogLifecycle(freshLogEvents);
        if (hasPureDelete) {
            if (freshLifecycle.openTurn === null ||
                freshLifecycle.openStep === null ||
                freshLifecycle.openTurn !== projection.openTurn ||
                freshLifecycle.openStep !== projection.openStep) {
                throw new Error('Pure deletion aborted fail-closed: the owning turn/step closed while archival was in progress.');
            }
        }
        // Verify solo call & exact surface spans still exist on the live surface
        const liveSurface = session.surface.nodes;
        if (soloAssistantSeq !== undefined && !liveSurface.includes(SessionSeq(soloAssistantSeq))) {
            throw new Error('penro_context replace aborted: active tool call no longer on surface.');
        }
        for (const v of validated) {
            const liveStart = liveSurface.indexOf(SessionSeq(v.startSeq));
            const liveEnd = liveSurface.indexOf(SessionSeq(v.endSeq));
            if (liveStart < 0 ||
                liveEnd < 0 ||
                liveEnd - liveStart + 1 !== v.surfaceSeqs.length ||
                v.surfaceSeqs.some((s, k) => Number(liveSurface[liveStart + k]) !== s)) {
                throw new Error(`Range ${v.input.start_id} changed on the session surface before commit.`);
            }
            if (!toolPairingBalancedBefore(session, SessionSeq(v.startSeq)) ||
                !toolPairingBalancedAfter(session, SessionSeq(v.endSeq))) {
                throw new Error(`Range ${v.input.start_id} became unbalanced before commit.`);
            }
        }
        // Now build directories/catalogs and validate experimental non-shrinking guard
        for (let idx = 0; idx < validated.length; idx += 1) {
            const v = validated[idx];
            const firstNode = v.slice[0];
            const lastNode = v.slice[v.slice.length - 1];
            const spanLabel = firstNode.id === lastNode.id ? firstNode.id : `${firstNode.id}-${lastNode.id}`;
            for (const node of v.slice) {
                if (node.kind === 'summary') {
                    removedSummaryTokens += node.tokens;
                    includedSummaryFold = true;
                }
                else {
                    removedRawTokens += node.tokens;
                }
            }
            if (latestUserIdx >= 0 && v.startIdx < latestUserIdx) {
                includedCompletedTurn = true;
            }
            if (latestUserIdx < 0 || v.endIdx > latestUserIdx) {
                includedActiveTurn = true;
            }
            batchEvents.push([
                'compaction/prune',
                {
                    shadowedRange: { start: SessionSeq(v.startSeq), end: SessionSeq(v.endSeq) },
                    shadowedSeqs: v.surfaceSeqs.map(s => SessionSeq(s)),
                    shadowedTokenCount: v.heuristicTokens,
                },
            ]);
            if (v.input.text === null) {
                const emptyDev = createDeveloperMessage({
                    content: [],
                    source: { kind: 'penro-delete', editId },
                });
                batchEvents.push([
                    'developer/message',
                    {
                        turn: freshLifecycle.openTurn,
                        step: freshLifecycle.openStep,
                        message: emptyDev,
                    },
                    {
                        surfaceOp: {
                            op: 'replace',
                            startSeq: SessionSeq(v.startSeq),
                            endSeq: SessionSeq(v.endSeq),
                        },
                        sourceEventSeqs: v.surfaceSeqs.map(s => SessionSeq(s)),
                    },
                ]);
                deletionCountCreated += 1;
                receiptParts.push(`Deleted ${spanLabel}`);
                continue;
            }
            const alloc = archiveStore.allocateNodeId(meta, 'x');
            meta = alloc.meta;
            const summaryId = alloc.id;
            const transferredDeleted = idx === primaryNonNullIdx ? deletedNodes : [];
            // Combine all covered nodes in canonical surface order for clean directory grouping
            const orderedCovered = [...v.slice, ...transferredDeleted].sort((a, b) => liveSurface.indexOf(SessionSeq(a.startSeq)) - liveSurface.indexOf(SessionSeq(b.startSeq)));
            const dirResult = await archiveStore.buildDirectoryAndCatalog({
                meta,
                summaryNodeId: summaryId,
                replacedNodes: orderedCovered,
                rawJsonByNodeId: projection.rawJsonByNodeId,
            });
            meta = dirResult.meta;
            const formattedSummary = formatSummaryMessage({
                nodeId: summaryId,
                fromId: firstNode.id,
                toId: lastNode.id,
                summaryText: v.input.text,
                directoryBlock: dirResult.inlineDirectoryBlock || undefined,
            });
            const summaryUserMsg = createUserMessage({
                content: [{ type: 'text', text: formattedSummary }],
                source: { kind: 'penro-summary', nodeId: summaryId, editId },
            });
            // Experimental non-shrinking rewrite guard measured on the ACTUAL framed summary message!
            if (preset === 'experimental' &&
                !v.input.override &&
                v.slice.length === 1 &&
                v.slice[0].kind === 'summary') {
                const prospectiveTokens = tokenMeter.estimateMessage(summaryUserMsg);
                const removedBudget = v.routeTokens + (idx === primaryNonNullIdx ? deletedRouteTokensTotal : 0);
                if (prospectiveTokens >= removedBudget) {
                    throw new Error(`Non-shrinking in-place rewrite of ${v.slice[0].id} blocked in experimental preset (~${prospectiveTokens} >= ~${removedBudget} tokens). Pass override: true to force or correction: true to append a prefix-preserving tail correction.`);
                }
            }
            const measuredSummaryTokens = preset === 'paper-v1'
                ? estimateTokens(v.input.text)
                : tokenMeter.estimateMessage(summaryUserMsg);
            newSummaryTokens += measuredSummaryTokens;
            createdNodeIds.push(summaryId);
            const batchEventIndex = batchEvents.length;
            batchEvents.push([
                'user/message',
                summaryUserMsg,
                {
                    surfaceOp: {
                        op: 'replace',
                        startSeq: SessionSeq(v.startSeq),
                        endSeq: SessionSeq(v.endSeq),
                    },
                    sourceEventSeqs: v.surfaceSeqs.map(s => SessionSeq(s)),
                },
            ]);
            const allSourceIds = orderedCovered.map(n => n.id);
            pendingProvenance.push({
                nodeId: summaryId,
                sources: allSourceIds,
                startId: firstNode.id,
                endId: lastNode.id,
                catalogId: dirResult.catalogId,
                entries: dirResult.entries,
                batchEventIndex,
            });
            if (orderedCovered.some(n => n.kind === 'summary')) {
                foldCountCreated += 1;
            }
            else {
                summaryCountCreated += 1;
            }
            receiptParts.push(`Replaced ${spanLabel} with ${summaryId}`);
        }
        // Final async lifecycle snapshot + pending-call verification BEFORE durable pre-commit save
        signal?.throwIfAborted();
        const preCommitLogEvents = await session.readEvents(SessionLogOffset(0));
        const preCommitLogLen = preCommitLogEvents.length;
        const preCommitLifecycle = inspectLogLifecycle(preCommitLogEvents);
        if (activeCallId !== undefined) {
            const alreadySettled = preCommitLogEvents.some(ev => ev.type === 'tool/result' && String(ev.data.message.toolCallId) === activeCallId);
            if (alreadySettled) {
                throw new Error(`penro_context replace aborted: active tool call "${activeCallId}" has already settled.`);
            }
        }
        if (hasPureDelete) {
            if (preCommitLifecycle.openTurn === null ||
                preCommitLifecycle.openStep === null ||
                preCommitLifecycle.openTurn !== projection.openTurn ||
                preCommitLifecycle.openStep !== projection.openStep) {
                throw new Error('Pure deletion aborted fail-closed: the owning turn/step closed before commit.');
            }
        }
        const receipt = `${receiptParts.join('; ')}.`;
        const pendingSelfElision = soloAssistantSeq !== undefined && activeCallId !== undefined
            ? {
                assistantSeq: soloAssistantSeq,
                callId: activeCallId,
                editId,
                replacementText: formatReceiptMessage(receipt),
                sourceKind: 'penro-receipt',
                status: 'pending',
            }
            : undefined;
        const estimatedActiveAfter = Math.max(0, projection.totalTokens - (removedRawTokens + removedSummaryTokens) + newSummaryTokens);
        const nowIso = new Date().toISOString();
        const plannedCpId = `v${String(meta.nextCheckpointSeq).padStart(6, '0')}`;
        const plannedProvenanceEntries = pendingProvenance.map(p => ({
            nodeId: p.nodeId,
            kind: 'summary',
            sources: [...p.sources],
            startId: p.startId,
            endId: p.endId,
            surfaceSeq: preCommitLogLen + p.batchEventIndex,
            ...(p.catalogId ? { catalogId: p.catalogId } : {}),
            directoryEntries: [...p.entries],
            createdAt: nowIso,
        }));
        const plannedCheckpoint = {
            checkpointId: plannedCpId,
            cursorSeq: preEditCursorSeq,
            kind: 'edit',
            label: receiptParts.join('; '),
            ...(pendingProvenance.length > 0 ? { summaryNodeId: pendingProvenance.at(-1).nodeId } : {}),
            activeTokensBefore: projection.totalTokens,
            activeTokensAfter: estimatedActiveAfter,
            createdAt: nowIso,
        };
        const stagedArchiveRecords = {};
        for (const [k, rec] of Object.entries(meta.archiveRecords)) {
            if (baseMeta.archiveRecords[k] !== rec) {
                stagedArchiveRecords[k] = rec;
            }
        }
        const pendingCommitIntent = {
            intentId: editId,
            kind: 'edit',
            createdAt: nowIso,
            provenanceEntries: plannedProvenanceEntries,
            checkpoint: plannedCheckpoint,
            stagedArchiveRecords,
            stagedNextHistoryLine: meta.nextHistoryLine,
            stagedNextNodeId: meta.nextNodeId,
            ...(pendingSelfElision ? { stagedPendingSelfElision: pendingSelfElision } : {}),
            editsDelta: 1,
            summariesDelta: summaryCountCreated,
            foldsDelta: foldCountCreated,
            deletionsDelta: deletionCountCreated,
        };
        // Stage durable WAL intent onto UNMODIFIED `baseMeta` BEFORE surface mutation so an abort
        // before `session.append` leaves ZERO newly indexed archive records or orphan self-elision!
        await archiveStore.saveMeta({
            ...baseMeta,
            pendingCommitIntent,
        });
        // ZERO async gap from here to `session.append`: re-check cancellation, log contiguity,
        // solo-call ownership, exact surface spans, and tool pairing synchronously, then commit!
        let committedEvents;
        try {
            signal?.throwIfAborted();
            if ((hasPureDelete || activeCallId !== undefined) && Number(session.seq) !== preCommitLogLen) {
                throw new Error('penro_context replace aborted fail-closed: session log advanced before atomic append.');
            }
            const finalSurface = session.surface.nodes;
            if (soloAssistantSeq !== undefined && !finalSurface.includes(SessionSeq(soloAssistantSeq))) {
                throw new Error('penro_context replace aborted: active tool call no longer on surface.');
            }
            for (const v of validated) {
                const sIdx = finalSurface.indexOf(SessionSeq(v.startSeq));
                const eIdx = finalSurface.indexOf(SessionSeq(v.endSeq));
                if (sIdx < 0 ||
                    eIdx < 0 ||
                    eIdx - sIdx + 1 !== v.surfaceSeqs.length ||
                    v.surfaceSeqs.some((s, k) => Number(finalSurface[sIdx + k]) !== s)) {
                    throw new Error(`Range ${v.input.start_id} changed on the session surface before commit.`);
                }
                if (!toolPairingBalancedBefore(session, SessionSeq(v.startSeq)) ||
                    !toolPairingBalancedAfter(session, SessionSeq(v.endSeq))) {
                    throw new Error(`Range ${v.input.start_id} became unbalanced before commit.`);
                }
            }
            // Atomic DSH surface commit (all-or-nothing)
            committedEvents = session.append(batchEvents);
        }
        catch (preAppendErr) {
            // Clear uncommitted intent cleanly; `baseMeta.archiveRecords` was never mutated!
            try {
                await archiveStore.saveMeta({ ...baseMeta, pendingCommitIntent: undefined });
            }
            catch {
                // Cold reconciliation will also discard uncommitted `pendingCommitIntent` cleanly
            }
            throw preAppendErr;
        }
        // Finalize post-commit provenance, checkpoint & ledger, clearing `pendingCommitIntent`.
        // Surface commit + durable `pendingCommitIntent` already succeeded, so a post-commit
        // metadata write failure will auto-reconcile on resume and MUST NOT misreport edit failure.
        for (let i = 0; i < pendingProvenance.length; i += 1) {
            const p = pendingProvenance[i];
            const committedEvent = committedEvents[p.batchEventIndex];
            const surfaceSeq = committedEvent ? Number(committedEvent.seq) : preEditCursorSeq;
            meta = archiveStore.recordProvenance(meta, {
                nodeId: p.nodeId,
                kind: 'summary',
                sources: p.sources,
                startId: p.startId,
                endId: p.endId,
                surfaceSeq,
                catalogId: p.catalogId,
                directoryEntries: [...p.entries],
                createdAt: nowIso,
            }, i === pendingProvenance.length - 1
                ? {
                    cursorSeq: preEditCursorSeq,
                    kind: 'edit',
                    label: receiptParts.join('; '),
                    summaryNodeId: p.nodeId,
                    activeTokensBefore: projection.totalTokens,
                    activeTokensAfter: estimatedActiveAfter,
                    createdAt: nowIso,
                }
                : undefined);
        }
        if (pendingProvenance.length === 0) {
            meta = {
                ...meta,
                nextCheckpointSeq: meta.nextCheckpointSeq + 1,
                checkpoints: [...meta.checkpoints, plannedCheckpoint],
            };
        }
        meta = {
            ...meta,
            ...(pendingSelfElision ? { pendingSelfElision } : {}),
            pendingCommitIntent: undefined,
            ledger: {
                ...meta.ledger,
                editsCompleted: meta.ledger.editsCompleted + 1,
                summariesCreated: meta.ledger.summariesCreated + summaryCountCreated,
                foldsCompleted: meta.ledger.foldsCompleted + foldCountCreated,
                deletionsCompleted: meta.ledger.deletionsCompleted + deletionCountCreated,
            },
        };
        try {
            await archiveStore.saveMeta(meta);
        }
        catch {
            // Durable `pendingCommitIntent` was already saved pre-commit and auto-reconciles on resume.
        }
        const kind = createdNodeIds.length === 0
            ? 'delete'
            : removedSummaryTokens > 0 && removedRawTokens > 0
                ? 'mixed-fold'
                : removedSummaryTokens > 0
                    ? 'fold'
                    : 'summary';
        return {
            editId,
            receipt,
            createdNodeIds,
            removedRawTokens,
            removedSummaryTokens,
            newSummaryTokens,
            includedCompletedTurn,
            includedActiveTurn,
            includedSummaryFold,
            kind,
            pendingSelfElision,
        };
    });
}
/**
 * Execute durable, idempotent deferred self-elision at the start of the next `agent/pre-step`:
 * - Matches ONLY a non-error `tool/result` belonging to `pending.callId`
 * - Replaces `[assistantSeq..toolResultSeq]` with `<penro_receipt>` or `<penro_correction>`
 * - Records `experimental` tail-correction provenance & checkpoint ONLY upon real surface install
 * - Marks/clears durable `pendingSelfElision` ONLY after `session.append` succeeds!
 */
export async function applyPendingSelfElision(params) {
    const { session, archiveStore, heuristicTokensBySeq } = params;
    return archiveStore.withSessionLock(session.id, async () => {
        let meta = archiveStore.getOrCreateMeta(session.id);
        const pending = meta.pendingSelfElision;
        if (!pending || pending.status !== 'pending')
            return 'abandoned';
        const surface = session.surface.nodes;
        const startIdx = surface.indexOf(SessionSeq(pending.assistantSeq));
        if (startIdx < 0) {
            // Check if THIS exact edit's replacement already landed on the surface (e.g. post-append saveMeta failed!)
            const laterEvents = await session.readEvents(SessionLogOffset(pending.assistantSeq));
            const installedEvent = laterEvents.find(ev => {
                if (ev.type !== 'user/message')
                    return false;
                const src = ev.data.source;
                return src?.editId === pending.editId;
            });
            if (installedEvent) {
                if (pending.sourceKind === 'penro-summary' &&
                    pending.nodeId &&
                    pending.targetSummaryId &&
                    !meta.provenance[pending.nodeId]) {
                    const tokensBefore = pending.activeTokensBefore ?? 0;
                    meta = archiveStore.recordProvenance(meta, {
                        nodeId: pending.nodeId,
                        kind: 'correction',
                        sources: [pending.targetSummaryId],
                        startId: pending.targetSummaryId,
                        endId: pending.targetSummaryId,
                        surfaceSeq: Number(installedEvent.seq),
                        directoryEntries: [],
                        createdAt: new Date().toISOString(),
                    }, {
                        cursorSeq: pending.checkpointCursorSeq ?? Math.max(0, pending.assistantSeq - 1),
                        kind: 'edit',
                        label: `Correction ${pending.nodeId} for ${pending.targetSummaryId}`,
                        summaryNodeId: pending.nodeId,
                        activeTokensBefore: tokensBefore,
                        activeTokensAfter: tokensBefore + estimateTokens(pending.replacementText),
                        createdAt: new Date().toISOString(),
                    });
                    meta = {
                        ...meta,
                        ledger: {
                            ...meta.ledger,
                            editsCompleted: meta.ledger.editsCompleted + 1,
                            summariesCreated: meta.ledger.summariesCreated + 1,
                        },
                    };
                }
                await archiveStore.saveMeta({ ...meta, pendingSelfElision: undefined });
                return 'applied';
            }
            // Shadowed by a later unrelated compaction or edit — clear idempotently
            await archiveStore.saveMeta({ ...meta, pendingSelfElision: undefined });
            return 'abandoned';
        }
        const events = await session.readEvents(SessionLogOffset(pending.assistantSeq));
        const bySeq = new Map(events.map(e => [Number(e.seq), e]));
        const assistantEvent = bySeq.get(pending.assistantSeq);
        if (!assistantEvent || assistantEvent.type !== 'assistant/message') {
            await archiveStore.saveMeta({ ...meta, pendingSelfElision: undefined });
            return 'abandoned';
        }
        let endIdx = startIdx;
        let matchedNonErrorResult = false;
        let matchedErrorResult = false;
        for (let i = startIdx + 1; i < surface.length; i += 1) {
            const seq = Number(surface[i]);
            const ev = bySeq.get(seq);
            if (!ev)
                break;
            if (ev.type === 'tool/result' && String(ev.data.message.toolCallId) === pending.callId) {
                if (ev.data.message.isError) {
                    matchedErrorResult = true;
                }
                else {
                    endIdx = i;
                    matchedNonErrorResult = true;
                }
                break;
            }
            if (ev.type === 'developer/message' && ev.data.message.content.length === 0) {
                endIdx = i;
                continue;
            }
            break;
        }
        // If the tool call actually failed with an error result, never replace it with a success receipt!
        if (matchedErrorResult) {
            await archiveStore.saveMeta({ ...meta, pendingSelfElision: undefined });
            return 'abandoned';
        }
        // If result hasn't landed yet, keep pending for retry on next step!
        if (!matchedNonErrorResult) {
            return 'skipped-pending';
        }
        const startSeq = surface[startIdx];
        const endSeq = surface[endIdx];
        if (!toolPairingBalancedBefore(session, startSeq) || !toolPairingBalancedAfter(session, endSeq)) {
            return 'skipped-pending';
        }
        const shadowedSeqs = surface.slice(startIdx, endIdx + 1);
        let shadowedTokenCount = 0;
        for (const s of shadowedSeqs) {
            shadowedTokenCount += heuristicTokensBySeq.get(Number(s)) ?? 0;
        }
        const replacementMsg = pending.sourceKind === 'penro-summary' && pending.nodeId
            ? createUserMessage({
                content: [{ type: 'text', text: pending.replacementText }],
                source: { kind: 'penro-summary', nodeId: pending.nodeId, editId: pending.editId },
            })
            : createUserMessage({
                content: [{ type: 'text', text: pending.replacementText }],
                source: { kind: 'penro-receipt', callId: pending.callId, editId: pending.editId },
            });
        const appended = session.append([
            [
                'compaction/prune',
                {
                    shadowedRange: { start: startSeq, end: endSeq },
                    shadowedSeqs: [...shadowedSeqs],
                    shadowedTokenCount,
                },
            ],
            [
                'user/message',
                replacementMsg,
                {
                    surfaceOp: { op: 'replace', startSeq, endSeq },
                    sourceEventSeqs: [...shadowedSeqs],
                },
            ],
        ]);
        // If this was an experimental tail correction, finalize its provenance & checkpoint NOW
        if (pending.sourceKind === 'penro-summary' && pending.nodeId && pending.targetSummaryId) {
            const replacementSeq = Number(appended[1].seq);
            const tokensBefore = pending.activeTokensBefore ?? 0;
            meta = archiveStore.recordProvenance(meta, {
                nodeId: pending.nodeId,
                kind: 'correction',
                sources: [pending.targetSummaryId],
                startId: pending.targetSummaryId,
                endId: pending.targetSummaryId,
                surfaceSeq: replacementSeq,
                directoryEntries: [],
                createdAt: new Date().toISOString(),
            }, {
                cursorSeq: pending.checkpointCursorSeq ?? Math.max(0, pending.assistantSeq - 1),
                kind: 'edit',
                label: `Correction ${pending.nodeId} for ${pending.targetSummaryId}`,
                summaryNodeId: pending.nodeId,
                activeTokensBefore: tokensBefore,
                activeTokensAfter: tokensBefore + estimateTokens(pending.replacementText),
                createdAt: new Date().toISOString(),
            });
            meta = {
                ...meta,
                ledger: {
                    ...meta.ledger,
                    editsCompleted: meta.ledger.editsCompleted + 1,
                    summariesCreated: meta.ledger.summariesCreated + 1,
                },
            };
        }
        // Clear pending self-elision ONLY after surface mutation succeeded
        await archiveStore.saveMeta({
            ...meta,
            pendingSelfElision: undefined,
        });
        return 'applied';
    });
}
//# sourceMappingURL=commit.js.map