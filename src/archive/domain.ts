/**
 * DSH `ctx.storageDomain` persistence specification for Penro Loop.
 *
 * Uses `per-record` layout under domain name `penro_loop` with collision-free
 * versioned SHA-256 composite keys (`v2_<sha256>`), safe across both JSON
 * (including case-insensitive filesystems) and SQLite DSH backends.
 */

import { createHash } from 'node:crypto'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { SessionId } from '@deepseek-ai/dsh-session'

const DirectorySpanEntrySchema = z.object({
  cue: z.string(),
  groupCount: z.number().int().nonnegative(),
  ref: z.string(),
  firstLine: z.number().int().positive(),
  lastLine: z.number().int().positive(),
  tokens: z.number().int().nonnegative(),
})

const ArchiveLineRecordSchema = z.object({
  nodeId: z.string(),
  revision: z.string(),
  contentHash: z.string().optional(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  bodyLineCount: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  cue: z.string(),
  surfaceSeqs: z.array(z.number().int().nonnegative()),
})

const ProvenanceRecordSchema = z.object({
  nodeId: z.string(),
  kind: z.enum(['summary', 'correction', 'compaction']),
  sources: z.array(z.string()),
  startId: z.string(),
  endId: z.string(),
  surfaceSeq: z.number().int().nonnegative(),
  catalogId: z.string().optional(),
  directoryEntries: z.array(DirectorySpanEntrySchema),
  createdAt: z.string(),
})

const OffloadRecordSchema = z.object({
  offloadId: z.string(),
  toolName: z.string(),
  callId: z.string(),
  format: z.enum(['text', 'json', 'ndjson']),
  fullTokens: z.number().int().nonnegative(),
  previewTokens: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  createdAtLogSeq: z.number().int().nonnegative().optional(),
  spillLocator: z.string().optional(),
  retrievalHint: z.string().optional(),
  createdAt: z.string(),
})

const VersionCheckpointSchema = z.object({
  checkpointId: z.string(),
  cursorSeq: z.number().int().nonnegative(),
  kind: z.enum(['edit', 'compaction', 'manual']),
  label: z.string(),
  summaryNodeId: z.string().optional(),
  activeTokensBefore: z.number().int().nonnegative(),
  activeTokensAfter: z.number().int().nonnegative(),
  createdAt: z.string(),
})

const CostLedgerSchema = z.object({
  calls: z.number().int().nonnegative(),
  totalUncachedInputTokens: z.number().int().nonnegative(),
  totalCacheReadTokens: z.number().int().nonnegative(),
  totalCacheWriteTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  editsCompleted: z.number().int().nonnegative(),
  summariesCreated: z.number().int().nonnegative(),
  foldsCompleted: z.number().int().nonnegative(),
  deletionsCompleted: z.number().int().nonnegative(),
  offloadsCompleted: z.number().int().nonnegative(),
  offloadTokensSaved: z.number().int().nonnegative(),
  archiveRecalls: z.number().int().nonnegative(),
  timeTravelQueries: z.number().int().nonnegative(),
  advisoriesEmitted: z.number().int().nonnegative(),
})

const PendingOffloadEntrySchema = z.object({
  offloadId: z.string(),
  createdStep: z.number().int().nonnegative(),
  targetPaths: z.array(z.string()),
  discountedAtRegister: z.number().int().nonnegative().optional(),
  rereadRecorded: z.boolean(),
})

const EstimatorsSnapshotSchema = z.object({
  preset: z.enum(['paper-v1', 'latest', 'experimental']),
  tau: z.number(),
  baseTau: z.number(),
  stageCalls: z.number().int().nonnegative(),
  stepCounter: z.number().int().nonnegative(),
  archiveMisses: z.number().nonnegative(),
  // Fractional allowed for consistent exponential decay in `experimental` preset
  doneCompactions: z.number().nonnegative(),
  missLoggedThisTurn: z.boolean(),
  deltas: z.array(z.number()),
  betaA: z.number().nonnegative(),
  betaB: z.number().nonnegative(),
  betaDiscounts: z.number().int().nonnegative(),
  carrySteps: z.number(),
  lastCompactionStep: z.number().int().nonnegative(),
  ewmaCompactOut: z.number(),
  ewmaSummaryRatio: z.number(),
  ewmaFoldRatio: z.number(),
  ewmaMixedRatio: z.number(),
  lastSeenFileStep: z.record(z.string(), z.number().int().nonnegative()),
  pendingOffloads: z.array(PendingOffloadEntrySchema),
})

const PolicySnapshotSchema = z.object({
  rentDone: z.number(),
  rentActive: z.number(),
  rentSummary: z.number(),
  rentMixed: z.number(),
  activeSplitUnlocked: z.boolean(),
  justCompacted: z.boolean(),
  lastUrgentHeadroom: z.number().optional(),
  lastCliffHeadroom: z.number().optional(),
  lastPromptTokens: z.number().optional(),
  estimators: EstimatorsSnapshotSchema,
})

export const PendingSelfElisionRecordSchema = z.object({
  assistantSeq: z.number().int().nonnegative(),
  callId: z.string(),
  editId: z.string(),
  replacementText: z.string(),
  sourceKind: z.enum(['penro-receipt', 'penro-summary']),
  nodeId: z.string().optional(),
  targetSummaryId: z.string().optional(),
  checkpointCursorSeq: z.number().int().nonnegative().optional(),
  activeTokensBefore: z.number().int().nonnegative().optional(),
  status: z.enum(['pending', 'applied', 'failed']),
})

export const PendingCommitIntentSchema = z.object({
  intentId: z.string(),
  kind: z.enum(['edit', 'compaction']),
  createdAt: z.string(),
  provenanceEntries: z.array(ProvenanceRecordSchema),
  checkpoint: VersionCheckpointSchema.optional(),
  /** Newly archived records staged until DSH JSONL commit succeeds (prevents readable orphans on abort). */
  stagedArchiveRecords: z.record(z.string(), ArchiveLineRecordSchema).optional(),
  stagedNextHistoryLine: z.number().int().positive().optional(),
  stagedNextNodeId: z.number().int().positive().optional(),
  stagedPendingSelfElision: PendingSelfElisionRecordSchema.optional(),
  editsDelta: z.number().int().nonnegative(),
  summariesDelta: z.number().int().nonnegative(),
  foldsDelta: z.number().int().nonnegative(),
  deletionsDelta: z.number().int().nonnegative(),
  billedCallsDelta: z.number().int().nonnegative().optional(),
  billedUncachedDelta: z.number().int().nonnegative().optional(),
  billedCacheReadDelta: z.number().int().nonnegative().optional(),
  billedCacheWriteDelta: z.number().int().nonnegative().optional(),
  billedOutputDelta: z.number().int().nonnegative().optional(),
  billedCostUsdDelta: z.number().nonnegative().optional(),
})

export const SessionMetaRecordSchema = z.object({
  sessionId: z.string(),
  nextNodeId: z.number().int().positive(),
  nextOffloadSeq: z.number().int().positive(),
  nextCheckpointSeq: z.number().int().positive(),
  nextHistoryLine: z.number().int().positive(),
  seqToNodeId: z.record(z.string(), z.string()),
  archiveRecords: z.record(z.string(), ArchiveLineRecordSchema),
  provenance: z.record(z.string(), ProvenanceRecordSchema),
  offloads: z.record(z.string(), OffloadRecordSchema),
  checkpoints: z.array(VersionCheckpointSchema),
  ledger: CostLedgerSchema,
  policy: PolicySnapshotSchema.optional(),
  presetOverride: z.enum(['paper-v1', 'latest', 'experimental']).optional(),
  lambdaOverride: z.number().min(1).max(32).optional(),
  lastTurnNumber: z.number().int().nonnegative().optional(),
  pendingSelfElision: PendingSelfElisionRecordSchema.optional(),
  pendingCommitIntent: PendingCommitIntentSchema.optional(),
  /** Highest inherited `history.txt` line number reserved when a seeded fork lacks parent linkage. */
  inheritedUnlinkedLinesUpTo: z.number().int().nonnegative().optional(),
  /** Highest inherited `tool-out/t<N>` offload number reserved when a seeded fork lacks parent linkage. */
  inheritedUnlinkedOffloadUpTo: z.number().int().nonnegative().optional(),
  inheritedFrom: z
    .object({
      parentSessionId: z.string(),
      cutSeq: z.number().int().nonnegative(),
    })
    .optional(),
})

export const HistoryChunkRecordSchema = z.object({
  sessionId: z.string(),
  nodeId: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  lines: z.array(z.string()),
  /** Serialized structured messages JSON for byte-exact lossless inspection. */
  rawMessagesJson: z.string().optional(),
})

export const CatalogPageRecordSchema = z.object({
  sessionId: z.string(),
  catalogId: z.string(),
  markdown: z.string(),
  entries: z.array(DirectorySpanEntrySchema),
})

export const OffloadBodyRecordSchema = z.object({
  sessionId: z.string(),
  offloadId: z.string(),
  lines: z.array(z.string()),
})

export type PendingCommitIntent = z.infer<typeof PendingCommitIntentSchema>
export type PendingSelfElisionRecord = z.infer<typeof PendingSelfElisionRecordSchema>
export type SessionMetaRecord = z.infer<typeof SessionMetaRecordSchema>
export type HistoryChunkRecord = z.infer<typeof HistoryChunkRecordSchema>
export type CatalogPageRecord = z.infer<typeof CatalogPageRecordSchema>
export type OffloadBodyRecord = z.infer<typeof OffloadBodyRecordSchema>

export const PENRO_DOMAIN_SPEC = defineDomain({
  name: 'penro_loop',
  version: 1,
  layout: 'per-record',
  tables: {
    sessions: domainTable<string, SessionMetaRecord>(SessionMetaRecordSchema),
    history: domainTable<string, HistoryChunkRecord>(HistoryChunkRecordSchema),
    catalogs: domainTable<string, CatalogPageRecord>(CatalogPageRecordSchema),
    offloads: domainTable<string, OffloadBodyRecord>(OffloadBodyRecordSchema),
  },
})

export type PenroDomain = Domain<typeof PENRO_DOMAIN_SPEC>

/**
 * Collision-free, bounded-length, case-insensitive-safe storage key using SHA-256
 * over the canonical JSON tuple `[table, sessionId, recordId]`.
 */
export function domainRecordKey(
  table: 'sessions' | 'history' | 'catalogs' | 'offloads',
  sessionId: SessionId | string,
  recordId = '',
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([table, String(sessionId), recordId]), 'utf8')
    .digest('hex')
  return `v2_${hash}`
}

export function sessionKey(sessionId: SessionId | string): string {
  return domainRecordKey('sessions', sessionId)
}

/** Legacy v1 session key format (`s_<escaped>`) used strictly for verified ownership-checked read migration. */
export function legacySessionKey(sessionId: SessionId | string): string {
  const escaped = String(sessionId).replace(
    /[^a-zA-Z0-9_-]/g,
    ch => `_${ch.charCodeAt(0).toString(16).toUpperCase()}_`,
  )
  return `s_${escaped}`
}

export function historyChunkKey(sessionId: SessionId | string, nodeId: string): string {
  return domainRecordKey('history', sessionId, nodeId)
}

export function catalogKey(sessionId: SessionId | string, catalogId: string): string {
  return domainRecordKey('catalogs', sessionId, catalogId)
}

export function offloadKey(sessionId: SessionId | string, offloadId: string): string {
  return domainRecordKey('offloads', sessionId, offloadId)
}
