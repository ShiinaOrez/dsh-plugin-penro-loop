/**
 * DSH `ctx.storageDomain` persistence specification for Penro Loop.
 *
 * Uses `per-record` layout under domain name `penro_loop` with collision-free
 * versioned SHA-256 composite keys (`v2_<sha256>`), safe across both JSON
 * (including case-insensitive filesystems) and SQLite DSH backends.
 */
import { z } from 'zod';
import type { Domain } from '@deepseek-ai/dsh-storage-domain';
import type { SessionId } from '@deepseek-ai/dsh-session';
export declare const PendingSelfElisionRecordSchema: z.ZodObject<{
    assistantSeq: z.ZodNumber;
    callId: z.ZodString;
    editId: z.ZodString;
    replacementText: z.ZodString;
    sourceKind: z.ZodEnum<{
        "penro-receipt": "penro-receipt";
        "penro-summary": "penro-summary";
    }>;
    nodeId: z.ZodOptional<z.ZodString>;
    targetSummaryId: z.ZodOptional<z.ZodString>;
    checkpointCursorSeq: z.ZodOptional<z.ZodNumber>;
    activeTokensBefore: z.ZodOptional<z.ZodNumber>;
    status: z.ZodEnum<{
        pending: "pending";
        applied: "applied";
        failed: "failed";
    }>;
}, z.core.$strip>;
export declare const PendingCommitIntentSchema: z.ZodObject<{
    intentId: z.ZodString;
    kind: z.ZodEnum<{
        compaction: "compaction";
        edit: "edit";
    }>;
    createdAt: z.ZodString;
    provenanceEntries: z.ZodArray<z.ZodObject<{
        nodeId: z.ZodString;
        kind: z.ZodEnum<{
            summary: "summary";
            correction: "correction";
            compaction: "compaction";
        }>;
        sources: z.ZodArray<z.ZodString>;
        startId: z.ZodString;
        endId: z.ZodString;
        surfaceSeq: z.ZodNumber;
        catalogId: z.ZodOptional<z.ZodString>;
        directoryEntries: z.ZodArray<z.ZodObject<{
            cue: z.ZodString;
            groupCount: z.ZodNumber;
            ref: z.ZodString;
            firstLine: z.ZodNumber;
            lastLine: z.ZodNumber;
            tokens: z.ZodNumber;
        }, z.core.$strip>>;
        createdAt: z.ZodString;
    }, z.core.$strip>>;
    checkpoint: z.ZodOptional<z.ZodObject<{
        checkpointId: z.ZodString;
        cursorSeq: z.ZodNumber;
        kind: z.ZodEnum<{
            compaction: "compaction";
            edit: "edit";
            manual: "manual";
        }>;
        label: z.ZodString;
        summaryNodeId: z.ZodOptional<z.ZodString>;
        activeTokensBefore: z.ZodNumber;
        activeTokensAfter: z.ZodNumber;
        createdAt: z.ZodString;
    }, z.core.$strip>>;
    stagedArchiveRecords: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
        nodeId: z.ZodString;
        revision: z.ZodString;
        contentHash: z.ZodOptional<z.ZodString>;
        startLine: z.ZodNumber;
        endLine: z.ZodNumber;
        bodyLineCount: z.ZodNumber;
        tokens: z.ZodNumber;
        cue: z.ZodString;
        surfaceSeqs: z.ZodArray<z.ZodNumber>;
    }, z.core.$strip>>>;
    stagedNextHistoryLine: z.ZodOptional<z.ZodNumber>;
    stagedNextNodeId: z.ZodOptional<z.ZodNumber>;
    stagedPendingSelfElision: z.ZodOptional<z.ZodObject<{
        assistantSeq: z.ZodNumber;
        callId: z.ZodString;
        editId: z.ZodString;
        replacementText: z.ZodString;
        sourceKind: z.ZodEnum<{
            "penro-receipt": "penro-receipt";
            "penro-summary": "penro-summary";
        }>;
        nodeId: z.ZodOptional<z.ZodString>;
        targetSummaryId: z.ZodOptional<z.ZodString>;
        checkpointCursorSeq: z.ZodOptional<z.ZodNumber>;
        activeTokensBefore: z.ZodOptional<z.ZodNumber>;
        status: z.ZodEnum<{
            pending: "pending";
            applied: "applied";
            failed: "failed";
        }>;
    }, z.core.$strip>>;
    editsDelta: z.ZodNumber;
    summariesDelta: z.ZodNumber;
    foldsDelta: z.ZodNumber;
    deletionsDelta: z.ZodNumber;
    billedCallsDelta: z.ZodOptional<z.ZodNumber>;
    billedUncachedDelta: z.ZodOptional<z.ZodNumber>;
    billedCacheReadDelta: z.ZodOptional<z.ZodNumber>;
    billedCacheWriteDelta: z.ZodOptional<z.ZodNumber>;
    billedOutputDelta: z.ZodOptional<z.ZodNumber>;
    billedCostUsdDelta: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export declare const SessionMetaRecordSchema: z.ZodObject<{
    sessionId: z.ZodString;
    nextNodeId: z.ZodNumber;
    nextOffloadSeq: z.ZodNumber;
    nextCheckpointSeq: z.ZodNumber;
    nextHistoryLine: z.ZodNumber;
    seqToNodeId: z.ZodRecord<z.ZodString, z.ZodString>;
    archiveRecords: z.ZodRecord<z.ZodString, z.ZodObject<{
        nodeId: z.ZodString;
        revision: z.ZodString;
        contentHash: z.ZodOptional<z.ZodString>;
        startLine: z.ZodNumber;
        endLine: z.ZodNumber;
        bodyLineCount: z.ZodNumber;
        tokens: z.ZodNumber;
        cue: z.ZodString;
        surfaceSeqs: z.ZodArray<z.ZodNumber>;
    }, z.core.$strip>>;
    provenance: z.ZodRecord<z.ZodString, z.ZodObject<{
        nodeId: z.ZodString;
        kind: z.ZodEnum<{
            summary: "summary";
            correction: "correction";
            compaction: "compaction";
        }>;
        sources: z.ZodArray<z.ZodString>;
        startId: z.ZodString;
        endId: z.ZodString;
        surfaceSeq: z.ZodNumber;
        catalogId: z.ZodOptional<z.ZodString>;
        directoryEntries: z.ZodArray<z.ZodObject<{
            cue: z.ZodString;
            groupCount: z.ZodNumber;
            ref: z.ZodString;
            firstLine: z.ZodNumber;
            lastLine: z.ZodNumber;
            tokens: z.ZodNumber;
        }, z.core.$strip>>;
        createdAt: z.ZodString;
    }, z.core.$strip>>;
    offloads: z.ZodRecord<z.ZodString, z.ZodObject<{
        offloadId: z.ZodString;
        toolName: z.ZodString;
        callId: z.ZodString;
        format: z.ZodEnum<{
            text: "text";
            json: "json";
            ndjson: "ndjson";
        }>;
        fullTokens: z.ZodNumber;
        previewTokens: z.ZodNumber;
        bytes: z.ZodNumber;
        createdAtLogSeq: z.ZodOptional<z.ZodNumber>;
        spillLocator: z.ZodOptional<z.ZodString>;
        retrievalHint: z.ZodOptional<z.ZodString>;
        createdAt: z.ZodString;
    }, z.core.$strip>>;
    checkpoints: z.ZodArray<z.ZodObject<{
        checkpointId: z.ZodString;
        cursorSeq: z.ZodNumber;
        kind: z.ZodEnum<{
            compaction: "compaction";
            edit: "edit";
            manual: "manual";
        }>;
        label: z.ZodString;
        summaryNodeId: z.ZodOptional<z.ZodString>;
        activeTokensBefore: z.ZodNumber;
        activeTokensAfter: z.ZodNumber;
        createdAt: z.ZodString;
    }, z.core.$strip>>;
    ledger: z.ZodObject<{
        calls: z.ZodNumber;
        totalUncachedInputTokens: z.ZodNumber;
        totalCacheReadTokens: z.ZodNumber;
        totalCacheWriteTokens: z.ZodNumber;
        totalOutputTokens: z.ZodNumber;
        estimatedCostUsd: z.ZodNumber;
        editsCompleted: z.ZodNumber;
        summariesCreated: z.ZodNumber;
        foldsCompleted: z.ZodNumber;
        deletionsCompleted: z.ZodNumber;
        offloadsCompleted: z.ZodNumber;
        offloadTokensSaved: z.ZodNumber;
        archiveRecalls: z.ZodNumber;
        timeTravelQueries: z.ZodNumber;
        advisoriesEmitted: z.ZodNumber;
    }, z.core.$strip>;
    policy: z.ZodOptional<z.ZodObject<{
        rentDone: z.ZodNumber;
        rentActive: z.ZodNumber;
        rentSummary: z.ZodNumber;
        rentMixed: z.ZodNumber;
        activeSplitUnlocked: z.ZodBoolean;
        justCompacted: z.ZodBoolean;
        lastUrgentHeadroom: z.ZodOptional<z.ZodNumber>;
        lastCliffHeadroom: z.ZodOptional<z.ZodNumber>;
        lastPromptTokens: z.ZodOptional<z.ZodNumber>;
        estimators: z.ZodObject<{
            preset: z.ZodEnum<{
                "paper-v1": "paper-v1";
                latest: "latest";
                experimental: "experimental";
            }>;
            tau: z.ZodNumber;
            baseTau: z.ZodNumber;
            stageCalls: z.ZodNumber;
            stepCounter: z.ZodNumber;
            archiveMisses: z.ZodNumber;
            doneCompactions: z.ZodNumber;
            missLoggedThisTurn: z.ZodBoolean;
            deltas: z.ZodArray<z.ZodNumber>;
            betaA: z.ZodNumber;
            betaB: z.ZodNumber;
            betaDiscounts: z.ZodNumber;
            carrySteps: z.ZodNumber;
            lastCompactionStep: z.ZodNumber;
            ewmaCompactOut: z.ZodNumber;
            ewmaSummaryRatio: z.ZodNumber;
            ewmaFoldRatio: z.ZodNumber;
            ewmaMixedRatio: z.ZodNumber;
            lastSeenFileStep: z.ZodRecord<z.ZodString, z.ZodNumber>;
            pendingOffloads: z.ZodArray<z.ZodObject<{
                offloadId: z.ZodString;
                createdStep: z.ZodNumber;
                targetPaths: z.ZodArray<z.ZodString>;
                discountedAtRegister: z.ZodOptional<z.ZodNumber>;
                rereadRecorded: z.ZodBoolean;
            }, z.core.$strip>>;
        }, z.core.$strip>;
    }, z.core.$strip>>;
    presetOverride: z.ZodOptional<z.ZodEnum<{
        "paper-v1": "paper-v1";
        latest: "latest";
        experimental: "experimental";
    }>>;
    lambdaOverride: z.ZodOptional<z.ZodNumber>;
    lastTurnNumber: z.ZodOptional<z.ZodNumber>;
    pendingSelfElision: z.ZodOptional<z.ZodObject<{
        assistantSeq: z.ZodNumber;
        callId: z.ZodString;
        editId: z.ZodString;
        replacementText: z.ZodString;
        sourceKind: z.ZodEnum<{
            "penro-receipt": "penro-receipt";
            "penro-summary": "penro-summary";
        }>;
        nodeId: z.ZodOptional<z.ZodString>;
        targetSummaryId: z.ZodOptional<z.ZodString>;
        checkpointCursorSeq: z.ZodOptional<z.ZodNumber>;
        activeTokensBefore: z.ZodOptional<z.ZodNumber>;
        status: z.ZodEnum<{
            pending: "pending";
            applied: "applied";
            failed: "failed";
        }>;
    }, z.core.$strip>>;
    pendingCommitIntent: z.ZodOptional<z.ZodObject<{
        intentId: z.ZodString;
        kind: z.ZodEnum<{
            compaction: "compaction";
            edit: "edit";
        }>;
        createdAt: z.ZodString;
        provenanceEntries: z.ZodArray<z.ZodObject<{
            nodeId: z.ZodString;
            kind: z.ZodEnum<{
                summary: "summary";
                correction: "correction";
                compaction: "compaction";
            }>;
            sources: z.ZodArray<z.ZodString>;
            startId: z.ZodString;
            endId: z.ZodString;
            surfaceSeq: z.ZodNumber;
            catalogId: z.ZodOptional<z.ZodString>;
            directoryEntries: z.ZodArray<z.ZodObject<{
                cue: z.ZodString;
                groupCount: z.ZodNumber;
                ref: z.ZodString;
                firstLine: z.ZodNumber;
                lastLine: z.ZodNumber;
                tokens: z.ZodNumber;
            }, z.core.$strip>>;
            createdAt: z.ZodString;
        }, z.core.$strip>>;
        checkpoint: z.ZodOptional<z.ZodObject<{
            checkpointId: z.ZodString;
            cursorSeq: z.ZodNumber;
            kind: z.ZodEnum<{
                compaction: "compaction";
                edit: "edit";
                manual: "manual";
            }>;
            label: z.ZodString;
            summaryNodeId: z.ZodOptional<z.ZodString>;
            activeTokensBefore: z.ZodNumber;
            activeTokensAfter: z.ZodNumber;
            createdAt: z.ZodString;
        }, z.core.$strip>>;
        stagedArchiveRecords: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
            nodeId: z.ZodString;
            revision: z.ZodString;
            contentHash: z.ZodOptional<z.ZodString>;
            startLine: z.ZodNumber;
            endLine: z.ZodNumber;
            bodyLineCount: z.ZodNumber;
            tokens: z.ZodNumber;
            cue: z.ZodString;
            surfaceSeqs: z.ZodArray<z.ZodNumber>;
        }, z.core.$strip>>>;
        stagedNextHistoryLine: z.ZodOptional<z.ZodNumber>;
        stagedNextNodeId: z.ZodOptional<z.ZodNumber>;
        stagedPendingSelfElision: z.ZodOptional<z.ZodObject<{
            assistantSeq: z.ZodNumber;
            callId: z.ZodString;
            editId: z.ZodString;
            replacementText: z.ZodString;
            sourceKind: z.ZodEnum<{
                "penro-receipt": "penro-receipt";
                "penro-summary": "penro-summary";
            }>;
            nodeId: z.ZodOptional<z.ZodString>;
            targetSummaryId: z.ZodOptional<z.ZodString>;
            checkpointCursorSeq: z.ZodOptional<z.ZodNumber>;
            activeTokensBefore: z.ZodOptional<z.ZodNumber>;
            status: z.ZodEnum<{
                pending: "pending";
                applied: "applied";
                failed: "failed";
            }>;
        }, z.core.$strip>>;
        editsDelta: z.ZodNumber;
        summariesDelta: z.ZodNumber;
        foldsDelta: z.ZodNumber;
        deletionsDelta: z.ZodNumber;
        billedCallsDelta: z.ZodOptional<z.ZodNumber>;
        billedUncachedDelta: z.ZodOptional<z.ZodNumber>;
        billedCacheReadDelta: z.ZodOptional<z.ZodNumber>;
        billedCacheWriteDelta: z.ZodOptional<z.ZodNumber>;
        billedOutputDelta: z.ZodOptional<z.ZodNumber>;
        billedCostUsdDelta: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>>;
    inheritedUnlinkedLinesUpTo: z.ZodOptional<z.ZodNumber>;
    inheritedUnlinkedOffloadUpTo: z.ZodOptional<z.ZodNumber>;
    inheritedFrom: z.ZodOptional<z.ZodObject<{
        parentSessionId: z.ZodString;
        cutSeq: z.ZodNumber;
    }, z.core.$strip>>;
}, z.core.$strip>;
export declare const HistoryChunkRecordSchema: z.ZodObject<{
    sessionId: z.ZodString;
    nodeId: z.ZodString;
    startLine: z.ZodNumber;
    endLine: z.ZodNumber;
    lines: z.ZodArray<z.ZodString>;
    rawMessagesJson: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export declare const CatalogPageRecordSchema: z.ZodObject<{
    sessionId: z.ZodString;
    catalogId: z.ZodString;
    markdown: z.ZodString;
    entries: z.ZodArray<z.ZodObject<{
        cue: z.ZodString;
        groupCount: z.ZodNumber;
        ref: z.ZodString;
        firstLine: z.ZodNumber;
        lastLine: z.ZodNumber;
        tokens: z.ZodNumber;
    }, z.core.$strip>>;
}, z.core.$strip>;
export declare const OffloadBodyRecordSchema: z.ZodObject<{
    sessionId: z.ZodString;
    offloadId: z.ZodString;
    lines: z.ZodArray<z.ZodString>;
}, z.core.$strip>;
export type PendingCommitIntent = z.infer<typeof PendingCommitIntentSchema>;
export type PendingSelfElisionRecord = z.infer<typeof PendingSelfElisionRecordSchema>;
export type SessionMetaRecord = z.infer<typeof SessionMetaRecordSchema>;
export type HistoryChunkRecord = z.infer<typeof HistoryChunkRecordSchema>;
export type CatalogPageRecord = z.infer<typeof CatalogPageRecordSchema>;
export type OffloadBodyRecord = z.infer<typeof OffloadBodyRecordSchema>;
export declare const PENRO_DOMAIN_SPEC: {
    name: string;
    version: number;
    layout: "per-record";
    tables: {
        sessions: import("@deepseek-ai/dsh-storage-domain").DomainTableSpec<string, {
            sessionId: string;
            nextNodeId: number;
            nextOffloadSeq: number;
            nextCheckpointSeq: number;
            nextHistoryLine: number;
            seqToNodeId: Record<string, string>;
            archiveRecords: Record<string, {
                nodeId: string;
                revision: string;
                startLine: number;
                endLine: number;
                bodyLineCount: number;
                tokens: number;
                cue: string;
                surfaceSeqs: number[];
                contentHash?: string | undefined;
            }>;
            provenance: Record<string, {
                nodeId: string;
                kind: "summary" | "correction" | "compaction";
                sources: string[];
                startId: string;
                endId: string;
                surfaceSeq: number;
                directoryEntries: {
                    cue: string;
                    groupCount: number;
                    ref: string;
                    firstLine: number;
                    lastLine: number;
                    tokens: number;
                }[];
                createdAt: string;
                catalogId?: string | undefined;
            }>;
            offloads: Record<string, {
                offloadId: string;
                toolName: string;
                callId: string;
                format: "text" | "json" | "ndjson";
                fullTokens: number;
                previewTokens: number;
                bytes: number;
                createdAt: string;
                createdAtLogSeq?: number | undefined;
                spillLocator?: string | undefined;
                retrievalHint?: string | undefined;
            }>;
            checkpoints: {
                checkpointId: string;
                cursorSeq: number;
                kind: "compaction" | "edit" | "manual";
                label: string;
                activeTokensBefore: number;
                activeTokensAfter: number;
                createdAt: string;
                summaryNodeId?: string | undefined;
            }[];
            ledger: {
                calls: number;
                totalUncachedInputTokens: number;
                totalCacheReadTokens: number;
                totalCacheWriteTokens: number;
                totalOutputTokens: number;
                estimatedCostUsd: number;
                editsCompleted: number;
                summariesCreated: number;
                foldsCompleted: number;
                deletionsCompleted: number;
                offloadsCompleted: number;
                offloadTokensSaved: number;
                archiveRecalls: number;
                timeTravelQueries: number;
                advisoriesEmitted: number;
            };
            policy?: {
                rentDone: number;
                rentActive: number;
                rentSummary: number;
                rentMixed: number;
                activeSplitUnlocked: boolean;
                justCompacted: boolean;
                estimators: {
                    preset: "paper-v1" | "latest" | "experimental";
                    tau: number;
                    baseTau: number;
                    stageCalls: number;
                    stepCounter: number;
                    archiveMisses: number;
                    doneCompactions: number;
                    missLoggedThisTurn: boolean;
                    deltas: number[];
                    betaA: number;
                    betaB: number;
                    betaDiscounts: number;
                    carrySteps: number;
                    lastCompactionStep: number;
                    ewmaCompactOut: number;
                    ewmaSummaryRatio: number;
                    ewmaFoldRatio: number;
                    ewmaMixedRatio: number;
                    lastSeenFileStep: Record<string, number>;
                    pendingOffloads: {
                        offloadId: string;
                        createdStep: number;
                        targetPaths: string[];
                        rereadRecorded: boolean;
                        discountedAtRegister?: number | undefined;
                    }[];
                };
                lastUrgentHeadroom?: number | undefined;
                lastCliffHeadroom?: number | undefined;
                lastPromptTokens?: number | undefined;
            } | undefined;
            presetOverride?: "paper-v1" | "latest" | "experimental" | undefined;
            lambdaOverride?: number | undefined;
            lastTurnNumber?: number | undefined;
            pendingSelfElision?: {
                assistantSeq: number;
                callId: string;
                editId: string;
                replacementText: string;
                sourceKind: "penro-receipt" | "penro-summary";
                status: "pending" | "applied" | "failed";
                nodeId?: string | undefined;
                targetSummaryId?: string | undefined;
                checkpointCursorSeq?: number | undefined;
                activeTokensBefore?: number | undefined;
            } | undefined;
            pendingCommitIntent?: {
                intentId: string;
                kind: "compaction" | "edit";
                createdAt: string;
                provenanceEntries: {
                    nodeId: string;
                    kind: "summary" | "correction" | "compaction";
                    sources: string[];
                    startId: string;
                    endId: string;
                    surfaceSeq: number;
                    directoryEntries: {
                        cue: string;
                        groupCount: number;
                        ref: string;
                        firstLine: number;
                        lastLine: number;
                        tokens: number;
                    }[];
                    createdAt: string;
                    catalogId?: string | undefined;
                }[];
                editsDelta: number;
                summariesDelta: number;
                foldsDelta: number;
                deletionsDelta: number;
                checkpoint?: {
                    checkpointId: string;
                    cursorSeq: number;
                    kind: "compaction" | "edit" | "manual";
                    label: string;
                    activeTokensBefore: number;
                    activeTokensAfter: number;
                    createdAt: string;
                    summaryNodeId?: string | undefined;
                } | undefined;
                stagedArchiveRecords?: Record<string, {
                    nodeId: string;
                    revision: string;
                    startLine: number;
                    endLine: number;
                    bodyLineCount: number;
                    tokens: number;
                    cue: string;
                    surfaceSeqs: number[];
                    contentHash?: string | undefined;
                }> | undefined;
                stagedNextHistoryLine?: number | undefined;
                stagedNextNodeId?: number | undefined;
                stagedPendingSelfElision?: {
                    assistantSeq: number;
                    callId: string;
                    editId: string;
                    replacementText: string;
                    sourceKind: "penro-receipt" | "penro-summary";
                    status: "pending" | "applied" | "failed";
                    nodeId?: string | undefined;
                    targetSummaryId?: string | undefined;
                    checkpointCursorSeq?: number | undefined;
                    activeTokensBefore?: number | undefined;
                } | undefined;
                billedCallsDelta?: number | undefined;
                billedUncachedDelta?: number | undefined;
                billedCacheReadDelta?: number | undefined;
                billedCacheWriteDelta?: number | undefined;
                billedOutputDelta?: number | undefined;
                billedCostUsdDelta?: number | undefined;
            } | undefined;
            inheritedUnlinkedLinesUpTo?: number | undefined;
            inheritedUnlinkedOffloadUpTo?: number | undefined;
            inheritedFrom?: {
                parentSessionId: string;
                cutSeq: number;
            } | undefined;
        }>;
        history: import("@deepseek-ai/dsh-storage-domain").DomainTableSpec<string, {
            sessionId: string;
            nodeId: string;
            startLine: number;
            endLine: number;
            lines: string[];
            rawMessagesJson?: string | undefined;
        }>;
        catalogs: import("@deepseek-ai/dsh-storage-domain").DomainTableSpec<string, {
            sessionId: string;
            catalogId: string;
            markdown: string;
            entries: {
                cue: string;
                groupCount: number;
                ref: string;
                firstLine: number;
                lastLine: number;
                tokens: number;
            }[];
        }>;
        offloads: import("@deepseek-ai/dsh-storage-domain").DomainTableSpec<string, {
            sessionId: string;
            offloadId: string;
            lines: string[];
        }>;
    };
};
export type PenroDomain = Domain<typeof PENRO_DOMAIN_SPEC>;
/**
 * Collision-free, bounded-length, case-insensitive-safe storage key using SHA-256
 * over the canonical JSON tuple `[table, sessionId, recordId]`.
 */
export declare function domainRecordKey(table: 'sessions' | 'history' | 'catalogs' | 'offloads', sessionId: SessionId | string, recordId?: string): string;
export declare function sessionKey(sessionId: SessionId | string): string;
/** Legacy v1 session key format (`s_<escaped>`) used strictly for verified ownership-checked read migration. */
export declare function legacySessionKey(sessionId: SessionId | string): string;
export declare function historyChunkKey(sessionId: SessionId | string, nodeId: string): string;
export declare function catalogKey(sessionId: SessionId | string, catalogId: string): string;
export declare function offloadKey(sessionId: SessionId | string, offloadId: string): string;
//# sourceMappingURL=domain.d.ts.map