/**
 * Contextual Time Travel (V_t) Engine for DSH (arXiv:2612.27532, Section 3.4 & 4.5).
 *
 * Security & correctness invariants:
 * - Cross-session access is DENIED by default unless explicitly authorized by
 *   `authorizeTimeTravel` callback or `allowCrossSessionTimeTravel: true`,
 *   checked BEFORE reading target metadata or opening cold session data.
 * - Uses true log chronology (`session.seq - 1` or cold handle event count - 1),
 *   rejecting out-of-bounds cursors.
 * - Validates complete `tool-call` / `tool` result pairing across reconstructed
 *   messages before invoking `ctx.llm.stream()` so real provider wire serializers
 *   (DeepSeek, Anthropic, OpenAI) never reject a consultation with dangling calls.
 * - Bills auxiliary consultation usage & USD cost into the live session's ledger.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  SessionId,
  SessionLogOffset,
  deriveEventMessage,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import {
  BlockAssembler,
  LlmError,
  type GenerateOptions,
  type LlmRequestPurpose,
  type Message,
  type RequestMessage,
} from '@deepseek-ai/dsh-llm'
import type {
  ModelPricingEntry,
  ResolvedPenroConfig,
  TimeTravelResult,
  UsageSample,
  VersionCheckpoint,
} from './types.js'
import type { PenroArchiveStore } from './archive/store.js'
import { computeCallCostUsd, resolvePricingRatios } from './config.js'
import { inspectLogLifecycle } from './surface/mapper.js'

export const TIME_TRAVEL_PURPOSE = 'penro-time-travel' as LlmRequestPurpose

const TIME_TRAVEL_CONSULTATION_PREAMBLE = [
  '[PENRO CONTEXTUAL TIME TRAVEL — READ-ONLY CONSULTATION]',
  'You are answering a read-only consultation from a later or parallel branch, speaking strictly from the exact conversation state visible above at this point in time.',
  'Do NOT call any tools or propose file edits. Answer concisely with exact facts, rationales, rejected alternatives, and citations to what was visible above.',
].join('\n')

export interface ReconstructedVersion {
  readonly sessionId: string
  readonly cursorSeq: number
  readonly latestSeq: number
  readonly messages: readonly Message[]
  readonly provider?: string
  readonly model?: string
}

/**
 * Authorize access from `callerSessionId` to `targetSessionId`.
 * Throws a uniform denial error before any metadata or session log access occurs.
 */
export async function assertTimeTravelAuthorized(params: {
  readonly callerSessionId: string
  readonly targetSessionId: string
  readonly route?: { readonly provider?: string; readonly model?: string }
  readonly config: Pick<ResolvedPenroConfig, 'allowCrossSessionTimeTravel' | 'authorizeTimeTravel'>
}): Promise<void> {
  if (params.callerSessionId === params.targetSessionId) return

  let allowed = false
  if (params.config.authorizeTimeTravel) {
    allowed = Boolean(
      await params.config.authorizeTimeTravel(
        params.callerSessionId,
        params.targetSessionId,
        params.route,
      ),
    )
  } else {
    allowed = params.config.allowCrossSessionTimeTravel === true
  }

  if (!allowed) {
    throw new Error(
      'Unauthorized cross-session time travel request. Only same-session versions are accessible unless cross-session access is explicitly authorized by the host.',
    )
  }
}

/** Read true latest committed log sequence number for a live or cold session. */
export async function readSessionLatestSeq(params: {
  readonly ctx: Context
  readonly liveSession?: Session
  readonly targetSessionId: string
}): Promise<number> {
  const { ctx, liveSession, targetSessionId } = params
  if (liveSession && String(liveSession.id) === targetSessionId) {
    return Math.max(0, Number(liveSession.seq) - 1)
  }
  const liveFromStore = ctx.sessions.get(SessionId(targetSessionId))
  if (liveFromStore) {
    return Math.max(0, Number(liveFromStore.seq) - 1)
  }
  const sessionData = ctx.get('sessionData')
  if (!sessionData) return 0
  const handle = await sessionData.open(SessionId(targetSessionId), { mode: 'read' })
  const events = await handle.readEvents(SessionLogOffset(0))
  return Math.max(0, events.length - 1)
}

/**
 * Validate that every `tool-call` in `messages` has its matching `tool` result
 * immediately following (and no dangling orphan `tool` results exist).
 */
export function assertBalancedToolHistory(messages: readonly Message[]): void {
  let pendingCallIds = new Set<string>()

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      if (pendingCallIds.size > 0) {
        throw new Error(
          `Historical context at cursor has unresolved tool calls (${[...pendingCallIds].join(', ')}) before a later assistant message.`,
        )
      }
      const nextCalls = new Set<string>()
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          nextCalls.add(String(block.id))
        }
      }
      pendingCallIds = nextCalls
      continue
    }

    if (msg.role === 'tool') {
      const id = String(msg.toolCallId)
      if (!pendingCallIds.has(id)) {
        throw new Error(`Historical context at cursor contains an unmatched tool result (${id}).`)
      }
      pendingCallIds.delete(id)
      continue
    }

    // Any user/system/developer message appearing while tool calls are pending breaks wire contracts!
    if (pendingCallIds.size > 0) {
      throw new Error(
        `Historical context at cursor has unresolved tool calls (${[...pendingCallIds].join(', ')}) before a ${msg.role} message. Choose a balanced cursor before the tool call or after all its tool results.`,
      )
    }
  }

  if (pendingCallIds.size > 0) {
    throw new Error(
      `Historical context at cursor ends with unresolved tool calls (${[...pendingCallIds].join(', ')}). Choose a balanced cursor (e.g. cursor_seq before the assistant tool call or after its tool results).`,
    )
  }
}

/**
 * Reconstruct the exact historical `Message[]` visible to the model at `cursorSeq`
 * (inclusive) from either a live Session or a cold persisted session via `ctx.sessionData`.
 */
export async function reconstructHistoricalContext(params: {
  readonly ctx: Context
  readonly liveSession?: Session
  readonly targetSessionId: string
  readonly cursorSeq: number
}): Promise<ReconstructedVersion> {
  const { ctx, liveSession, targetSessionId, cursorSeq } = params
  if (!Number.isSafeInteger(cursorSeq) || cursorSeq < 0) {
    throw new Error(`Invalid time-travel cursorSeq: ${cursorSeq}`)
  }

  let latestSeq: number
  let prefix: readonly SessionEvent[]
  const endOffset = SessionLogOffset(cursorSeq + 1)

  if (liveSession && String(liveSession.id) === targetSessionId) {
    latestSeq = Number(liveSession.seq) - 1
    if (cursorSeq > latestSeq) {
      throw new Error(`cursor_seq ${cursorSeq} is out of bounds (latest committed seq is ${latestSeq}).`)
    }
    prefix = await liveSession.readEvents(SessionLogOffset(0), endOffset)
  } else {
    const liveFromStore = ctx.sessions.get(SessionId(targetSessionId))
    if (liveFromStore) {
      latestSeq = Number(liveFromStore.seq) - 1
      if (cursorSeq > latestSeq) {
        throw new Error(`cursor_seq ${cursorSeq} is out of bounds (latest committed seq is ${latestSeq}).`)
      }
      prefix = await liveFromStore.readEvents(SessionLogOffset(0), endOffset)
    } else {
      const sessionData = ctx.get('sessionData')
      if (!sessionData) {
        throw new Error(
          `Cannot open cold session "${targetSessionId}" because ctx.sessionData is not mounted.`,
        )
      }
      const handle = await sessionData.open(SessionId(targetSessionId), { mode: 'read' })
      const allCold = await handle.readEvents(SessionLogOffset(0))
      latestSeq = allCold.length - 1
      if (cursorSeq > latestSeq) {
        throw new Error(`cursor_seq ${cursorSeq} is out of bounds (latest committed seq is ${latestSeq}).`)
      }
      prefix = allCold.slice(0, cursorSeq + 1)
    }
  }

  if (prefix.length === 0) {
    throw new Error(`No events found in session "${targetSessionId}" through seq ${cursorSeq}.`)
  }

  // Reject partial compaction/prune transactions at the chosen cursor (including open compaction/start)
  const tailEv = prefix[prefix.length - 1]!
  if (
    tailEv.type === 'compaction/prune' ||
    tailEv.type === 'compaction/summary' ||
    tailEv.type === 'compaction/start'
  ) {
    throw new Error(
      `cursor_seq ${cursorSeq} lands inside an incomplete replacement transaction (${tailEv.type}). Choose seq ${Math.max(0, cursorSeq - 1)} or after the transaction closes.`,
    )
  }
  const lifecycleAtCursor = inspectLogLifecycle(prefix)
  if (lifecycleAtCursor.unmatchedCompactionStart) {
    throw new Error(
      `cursor_seq ${cursorSeq} lands inside an open compaction transaction (${lifecycleAtCursor.unmatchedCompactionStart.data.compactionId}). Choose a balanced cursor before seq ${lifecycleAtCursor.unmatchedCompactionStart.seq} or after compaction/end.`,
    )
  }

  const actualCursorSeq = Number(tailEv.seq)
  const folded = foldSurface(prefix, ctx.sessions.messageProjections)

  const eventsBySeq = new Map<number, SessionEvent>()
  let provider: string | undefined
  let model: string | undefined
  for (const ev of prefix) {
    eventsBySeq.set(Number(ev.seq), ev)
    if (ev.type === 'request/header') {
      if (ev.data.header.config.provider) provider = ev.data.header.config.provider
      if (ev.data.header.config.model) model = ev.data.header.config.model
    }
  }

  const messages: Message[] = []
  for (const seq of folded.nodes) {
    const ev = eventsBySeq.get(Number(seq))
    if (!ev) continue
    const msg = deriveEventMessage(ev, folded.projectedMessages)
    if (msg !== null) messages.push(msg)
  }

  // Validate complete tool-call/tool-result pairing BEFORE dispatching to any provider!
  assertBalancedToolHistory(messages)

  return {
    sessionId: targetSessionId,
    cursorSeq: actualCursorSeq,
    latestSeq,
    messages,
    provider,
    model,
  }
}

/**
 * Resolve a `checkpoint_id` (e.g. `v000001`) or numeric `cursor_seq` into an exact cursor.
 */
export function resolveTimeTravelCursor(params: {
  readonly checkpoints: readonly VersionCheckpoint[]
  readonly checkpointId?: string
  readonly cursorSeq?: number
}): { readonly cursorSeq: number; readonly checkpointId?: string } {
  if (params.checkpointId) {
    const match = params.checkpoints.find(c => c.checkpointId === params.checkpointId)
    if (!match) {
      throw new Error(
        `Unknown checkpoint "${params.checkpointId}". Call penro_time_travel(action="list") to inspect available checkpoints.`,
      )
    }
    return { cursorSeq: match.cursorSeq, checkpointId: match.checkpointId }
  }
  if (params.cursorSeq !== undefined) {
    const matched = params.checkpoints.find(c => c.cursorSeq === params.cursorSeq)
    return { cursorSeq: params.cursorSeq, checkpointId: matched?.checkpointId }
  }
  throw new Error('Provide either checkpoint_id (e.g. "v000001") or cursor_seq.')
}

/**
 * Execute a read-only Contextual Time Travel consultation against a sealed
 * historical context version, returning only the distilled answer & cache stats.
 */
export async function runTimeTravelConsultation(params: {
  readonly ctx: Context
  readonly archiveStore: PenroArchiveStore
  readonly liveSession: Session
  readonly config: Pick<ResolvedPenroConfig, 'allowCrossSessionTimeTravel' | 'authorizeTimeTravel' | 'pricing'>
  readonly targetSessionId?: string
  readonly checkpointId?: string
  readonly cursorSeq?: number
  readonly question: string
  readonly fallbackProvider?: string
  readonly fallbackModel?: string
  readonly maxTokens: number
  readonly signal?: AbortSignal
}): Promise<TimeTravelResult> {
  const { ctx, archiveStore, liveSession, config, question, maxTokens, signal } = params

  const trimmedQuestion = question.trim()
  if (!trimmedQuestion) {
    throw new Error('penro_time_travel consult requires a non-empty question.')
  }

  const callerSessionId = String(liveSession.id)
  const targetSessionId = params.targetSessionId?.trim() || callerSessionId

  // Enforce authorization BEFORE touching target metadata or opening sessionData!
  await assertTimeTravelAuthorized({
    callerSessionId,
    targetSessionId,
    config,
  })

  const targetMeta = archiveStore.getOrCreateMeta(targetSessionId)
  const resolved = resolveTimeTravelCursor({
    checkpoints: targetMeta.checkpoints,
    checkpointId: params.checkpointId,
    cursorSeq: params.cursorSeq,
  })

  const reconstructed = await reconstructHistoricalContext({
    ctx,
    liveSession,
    targetSessionId,
    cursorSeq: resolved.cursorSeq,
  })

  if (reconstructed.messages.length === 0) {
    throw new Error(`Historical version at seq ${reconstructed.cursorSeq} contains no visible messages.`)
  }

  const liveHeader = liveSession.requestHeader()?.config
  const provider = reconstructed.provider ?? liveHeader?.provider ?? params.fallbackProvider
  const model = reconstructed.model ?? liveHeader?.model ?? params.fallbackModel

  if (!provider || !model) {
    throw new Error('No provider/model available to execute Contextual Time Travel consultation.')
  }

  // Re-verify route-bound cross-session authorization once provider/model route is resolved
  await assertTimeTravelAuthorized({
    callerSessionId,
    targetSessionId,
    route: { provider, model },
    config,
  })

  const requestMessages: RequestMessage[] = [
    ...reconstructed.messages,
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: `${TIME_TRAVEL_CONSULTATION_PREAMBLE}\n\nConsultation question:\n${trimmedQuestion}`,
        },
      ],
    },
  ]

  const options: GenerateOptions = {
    provider,
    model,
    messages: requestMessages,
    maxTokens,
    sessionId: liveSession.id,
    purpose: TIME_TRAVEL_PURPOSE,
    ...(signal ? { signal } : {}),
  }

  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream(options)) {
    assembler.push(chunk)
  }

  if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
    throw LlmError.fromFailure(assembler.finish.failure)
  }

  const textBlocks = assembler
    .blocks()
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim()

  if (!textBlocks) {
    throw new Error('Contextual Time Travel consultation produced no text answer.')
  }

  let usageSample: UsageSample | undefined
  let cacheHitRatio: number | undefined
  let auxCostUsd = 0
  if (assembler.usage) {
    const u = assembler.usage
    const uncached = Math.max(0, u.inputTokens ?? 0)
    const cached = Math.max(0, u.cacheReadTokens ?? 0)
    const cacheWrite = Math.max(0, u.cacheWriteTokens ?? 0)
    const totalIn = uncached + cached + cacheWrite
    usageSample = {
      inputTokens: totalIn,
      uncachedInputTokens: uncached,
      cacheReadTokens: cached,
      cacheWriteTokens: cacheWrite,
      outputTokens: Math.max(0, u.outputTokens ?? 0),
    }
    cacheHitRatio = totalIn > 0 ? cached / totalIn : 0
    const pricing = resolvePricingRatios(
      provider,
      model,
      config.pricing as readonly ModelPricingEntry[],
    )
    auxCostUsd = computeCallCostUsd(usageSample, pricing)
  }

  // Atomically update live session ledger with query count AND auxiliary LLM usage/cost
  await archiveStore.mutateMeta(liveSession.id, liveMeta => ({
    meta: {
      ...liveMeta,
      ledger: {
        ...liveMeta.ledger,
        calls: liveMeta.ledger.calls + (usageSample ? 1 : 0),
        totalUncachedInputTokens:
          liveMeta.ledger.totalUncachedInputTokens + (usageSample?.uncachedInputTokens ?? 0),
        totalCacheReadTokens:
          liveMeta.ledger.totalCacheReadTokens + (usageSample?.cacheReadTokens ?? 0),
        totalCacheWriteTokens:
          liveMeta.ledger.totalCacheWriteTokens + (usageSample?.cacheWriteTokens ?? 0),
        totalOutputTokens:
          liveMeta.ledger.totalOutputTokens + (usageSample?.outputTokens ?? 0),
        estimatedCostUsd: liveMeta.ledger.estimatedCostUsd + auxCostUsd,
        timeTravelQueries: liveMeta.ledger.timeTravelQueries + 1,
      },
    },
    result: undefined,
  }))

  return {
    sessionId: targetSessionId,
    cursorSeq: reconstructed.cursorSeq,
    checkpointId: resolved.checkpointId,
    answer: textBlocks,
    provider,
    model,
    usage: usageSample,
    cacheHitRatio,
  }
}
