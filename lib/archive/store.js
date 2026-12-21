/**
 * PenroArchiveStore: manages lossless line-indexed archives (A_t),
 * multi-level provenance directories & paginated catalogs (G_t),
 * offloaded tool outputs, version checkpoints, fork inheritance,
 * and per-session serialized mutations over `ctx.storageDomain`.
 */
import { createHash } from 'node:crypto';
import { encodeReadableLines, estimateTokens, recoverReadableBody } from './line-codec.js';
import { catalogKey, historyChunkKey, legacySessionKey, offloadKey, sessionKey, } from './domain.js';
const INLINE_DIRECTORY_BUDGET = 800;
const CATALOG_SECTION_BUDGET = 2048;
const SPAN_CHUNK_TARGET = 1000;
const SPAN_CHUNK_MAX = 2048;
const DEFAULT_RECALL_TOKEN_BUDGET = 6_000;
const HARD_RECALL_TOKEN_CAP = 12_000;
export function emptyLedger() {
    return {
        calls: 0,
        totalUncachedInputTokens: 0,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        totalOutputTokens: 0,
        estimatedCostUsd: 0,
        editsCompleted: 0,
        summariesCreated: 0,
        foldsCompleted: 0,
        deletionsCompleted: 0,
        offloadsCompleted: 0,
        offloadTokensSaved: 0,
        archiveRecalls: 0,
        timeTravelQueries: 0,
        advisoriesEmitted: 0,
    };
}
export class PenroArchiveStore {
    domain;
    /** Per-session FIFO promise chain preventing concurrent read-modify-write lost updates. */
    sessionLocks = new Map();
    constructor(domain) {
        this.domain = domain;
    }
    /**
     * Serialize all read-modify-write mutations for a single `sessionId`.
     * Guarantees no overlapping async callers can overwrite each other's updates
     * or allocate duplicate node/offload IDs.
     */
    async withSessionLock(sessionId, fn) {
        const sid = String(sessionId);
        const prev = this.sessionLocks.get(sid) ?? Promise.resolve();
        const next = prev.then(fn, fn);
        const settled = next.then(() => undefined, () => undefined);
        this.sessionLocks.set(sid, settled);
        try {
            return await next;
        }
        finally {
            if (this.sessionLocks.get(sid) === settled) {
                this.sessionLocks.delete(sid);
            }
        }
    }
    /** Wait until all queued metadata writes for `sessionId` settle. */
    async drainSession(sessionId) {
        const pending = this.sessionLocks.get(String(sessionId));
        if (pending)
            await pending;
    }
    /** Wait until all queued metadata writes across all sessions settle. */
    async drainAll() {
        await Promise.allSettled([...this.sessionLocks.values()]);
    }
    /**
     * Atomically read the freshest `SessionMetaRecord`, apply `updater`, and persist it
     * under the session's serialized write lock.
     */
    async mutateMeta(sessionId, updater) {
        return this.withSessionLock(sessionId, async () => {
            const current = this.getOrCreateMeta(sessionId);
            const { meta: updated, result } = await updater(current);
            await this.saveMeta(updated);
            return result;
        });
    }
    /**
     * Read a session's metadata record, verifying embedded `sessionId` ownership
     * to prevent any cross-session key aliasing. Falls back to legacy `s_<escaped>`
     * keys ONLY when embedded `sessionId === sid` matches verbatim.
     */
    getExistingMeta(sessionId) {
        const sid = String(sessionId);
        const existing = this.domain.table('sessions').get(sessionKey(sid));
        if (existing) {
            if (existing.sessionId !== sid) {
                throw new Error(`Penro storage ownership mismatch: expected session "${sid}", found "${existing.sessionId}".`);
            }
            return existing;
        }
        // Safe ownership-verified legacy v1 read migration (never aliases colliding IDs)
        const legacy = this.domain.table('sessions').get(legacySessionKey(sid));
        if (legacy && legacy.sessionId === sid) {
            return legacy;
        }
        return undefined;
    }
    getOrCreateMeta(sessionId) {
        const sid = String(sessionId);
        const existing = this.getExistingMeta(sid);
        if (existing)
            return existing;
        return {
            sessionId: sid,
            nextNodeId: 1,
            nextOffloadSeq: 1,
            nextCheckpointSeq: 1,
            nextHistoryLine: 1,
            seqToNodeId: {},
            archiveRecords: {},
            provenance: {},
            offloads: {},
            checkpoints: [],
            ledger: emptyLedger(),
        };
    }
    async saveMeta(meta) {
        await this.domain.table('sessions').put(sessionKey(meta.sessionId), meta);
    }
    /**
     * Initialize a seeded/forked child session and reconcile persistence skew against the durable DSH log:
     * - Reconciles `pendingCommitIntent` when JSONL committed ahead of metadata persistence
     * - Prunes stale seq/archive/provenance/checkpoint/offload entries beyond `currentLogLength` when
     *   metadata is ahead of a truncated/rolled-back JSONL log
     * - Copies authorized parent archive chunks, provenance, catalogs, checkpoints, and cut-filtered offloads
     * - For ordinary seeded forks lacking `parentSessionId`, advances `nextHistoryLine` strictly past all
     *   inherited `history.txt` directory references and marks `inheritedUnlinkedLinesUpTo` fail-closed
     * - Advances `nextNodeId` strictly past EVERY observed/inherited node ID
     */
    async initializeOrReconcileSession(params) {
        const sid = String(params.sessionId);
        return this.withSessionLock(sid, () => this.reconcileSessionUnlocked(params));
    }
    /**
     * Internal reconciliation body executed while ALREADY holding `withSessionLock(sessionId)`.
     * Callers that capture a live session snapshot under `withSessionLock` call this directly
     * so snapshot capture and metadata reconciliation share the exact same critical section.
     */
    async reconcileSessionUnlocked(params) {
        const sid = String(params.sessionId);
        let meta = this.getOrCreateMeta(sid);
        let dirty = false;
        let allEvents = params.readEvents
            ? await params.readEvents()
            : (params.allEvents ?? []);
        if (params.readEvents && params.getLiveLogLength) {
            for (let retry = 0; retry < 3 && allEvents.length < params.getLiveLogLength(); retry += 1) {
                allEvents = await params.readEvents();
            }
        }
        const liveLogLength = params.getLiveLogLength?.();
        const hasEvents = params.readEvents !== undefined || params.allEvents !== undefined;
        const cut = params.inheritedEventCount;
        const inheritedPrefix = cut > 0 ? allEvents.slice(0, cut) : [];
        // Scan inherited prefix for referenced `history.txt:a-b` lines, `tool-out/t<N>` offloads, & tool call IDs
        let maxInheritedHistoryLine = 0;
        let maxInheritedOffloadNum = 0;
        const inheritedCallIds = new Set();
        const scanTextForInheritedRefs = (text) => {
            for (const m of text.matchAll(/\bhistory\.txt:(\d+)-(\d+)\b/g)) {
                const hi = Math.max(Number(m[1]), Number(m[2]));
                if (Number.isSafeInteger(hi))
                    maxInheritedHistoryLine = Math.max(maxInheritedHistoryLine, hi);
            }
            for (const m of text.matchAll(/\btool-out\/t(\d+)\.(?:txt|json|jsonl)\b/g)) {
                const num = Number(m[1]);
                if (Number.isSafeInteger(num))
                    maxInheritedOffloadNum = Math.max(maxInheritedOffloadNum, num);
            }
        };
        for (const ev of inheritedPrefix) {
            if (ev.type === 'tool/call') {
                inheritedCallIds.add(String(ev.data.callId));
            }
            else if (ev.type === 'tool/result') {
                inheritedCallIds.add(String(ev.data.message.toolCallId));
                for (const block of ev.data.message.content) {
                    if (block.type === 'text')
                        scanTextForInheritedRefs(block.text);
                }
            }
            else if (ev.type === 'user/message') {
                for (const block of ev.data.content) {
                    if (block.type === 'text')
                        scanTextForInheritedRefs(block.text);
                }
            }
            else if (ev.type === 'assistant/message') {
                for (const block of ev.data.message.content) {
                    if (block.type === 'text')
                        scanTextForInheritedRefs(block.text);
                    else if (block.type === 'tool-call')
                        scanTextForInheritedRefs(block.arguments);
                }
            }
        }
        // 1. Copy authorized inherited parent archive prefix once for newly seeded child sessions
        if (params.parentSessionId && cut > 0 && meta.inheritedFrom === undefined) {
            const parentMeta = this.getExistingMeta(params.parentSessionId);
            if (parentMeta) {
                const inheritedSeqMap = {};
                for (const [seqStr, nodeId] of Object.entries(parentMeta.seqToNodeId)) {
                    if (Number(seqStr) < cut) {
                        inheritedSeqMap[seqStr] = nodeId;
                    }
                }
                const inheritedArchives = {};
                let maxEndLine = Math.max(meta.nextHistoryLine - 1, maxInheritedHistoryLine);
                for (const [nodeId, rec] of Object.entries(parentMeta.archiveRecords)) {
                    if (rec.surfaceSeqs.every(s => s < cut)) {
                        const parentChunk = this.domain
                            .table('history')
                            .get(historyChunkKey(params.parentSessionId, nodeId));
                        if (parentChunk &&
                            parentChunk.sessionId === params.parentSessionId &&
                            parentChunk.nodeId === nodeId) {
                            inheritedArchives[nodeId] = { ...rec, surfaceSeqs: [...rec.surfaceSeqs] };
                            maxEndLine = Math.max(maxEndLine, rec.endLine);
                            await this.domain.table('history').put(historyChunkKey(sid, nodeId), {
                                ...parentChunk,
                                sessionId: sid,
                                lines: [...parentChunk.lines],
                            });
                        }
                    }
                }
                const inheritedProvenance = {};
                for (const [nodeId, prov] of Object.entries(parentMeta.provenance)) {
                    if (prov.surfaceSeq < cut) {
                        inheritedProvenance[nodeId] = {
                            ...prov,
                            sources: [...prov.sources],
                            directoryEntries: prov.directoryEntries.map(e => ({ ...e })),
                        };
                        if (prov.catalogId) {
                            const parentCat = this.domain
                                .table('catalogs')
                                .get(catalogKey(params.parentSessionId, prov.catalogId));
                            if (parentCat &&
                                parentCat.sessionId === params.parentSessionId &&
                                parentCat.catalogId === prov.catalogId) {
                                await this.domain.table('catalogs').put(catalogKey(sid, prov.catalogId), {
                                    ...parentCat,
                                    sessionId: sid,
                                    entries: parentCat.entries.map(e => ({ ...e })),
                                });
                            }
                        }
                    }
                }
                // Strictly apply inherited cut to parent offloads (createdAtLogSeq < cut OR callId in inherited prefix)
                const inheritedOffloads = {};
                let maxOffloadNum = meta.nextOffloadSeq - 1;
                for (const [offloadId, offRec] of Object.entries(parentMeta.offloads)) {
                    const withinCut = offRec.createdAtLogSeq !== undefined
                        ? offRec.createdAtLogSeq < cut
                        : inheritedCallIds.has(offRec.callId);
                    if (!withinCut)
                        continue;
                    const parentBody = this.domain
                        .table('offloads')
                        .get(offloadKey(params.parentSessionId, offloadId));
                    if (parentBody &&
                        parentBody.sessionId === params.parentSessionId &&
                        parentBody.offloadId === offloadId) {
                        inheritedOffloads[offloadId] = { ...offRec };
                        const m = /^t(\d+)\./.exec(offloadId);
                        if (m)
                            maxOffloadNum = Math.max(maxOffloadNum, Number(m[1]));
                        await this.domain.table('offloads').put(offloadKey(sid, offloadId), {
                            ...parentBody,
                            sessionId: sid,
                            lines: [...parentBody.lines],
                        });
                    }
                }
                const inheritedCheckpoints = parentMeta.checkpoints
                    .filter(cp => cp.cursorSeq < cut)
                    .map(cp => ({ ...cp }));
                meta = {
                    ...meta,
                    nextNodeId: Math.max(meta.nextNodeId, parentMeta.nextNodeId),
                    nextOffloadSeq: Math.max(meta.nextOffloadSeq, maxOffloadNum + 1, maxInheritedOffloadNum + 1),
                    nextCheckpointSeq: Math.max(meta.nextCheckpointSeq, inheritedCheckpoints.length + 1),
                    nextHistoryLine: Math.max(meta.nextHistoryLine, maxEndLine + 1),
                    seqToNodeId: { ...inheritedSeqMap, ...meta.seqToNodeId },
                    archiveRecords: { ...inheritedArchives, ...meta.archiveRecords },
                    provenance: { ...inheritedProvenance, ...meta.provenance },
                    offloads: { ...inheritedOffloads, ...meta.offloads },
                    checkpoints: [...inheritedCheckpoints, ...meta.checkpoints],
                    inheritedFrom: {
                        parentSessionId: params.parentSessionId,
                        cutSeq: cut,
                    },
                };
                dirty = true;
            }
            else {
                // Parent metadata unavailable — reserve inherited line & offload space fail-closed
                meta = {
                    ...meta,
                    nextHistoryLine: Math.max(meta.nextHistoryLine, maxInheritedHistoryLine + 1),
                    nextOffloadSeq: Math.max(meta.nextOffloadSeq, maxInheritedOffloadNum + 1),
                    ...(maxInheritedHistoryLine > 0
                        ? {
                            inheritedUnlinkedLinesUpTo: Math.max(meta.inheritedUnlinkedLinesUpTo ?? 0, maxInheritedHistoryLine),
                        }
                        : {}),
                    ...(maxInheritedOffloadNum > 0
                        ? {
                            inheritedUnlinkedOffloadUpTo: Math.max(meta.inheritedUnlinkedOffloadUpTo ?? 0, maxInheritedOffloadNum),
                        }
                        : {}),
                    inheritedFrom: {
                        parentSessionId: params.parentSessionId,
                        cutSeq: cut,
                    },
                };
                dirty = true;
            }
        }
        else if ((params.isSeeded || cut > 0) &&
            !params.parentSessionId &&
            (maxInheritedHistoryLine > 0 || maxInheritedOffloadNum > 0)) {
            // Ordinary rc.4 fork without `meta.parentSession`: reserve inherited line & offload ranges
            // fail-closed so child archives/offloads can NEVER overwrite parent `history.txt:1-N` or `tool-out/t01.txt`!
            const nextLine = Math.max(meta.nextHistoryLine, maxInheritedHistoryLine + 1);
            const nextOffload = Math.max(meta.nextOffloadSeq, maxInheritedOffloadNum + 1);
            const unlinkedLinesUpTo = Math.max(meta.inheritedUnlinkedLinesUpTo ?? 0, maxInheritedHistoryLine);
            const unlinkedOffloadUpTo = Math.max(meta.inheritedUnlinkedOffloadUpTo ?? 0, maxInheritedOffloadNum);
            if (nextLine !== meta.nextHistoryLine ||
                nextOffload !== meta.nextOffloadSeq ||
                unlinkedLinesUpTo !== (meta.inheritedUnlinkedLinesUpTo ?? 0) ||
                unlinkedOffloadUpTo !== (meta.inheritedUnlinkedOffloadUpTo ?? 0)) {
                meta = {
                    ...meta,
                    nextHistoryLine: nextLine,
                    nextOffloadSeq: nextOffload,
                    ...(unlinkedLinesUpTo > 0 ? { inheritedUnlinkedLinesUpTo: unlinkedLinesUpTo } : {}),
                    ...(unlinkedOffloadUpTo > 0 ? { inheritedUnlinkedOffloadUpTo: unlinkedOffloadUpTo } : {}),
                };
                dirty = true;
            }
        }
        // 2. Reconcile unfinished `pendingCommitIntent` (JSONL ahead of metadata after post-commit save failure)
        if (meta.pendingCommitIntent && hasEvents) {
            const intent = meta.pendingCommitIntent;
            const committedSeqByNodeId = new Map();
            let intentCommitted = false;
            for (const ev of allEvents) {
                if (ev.type === 'user/message') {
                    const src = ev.data.source;
                    if ((intent.kind === 'edit' && src?.editId === intent.intentId) ||
                        (intent.kind === 'compaction' && src?.compactionId === intent.intentId)) {
                        intentCommitted = true;
                        const nid = typeof src?.nodeId === 'string' ? src.nodeId : intent.provenanceEntries[0]?.nodeId;
                        if (nid)
                            committedSeqByNodeId.set(nid, Number(ev.seq));
                    }
                }
                else if (ev.type === 'developer/message') {
                    const src = ev.data.message.source;
                    if (intent.kind === 'edit' && src?.editId === intent.intentId) {
                        intentCommitted = true;
                    }
                }
                else if (ev.type === 'compaction/end' && intent.kind === 'compaction' && ev.data.compactionId === intent.intentId && !ev.data.error) {
                    intentCommitted = true;
                }
            }
            if (intentCommitted) {
                let reconciled = {
                    ...meta,
                    ...(intent.stagedNextHistoryLine
                        ? { nextHistoryLine: Math.max(meta.nextHistoryLine, intent.stagedNextHistoryLine) }
                        : {}),
                    ...(intent.stagedNextNodeId
                        ? { nextNodeId: Math.max(meta.nextNodeId, intent.stagedNextNodeId) }
                        : {}),
                    ...(intent.stagedArchiveRecords
                        ? {
                            archiveRecords: {
                                ...meta.archiveRecords,
                                ...intent.stagedArchiveRecords,
                            },
                        }
                        : {}),
                    ...(intent.stagedPendingSelfElision && !meta.pendingSelfElision
                        ? { pendingSelfElision: intent.stagedPendingSelfElision }
                        : {}),
                };
                for (const prov of intent.provenanceEntries) {
                    if (!reconciled.provenance[prov.nodeId]) {
                        const actualSeq = committedSeqByNodeId.get(prov.nodeId) ?? prov.surfaceSeq;
                        reconciled = {
                            ...reconciled,
                            provenance: {
                                ...reconciled.provenance,
                                [prov.nodeId]: { ...prov, surfaceSeq: actualSeq },
                            },
                        };
                    }
                }
                if (intent.checkpoint) {
                    const cp = intent.checkpoint;
                    const alreadyHasCp = reconciled.checkpoints.some(c => c.checkpointId === cp.checkpointId || (c.cursorSeq === cp.cursorSeq && c.label === cp.label));
                    if (!alreadyHasCp) {
                        reconciled = {
                            ...reconciled,
                            nextCheckpointSeq: Math.max(reconciled.nextCheckpointSeq, reconciled.checkpoints.length + 2),
                            checkpoints: [...reconciled.checkpoints, cp],
                        };
                    }
                }
                meta = {
                    ...reconciled,
                    pendingCommitIntent: undefined,
                    ledger: {
                        ...reconciled.ledger,
                        calls: reconciled.ledger.calls + (intent.billedCallsDelta ?? 0),
                        totalUncachedInputTokens: reconciled.ledger.totalUncachedInputTokens + (intent.billedUncachedDelta ?? 0),
                        totalCacheReadTokens: reconciled.ledger.totalCacheReadTokens + (intent.billedCacheReadDelta ?? 0),
                        totalCacheWriteTokens: reconciled.ledger.totalCacheWriteTokens + (intent.billedCacheWriteDelta ?? 0),
                        totalOutputTokens: reconciled.ledger.totalOutputTokens + (intent.billedOutputDelta ?? 0),
                        estimatedCostUsd: reconciled.ledger.estimatedCostUsd + (intent.billedCostUsdDelta ?? 0),
                        editsCompleted: reconciled.ledger.editsCompleted + intent.editsDelta,
                        summariesCreated: reconciled.ledger.summariesCreated + intent.summariesDelta,
                        foldsCompleted: reconciled.ledger.foldsCompleted + intent.foldsDelta,
                        deletionsCompleted: reconciled.ledger.deletionsCompleted + intent.deletionsDelta,
                    },
                };
                dirty = true;
            }
            else if (liveLogLength === undefined || allEvents.length >= liveLogLength) {
                // Intent never reached JSONL (verified against non-lagging log) — discard cleanly
                meta = { ...meta, pendingCommitIntent: undefined };
                dirty = true;
            }
        }
        // 3. Reconcile metadata AHEAD of durable JSONL (crash/truncation rollback)
        const effectiveLogLen = params.readEvents !== undefined
            ? Math.max(allEvents.length, liveLogLength ?? 0)
            : params.currentLogLength !== undefined
                ? Math.max(params.currentLogLength, liveLogLength ?? 0)
                : undefined;
        if (effectiveLogLen !== undefined) {
            const logLen = effectiveLogLen;
            let pruned = false;
            const nextSeqMap = {};
            for (const [seqStr, nodeId] of Object.entries(meta.seqToNodeId)) {
                if (Number(seqStr) < logLen)
                    nextSeqMap[seqStr] = nodeId;
                else
                    pruned = true;
            }
            const nextArchives = {};
            for (const [nodeId, rec] of Object.entries(meta.archiveRecords)) {
                if (rec.surfaceSeqs.every(s => s < logLen))
                    nextArchives[nodeId] = rec;
                else
                    pruned = true;
            }
            const nextProv = {};
            for (const [nodeId, prov] of Object.entries(meta.provenance)) {
                if (prov.surfaceSeq < logLen)
                    nextProv[nodeId] = prov;
                else
                    pruned = true;
            }
            const nextCheckpoints = meta.checkpoints.filter(cp => cp.cursorSeq < logLen);
            if (nextCheckpoints.length !== meta.checkpoints.length)
                pruned = true;
            const nextOffloads = {};
            for (const [offId, offRec] of Object.entries(meta.offloads)) {
                if (offRec.createdAtLogSeq === undefined || offRec.createdAtLogSeq < logLen) {
                    nextOffloads[offId] = offRec;
                }
                else {
                    pruned = true;
                }
            }
            if (pruned) {
                meta = {
                    ...meta,
                    seqToNodeId: nextSeqMap,
                    archiveRecords: nextArchives,
                    provenance: nextProv,
                    checkpoints: nextCheckpoints,
                    offloads: nextOffloads,
                };
                dirty = true;
            }
        }
        // 4. Always ensure nextNodeId is strictly above EVERY observed node ID on surface & archive
        let maxNumericId = meta.nextNodeId - 1;
        const scanId = (id) => {
            const m = /^[rx](\d+)$/.exec(id);
            if (m)
                maxNumericId = Math.max(maxNumericId, Number(m[1]));
        };
        for (const id of params.observedNodeIds)
            scanId(id);
        for (const id of Object.keys(meta.archiveRecords))
            scanId(id);
        for (const id of Object.keys(meta.provenance))
            scanId(id);
        for (const id of Object.values(meta.seqToNodeId))
            scanId(id);
        if (maxNumericId + 1 > meta.nextNodeId) {
            meta = { ...meta, nextNodeId: maxNumericId + 1 };
            dirty = true;
        }
        if (dirty) {
            await this.saveMeta(meta);
        }
        return meta;
    }
    /** Allocate a fresh monotonic node ID (`r000001` or `x000001`). */
    allocateNodeId(meta, prefix) {
        const seq = meta.nextNodeId;
        const id = `${prefix}${String(seq).padStart(6, '0')}`;
        return {
            id,
            meta: { ...meta, nextNodeId: seq + 1 },
        };
    }
    /** Ensure every raw atomic group anchored at `startSeq` has a stable `rXXXXXX` ID. */
    ensureRawNodeId(meta, startSeq) {
        const k = String(startSeq);
        const existing = meta.seqToNodeId[k];
        if (existing) {
            return { id: existing, meta, allocated: false };
        }
        const alloc = this.allocateNodeId(meta, 'r');
        return {
            id: alloc.id,
            meta: {
                ...alloc.meta,
                seqToNodeId: { ...alloc.meta.seqToNodeId, [k]: alloc.id },
            },
            allocated: true,
        };
    }
    /**
     * Append a complete node verbatim to the line-indexed archive (`history.txt` equivalent)
     * if not already archived with identical contentHash & surfaceSeqs.
     * When `dryRun` is true, computes exact line allocation in memory without publishing to storage.
     */
    async archiveNode(meta, node, rawMessagesJson, options) {
        const contentHash = createHash('sha256')
            .update(JSON.stringify([node.surfaceSeqs, node.visibleText, rawMessagesJson ?? '']), 'utf8')
            .digest('hex')
            .slice(0, 32);
        const revision = createHash('sha256').update(node.visibleText, 'utf8').digest('hex').slice(0, 16);
        const existing = meta.archiveRecords[node.id];
        if (existing &&
            existing.revision === revision &&
            (existing.contentHash === undefined || existing.contentHash === contentHash) &&
            existing.surfaceSeqs.length === node.surfaceSeqs.length &&
            existing.surfaceSeqs.every((s, idx) => s === node.surfaceSeqs[idx])) {
            return { record: existing, meta };
        }
        const bodyLines = encodeReadableLines(node.visibleText);
        const header = `@@ ${node.id} revision=${revision} body_lines=${bodyLines.length}`;
        const fullLines = [header, ...bodyLines];
        const startLine = meta.nextHistoryLine;
        const endLine = startLine + fullLines.length - 1;
        const record = {
            nodeId: node.id,
            revision,
            contentHash,
            startLine,
            endLine,
            bodyLineCount: bodyLines.length,
            tokens: node.tokens,
            cue: node.cue,
            surfaceSeqs: [...node.surfaceSeqs],
        };
        if (!options?.dryRun) {
            await this.domain.table('history').put(historyChunkKey(meta.sessionId, node.id), {
                sessionId: meta.sessionId,
                nodeId: node.id,
                startLine,
                endLine,
                lines: fullLines,
                ...(rawMessagesJson ? { rawMessagesJson } : {}),
            });
        }
        const updatedMeta = {
            ...meta,
            nextHistoryLine: endLine + 1,
            archiveRecords: {
                ...meta.archiveRecords,
                [node.id]: record,
            },
        };
        return { record, meta: updatedMeta };
    }
    /**
     * Build `<penro_directory>` entries covering replaced & transferred deleted nodes:
     * - Archives ALL nodes (including raw nodes, summaries, and corrections) verbatim in canonical order
     * - Inherits prior directory entries when folding existing summaries (and keeps a verbatim
     *   pointer for summaries/corrections that have empty directory entries!)
     * - Flushes raw directory batches whenever archive lines are non-contiguous (`startLine !== prev.endLine + 1`),
     *   making reversed spans like `history.txt:5-4` impossible.
     * - Paginates into `catalog/<summaryId>.md` when inline directory exceeds 800 tokens.
     */
    async buildDirectoryAndCatalog(params) {
        let meta = params.meta;
        const allNodes = [...params.replacedNodes, ...(params.extraDeletedNodes ?? [])];
        const collectedEntries = [];
        let rawBatch = [];
        const flushRawBatch = () => {
            if (rawBatch.length === 0)
                return;
            const first = rawBatch[0];
            const last = rawBatch[rawBatch.length - 1];
            const totalTokens = rawBatch.reduce((acc, item) => acc + item.record.tokens, 0);
            const firstId = first.node.id;
            const lastId = last.node.id;
            const idSpan = firstId === lastId ? firstId : `${firstId}-${lastId}`;
            const cues = rawBatch
                .map(item => item.record.cue)
                .filter(Boolean)
                .slice(0, 3)
                .join('; ');
            const cueLabel = cues
                ? `${truncate(cues, 80)} (~${formatK(totalTokens)} tok) · ${idSpan}`
                : `${idSpan} (~${formatK(totalTokens)} tok)`;
            collectedEntries.push({
                cue: cueLabel,
                groupCount: rawBatch.length,
                ref: `history.txt:${first.record.startLine}-${last.record.endLine}`,
                firstLine: first.record.startLine,
                lastLine: last.record.endLine,
                tokens: totalTokens,
            });
            rawBatch = [];
        };
        for (const node of allNodes) {
            // Archive EVERY removed node verbatim (including summaries & corrections)
            const archived = await this.archiveNode(meta, node, params.rawJsonByNodeId?.get(node.id), {
                dryRun: params.dryRun,
            });
            meta = archived.meta;
            if (node.kind === 'summary') {
                flushRawBatch();
                const prior = meta.provenance[node.id];
                let inheritedCount = 0;
                if (prior) {
                    if (prior.catalogId) {
                        const page = this.domain.table('catalogs').get(catalogKey(meta.sessionId, prior.catalogId));
                        if (page && page.sessionId === meta.sessionId && page.entries.length > 0) {
                            collectedEntries.push(...page.entries.map(e => ({ ...e })));
                            inheritedCount = page.entries.length;
                        }
                    }
                    if (inheritedCount === 0 && prior.directoryEntries.length > 0) {
                        collectedEntries.push(...prior.directoryEntries.map(e => ({ ...e })));
                        inheritedCount = prior.directoryEntries.length;
                    }
                }
                // Always retain a pointer to corrections or summaries with no child directory entries
                if (inheritedCount === 0 || prior?.kind === 'correction') {
                    rawBatch.push({ record: archived.record, node });
                    flushRawBatch();
                }
                continue;
            }
            const prev = rawBatch.at(-1);
            const batchTokens = rawBatch.reduce((acc, item) => acc + item.record.tokens, 0);
            const isContiguous = prev === undefined || archived.record.startLine === prev.record.endLine + 1;
            if (rawBatch.length > 0 &&
                (!isContiguous ||
                    batchTokens + archived.record.tokens > SPAN_CHUNK_MAX ||
                    (batchTokens >= SPAN_CHUNK_TARGET && rawBatch.length >= 2))) {
                flushRawBatch();
            }
            rawBatch.push({ record: archived.record, node });
        }
        flushRawBatch();
        const inlineLines = collectedEntries.map(e => `- ${e.cue} [${e.groupCount}] -> ${e.ref}`);
        const inlineBlock = inlineLines.length > 0
            ? ['<penro_directory>', ...inlineLines, '</penro_directory>'].join('\n')
            : '';
        const inlineTokens = estimateTokens(inlineBlock);
        if (inlineTokens <= INLINE_DIRECTORY_BUDGET || collectedEntries.length <= 1) {
            return {
                meta,
                entries: collectedEntries,
                inlineDirectoryBlock: inlineBlock,
                directoryTokens: inlineTokens,
            };
        }
        // Paginate into catalog/<summaryNodeId>.md (<= 2048-token sections)
        const sections = [];
        let sectionIdx = 1;
        let currentSectionLines = [];
        let currentSectionTokens = 0;
        for (const entry of collectedEntries) {
            const line = `- ${entry.cue} [${entry.groupCount}] -> ${entry.ref}`;
            const lineTok = estimateTokens(line);
            if (currentSectionLines.length > 0 && currentSectionTokens + lineTok > CATALOG_SECTION_BUDGET) {
                sections.push(`## ${sectionIdx}: spans\n${currentSectionLines.join('\n')}`);
                sectionIdx += 1;
                currentSectionLines = [];
                currentSectionTokens = 0;
            }
            currentSectionLines.push(line);
            currentSectionTokens += lineTok;
        }
        if (currentSectionLines.length > 0) {
            sections.push(`## ${sectionIdx}: spans\n${currentSectionLines.join('\n')}`);
        }
        const markdown = `# Penro Archive Catalog (${params.summaryNodeId})\n\n${sections.join('\n\n')}\n`;
        if (!params.dryRun) {
            await this.domain.table('catalogs').put(catalogKey(meta.sessionId, params.summaryNodeId), {
                sessionId: meta.sessionId,
                catalogId: params.summaryNodeId,
                markdown,
                entries: collectedEntries.map(e => ({ ...e })),
            });
        }
        const totalGroups = collectedEntries.reduce((acc, e) => acc + e.groupCount, 0);
        const compactBlock = [
            '<penro_directory>',
            `- Archive catalog (${collectedEntries.length} spans) [${totalGroups}] -> catalog/${params.summaryNodeId}.md`,
            '</penro_directory>',
        ].join('\n');
        return {
            meta,
            entries: collectedEntries,
            catalogId: params.summaryNodeId,
            inlineDirectoryBlock: compactBlock,
            directoryTokens: estimateTokens(compactBlock),
        };
    }
    /** Record a newly created summary/correction provenance record and version checkpoint. */
    recordProvenance(meta, record, checkpoint) {
        let nextMeta = {
            ...meta,
            provenance: {
                ...meta.provenance,
                [record.nodeId]: record,
            },
        };
        if (checkpoint) {
            const cpId = `v${String(nextMeta.nextCheckpointSeq).padStart(6, '0')}`;
            nextMeta = {
                ...nextMeta,
                nextCheckpointSeq: nextMeta.nextCheckpointSeq + 1,
                checkpoints: [...nextMeta.checkpoints, { ...checkpoint, checkpointId: cpId }],
            };
        }
        return nextMeta;
    }
    /**
     * Atomically allocate the next `t<NN>.ext` offload handle under the session lock
     * so overlapping async/PTC offloads never collide on handle numbers.
     */
    async allocateOffloadId(sessionId, format) {
        return this.mutateMeta(sessionId, meta => {
            const seq = meta.nextOffloadSeq;
            const ext = format === 'json' ? 'json' : format === 'ndjson' ? 'jsonl' : 'txt';
            const offloadId = `t${String(seq).padStart(2, '0')}.${ext}`;
            return {
                meta: { ...meta, nextOffloadSeq: seq + 1 },
                result: offloadId,
            };
        });
    }
    /** Store a verbatim offloaded tool output under a pre-allocated or newly allocated `t<NN>` handle. */
    async commitOffload(params) {
        return this.withSessionLock(params.sessionId, async () => {
            const meta = this.getOrCreateMeta(params.sessionId);
            const ext = params.format === 'json' ? 'json' : params.format === 'ndjson' ? 'jsonl' : 'txt';
            const offloadId = params.offloadId ?? `t${String(meta.nextOffloadSeq).padStart(2, '0')}.${ext}`;
            const nextOffloadSeq = params.offloadId ? meta.nextOffloadSeq : meta.nextOffloadSeq + 1;
            const lines = encodeReadableLines(params.fullText);
            await this.domain.table('offloads').put(offloadKey(meta.sessionId, offloadId), {
                sessionId: meta.sessionId,
                offloadId,
                lines,
            });
            const record = {
                offloadId,
                toolName: params.toolName,
                callId: params.callId,
                format: params.format,
                fullTokens: params.fullTokens,
                previewTokens: params.previewTokens,
                bytes: Buffer.byteLength(params.fullText, 'utf8'),
                ...(params.createdAtLogSeq !== undefined ? { createdAtLogSeq: params.createdAtLogSeq } : {}),
                spillLocator: params.spillLocator,
                retrievalHint: params.retrievalHint,
                createdAt: new Date().toISOString(),
            };
            const updatedMeta = {
                ...meta,
                nextOffloadSeq,
                offloads: {
                    ...meta.offloads,
                    [offloadId]: record,
                },
                ledger: {
                    ...meta.ledger,
                    offloadsCompleted: meta.ledger.offloadsCompleted + 1,
                    offloadTokensSaved: meta.ledger.offloadTokensSaved + Math.max(0, params.fullTokens - params.previewTokens),
                },
            };
            await this.saveMeta(updatedMeta);
            return record;
        });
    }
    /** Save policy controller snapshot atomically under the session lock. */
    async persistPolicySnapshot(sessionId, snapshot) {
        await this.mutateMeta(sessionId, meta => ({
            meta: { ...meta, policy: snapshot },
            result: undefined,
        }));
    }
    /**
     * Sandbox-safe, token-budgeted reader for `penro_context(action="read")`.
     * - Validates positive integer bounds & rejects reversed ranges (`endLine < startLine`)
     * - Enforces an aggregate token cap (`min(maxTokens, 12000)`) so a single recall
     *   cannot blow up the active window with an unsplittable atomic tool block
     * - Explicitly reports `outOfRange: true` when `startLine > totalLines`
     * - Throws archive-integrity error if a referenced history chunk is missing
     */
    readArchive(params) {
        const sid = String(params.sessionId);
        const meta = this.getOrCreateMeta(sid);
        const maxLines = Math.min(400, Math.max(1, params.maxLines ?? 120));
        const maxTokens = Math.min(HARD_RECALL_TOKEN_CAP, Math.max(64, params.maxTokens ?? DEFAULT_RECALL_TOKEN_BUDGET));
        const charOffset = params.charOffset ?? 0;
        if (!Number.isSafeInteger(charOffset) || charOffset < 0) {
            throw new Error(`Invalid char_offset (${charOffset}): must be a non-negative integer.`);
        }
        const rawTarget = params.target.trim().replace(/^\.?penro\//, '');
        let targetPath = rawTarget;
        let startLine = params.startLine;
        let endLine = params.endLine;
        const rangeMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(rawTarget);
        if (rangeMatch) {
            targetPath = rangeMatch[1];
            if (startLine === undefined)
                startLine = Number(rangeMatch[2]);
            if (endLine === undefined && rangeMatch[3])
                endLine = Number(rangeMatch[3]);
        }
        const reqStart = startLine ?? 1;
        if (!Number.isSafeInteger(reqStart) || reqStart < 1) {
            throw new Error(`Invalid start_line (${reqStart}): must be a positive integer.`);
        }
        if (endLine !== undefined) {
            if (!Number.isSafeInteger(endLine) || endLine < 1) {
                throw new Error(`Invalid end_line (${endLine}): must be a positive integer.`);
            }
            if (endLine < reqStart) {
                throw new Error(`Invalid line range ${reqStart}-${endLine}: end_line must be >= start_line.`);
            }
        }
        // 1. Catalog file: `catalog/<id>.md` (must be referenced by active session provenance!)
        const catalogMatch = /^catalog\/(x\d{6,})(?:\.md)?$/.exec(targetPath);
        if (catalogMatch) {
            const catId = catalogMatch[1];
            const catalogReferenced = Object.values(meta.provenance).some(p => p.catalogId === catId);
            const page = catalogReferenced ? this.domain.table('catalogs').get(catalogKey(sid, catId)) : undefined;
            if (!page || page.sessionId !== sid || page.catalogId !== catId) {
                throw new Error(`Penro archive catalog not found: ${targetPath}`);
            }
            const allLines = page.markdown.split('\n');
            return sliceLinesBudgeted(`catalog/${catId}.md`, allLines, reqStart, endLine, maxLines, maxTokens, charOffset);
        }
        // 2. Offloaded tool output: `tool-out/t01.txt` or `t01.txt` (must be indexed in `meta.offloads`!)
        const offloadMatch = /^(?:tool-out\/)?(t(\d+)\.(?:txt|json|jsonl))$/.exec(targetPath);
        if (offloadMatch) {
            const offloadId = offloadMatch[1];
            const offloadNum = Number(offloadMatch[2]);
            if (!meta.offloads[offloadId]) {
                if (meta.inheritedUnlinkedOffloadUpTo && offloadNum <= meta.inheritedUnlinkedOffloadUpTo) {
                    throw new Error(`Penro offload lineage unavailable: tool-out/${offloadId} belongs to a fork parent session that was not linked via header.parentSession.`);
                }
                throw new Error(`Penro offloaded tool output not found: ${targetPath}`);
            }
            const stored = this.domain.table('offloads').get(offloadKey(sid, offloadId));
            if (!stored || stored.sessionId !== sid || stored.offloadId !== offloadId) {
                throw new Error(`Penro offloaded tool output not found: ${targetPath}`);
            }
            const lines = params.decodeBody ? recoverReadableBody(stored.lines).split('\n') : stored.lines;
            return sliceLinesBudgeted(`tool-out/${offloadId}`, lines, reqStart, endLine, maxLines, maxTokens, charOffset);
        }
        // 3. Direct node ID lookup: `r000001` or `x000005` (must be active in `meta.archiveRecords` so
        //    rollback-pruned or aborted orphan chunks can NEVER be read back!)
        if (/^[rx]\d{6,}$/.test(targetPath)) {
            if (!meta.archiveRecords[targetPath]) {
                throw new Error(`Penro archived node not found: ${targetPath}`);
            }
            const chunk = this.domain.table('history').get(historyChunkKey(sid, targetPath));
            if (!chunk || chunk.sessionId !== sid || chunk.nodeId !== targetPath) {
                throw new Error(`Penro archived node not found: ${targetPath}`);
            }
            const lines = params.decodeBody
                ? [chunk.lines[0] ?? '', ...recoverReadableBody(chunk.lines.slice(1)).split('\n')]
                : chunk.lines;
            return sliceLinesBudgeted(`history.txt (${targetPath}, lines ${chunk.startLine}-${chunk.endLine})`, lines, reqStart, endLine, maxLines, maxTokens, charOffset);
        }
        // 4. Global `history.txt` line-range query across chunks
        if (targetPath === 'history.txt' || targetPath === 'history') {
            if (meta.inheritedUnlinkedLinesUpTo && reqStart <= meta.inheritedUnlinkedLinesUpTo) {
                throw new Error(`Penro archive lineage unavailable: history.txt lines 1-${meta.inheritedUnlinkedLinesUpTo} belong to a fork parent session that was not linked via header.parentSession.`);
            }
            const records = Object.values(meta.archiveRecords).sort((a, b) => a.startLine - b.startLine);
            if (records.length === 0) {
                return {
                    target: 'history.txt',
                    totalLines: 0,
                    startLine: reqStart,
                    endLine: reqStart - 1,
                    truncated: false,
                    outOfRange: true,
                    tokenCount: 0,
                    content: '(archive is empty)',
                };
            }
            const totalLines = records[records.length - 1].endLine;
            if (reqStart > totalLines) {
                return {
                    target: 'history.txt',
                    totalLines,
                    startLine: reqStart,
                    endLine: reqStart - 1,
                    truncated: false,
                    outOfRange: true,
                    tokenCount: 0,
                    content: `(requested start_line ${reqStart} exceeds archive length ${totalLines})`,
                };
            }
            const requestedEnd = Math.min(totalLines, endLine ?? totalLines);
            const lineCapEnd = Math.min(requestedEnd, reqStart + maxLines - 1);
            const outLines = [];
            let usedTokens = 0;
            let actualEndLine = reqStart - 1;
            let stoppedByBudget = false;
            let nextCharOffset;
            for (const rec of records) {
                if (rec.endLine < reqStart || rec.startLine > lineCapEnd)
                    continue;
                const chunk = this.domain.table('history').get(historyChunkKey(sid, rec.nodeId));
                if (!chunk || chunk.sessionId !== sid || chunk.nodeId !== rec.nodeId) {
                    throw new Error(`Penro archive integrity error: missing history chunk for node ${rec.nodeId} (lines ${rec.startLine}-${rec.endLine}).`);
                }
                const localStart = Math.max(0, reqStart - rec.startLine);
                const localEnd = Math.min(chunk.lines.length - 1, lineCapEnd - rec.startLine);
                for (let idx = localStart; idx <= localEnd; idx += 1) {
                    const lineNo = rec.startLine + idx;
                    const rawLine = chunk.lines[idx] ?? '';
                    const effectiveRaw = outLines.length === 0 && charOffset > 0 ? rawLine.slice(charOffset) : rawLine;
                    const prefix = `${lineNo}: `;
                    const formatted = `${prefix}${effectiveRaw}`;
                    const lineTok = estimateTokens(formatted);
                    if (outLines.length > 0 && usedTokens + lineTok > maxTokens) {
                        stoppedByBudget = true;
                        break;
                    }
                    if (outLines.length === 0 && lineTok > maxTokens) {
                        const clipped = clipSingleLineToBudget(prefix, rawLine, charOffset, maxTokens);
                        outLines.push(clipped.text);
                        usedTokens += clipped.tokens;
                        actualEndLine = lineNo;
                        nextCharOffset = clipped.nextCharOffset;
                        stoppedByBudget = true;
                        break;
                    }
                    outLines.push(formatted);
                    usedTokens += lineTok;
                    actualEndLine = lineNo;
                }
                if (stoppedByBudget)
                    break;
            }
            const truncated = nextCharOffset !== undefined ||
                stoppedByBudget ||
                actualEndLine < requestedEnd ||
                actualEndLine < totalLines;
            return {
                target: 'history.txt',
                totalLines,
                startLine: reqStart,
                endLine: actualEndLine,
                ...(nextCharOffset !== undefined
                    ? { nextCharOffset }
                    : actualEndLine < totalLines
                        ? { nextStartLine: actualEndLine + 1 }
                        : {}),
                truncated,
                outOfRange: false,
                tokenCount: usedTokens,
                content: outLines.join('\n'),
            };
        }
        throw new Error(`Unsupported Penro archive target "${params.target}". Use history.txt:<start>-<end>, a node ID (r000001), catalog/<id>.md, or tool-out/t01.txt.`);
    }
    /** Recursively expand all original source node IDs behind a summary node. */
    resolveTransitiveSources(sessionId, nodeId) {
        const meta = this.getOrCreateMeta(sessionId);
        const visited = new Set();
        const raw = [];
        const walk = (id) => {
            if (visited.has(id))
                return;
            visited.add(id);
            const prov = meta.provenance[id];
            if (!prov) {
                raw.push(id);
                return;
            }
            for (const src of prov.sources) {
                walk(src);
            }
        };
        walk(nodeId);
        return raw;
    }
}
function sliceLinesBudgeted(target, allLines, startLine, endLine, maxLines, maxTokens, charOffset = 0) {
    const totalLines = allLines.length;
    if (totalLines === 0 || startLine > totalLines) {
        return {
            target,
            totalLines,
            startLine,
            endLine: startLine - 1,
            truncated: false,
            outOfRange: true,
            tokenCount: 0,
            content: `(requested start_line ${startLine} exceeds ${target} length ${totalLines})`,
        };
    }
    const requestedEnd = Math.min(totalLines, endLine ?? totalLines);
    const lineCapEnd = Math.min(requestedEnd, startLine + maxLines - 1);
    const numbered = [];
    let usedTokens = 0;
    let actualEndLine = startLine - 1;
    let stoppedByBudget = false;
    let nextCharOffset;
    for (let lineNo = startLine; lineNo <= lineCapEnd; lineNo += 1) {
        const rawLine = allLines[lineNo - 1] ?? '';
        const effectiveRaw = numbered.length === 0 && charOffset > 0 ? rawLine.slice(charOffset) : rawLine;
        const prefix = `${lineNo}: `;
        const formatted = `${prefix}${effectiveRaw}`;
        const lineTok = estimateTokens(formatted);
        if (numbered.length > 0 && usedTokens + lineTok > maxTokens) {
            stoppedByBudget = true;
            break;
        }
        if (numbered.length === 0 && lineTok > maxTokens) {
            const clipped = clipSingleLineToBudget(prefix, rawLine, charOffset, maxTokens);
            numbered.push(clipped.text);
            usedTokens += clipped.tokens;
            actualEndLine = lineNo;
            nextCharOffset = clipped.nextCharOffset;
            stoppedByBudget = true;
            break;
        }
        numbered.push(formatted);
        usedTokens += lineTok;
        actualEndLine = lineNo;
    }
    const truncated = nextCharOffset !== undefined ||
        stoppedByBudget ||
        actualEndLine < requestedEnd ||
        actualEndLine < totalLines;
    return {
        target,
        totalLines,
        startLine,
        endLine: actualEndLine,
        ...(nextCharOffset !== undefined
            ? { nextCharOffset }
            : actualEndLine < totalLines
                ? { nextStartLine: actualEndLine + 1 }
                : {}),
        truncated,
        outOfRange: false,
        tokenCount: usedTokens,
        content: numbered.join('\n'),
    };
}
/**
 * Binary-search clip one oversized line from `charOffset` so the rendered output
 * (including line number prefix + continuation trailer) NEVER exceeds `maxTokens`,
 * even for 100% CJK or multi-byte Unicode input.
 */
function clipSingleLineToBudget(prefix, rawLine, charOffset, maxTokens) {
    const remaining = rawLine.slice(charOffset);
    const trailer = '… [line clipped; pass char_offset to continue]';
    const full = `${prefix}${remaining}`;
    const fullTok = estimateTokens(full);
    if (fullTok <= maxTokens) {
        return { text: full, tokens: fullTok };
    }
    let lo = 1;
    let hi = remaining.length;
    let best = 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = `${prefix}${remaining.slice(0, mid)}${trailer}`;
        if (estimateTokens(candidate) <= maxTokens) {
            best = mid;
            lo = mid + 1;
        }
        else {
            hi = mid - 1;
        }
    }
    const text = `${prefix}${remaining.slice(0, best)}${trailer}`;
    const nextOff = charOffset + best;
    return {
        text,
        tokens: estimateTokens(text),
        ...(nextOff < rawLine.length ? { nextCharOffset: nextOff } : {}),
    };
}
function truncate(text, max) {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= max)
        return clean;
    return clean.slice(0, Math.max(1, max - 1)) + '…';
}
function formatK(tokens) {
    if (tokens >= 1000)
        return `${(tokens / 1000).toFixed(1)}K`;
    return String(tokens);
}
//# sourceMappingURL=store.js.map