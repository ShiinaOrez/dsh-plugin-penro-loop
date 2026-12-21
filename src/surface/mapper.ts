/**
 * Maps DSH's live `Session.surface.nodes` + `TokenMeasurement` into Penro Loop's
 * atomic node groups (`rXXXXXX` raw groups, `xXXXXXX` summaries, `<penro_receipt>`).
 *
 * Security & correctness invariants:
 * - Uses `session.deriveEventMessage(event)` so DSH message projections (e.g. image-offload) apply.
 * - Authenticates Penro metadata strictly via DSH `source.kind` — user-typed XML can never spoof tags.
 * - Only `source.kind === 'user'` marks genuine user requests (`isUserRequest: true`); runtime context
 *   and plugin reminders stay `kind: 'work'` so latest-user protection can never be bypassed.
 * - Reconciles seeded/forked child sessions via `initializeOrReconcileSession` and rejects duplicate IDs.
 * - Uses full `measurement.totalTokens` (including request envelope, tool schemas, and usage anchor).
 */

import {
  SessionLogOffset,
  SessionSeq,
  type EpochHeader,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { PolicyNode, PolicyNodeKind } from '../types.js'
import type { PenroArchiveStore } from '../archive/store.js'
import type { SessionMetaRecord } from '../archive/domain.js'
import { parseSummaryContent } from '../prompts.js'
import { estimateTokens } from '../archive/line-codec.js'

export interface SurfaceProjectionSnapshot {
  readonly nodes: readonly PolicyNode[]
  /** Full DSH `tokenMeter.measure(session).totalTokens` (includes envelope, tools, usage anchor). */
  readonly totalTokens: number
  /** Sum of visible surface node tokens (excluding tool schemas / envelope overhead). */
  readonly surfaceNodeTokens: number
  readonly systemTokens: number
  readonly meta: SessionMetaRecord
  readonly metaDirty: boolean
  /** Exact surface-node heuristic token map (`seq -> heuristicTokens`) for `compaction/prune`. */
  readonly heuristicTokensBySeq: ReadonlyMap<number, number>
  /** Exact surface-node route-priced token map (`seq -> tokens`). */
  readonly tokensBySeq: ReadonlyMap<number, number>
  /** Raw surface events keyed by `SessionSeq`. */
  readonly eventsBySeq: ReadonlyMap<number, SessionEvent>
  /** Serialized structured messages JSON per node ID for lossless verbatim archival. */
  readonly rawJsonByNodeId: ReadonlyMap<string, string>
  /** Active open turn & step numbers inferred from the session log, if any. */
  readonly openTurn: number | null
  readonly openStep: number | null
  /** Latest unmatched `compaction/start` after the last `session/end-seed`, if any. */
  readonly unmatchedCompactionStart?: SessionEvent<'compaction/start'>
  readonly latestEndSeedSeq?: number
}

export interface LogLifecycleState {
  readonly openTurn: number | null
  readonly openStep: number | null
  readonly unmatchedCompactionStart?: SessionEvent<'compaction/start'>
  readonly latestEndSeedSeq?: number
  readonly eventsBySeq: ReadonlyMap<number, SessionEvent>
}

/**
 * Scan session log events to derive exact live turn/step ownership and
 * unmatched durable `compaction/start` lock state (respecting `session/end-seed`).
 */
export function inspectLogLifecycle(allEvents: readonly SessionEvent[]): LogLifecycleState {
  const eventsBySeq = new Map<number, SessionEvent>()
  let openTurn: number | null = null
  let openStep: number | null = null
  let latestEndSeedSeq: number | undefined
  let activeCompactionStart: SessionEvent<'compaction/start'> | undefined

  for (const event of allEvents) {
    eventsBySeq.set(Number(event.seq), event)
    if (event.type === 'session/end-seed') {
      latestEndSeedSeq = Number(event.seq)
      // Unmatched opening markers before end-seed belong to an ended lifecycle
      activeCompactionStart = undefined
    } else if (event.type === 'turn/start') {
      openTurn = event.data.turn
      openStep = null
    } else if (event.type === 'turn/end') {
      openTurn = null
      openStep = null
    } else if (event.type === 'step/start') {
      openStep = event.data.step
    } else if (event.type === 'step/end') {
      openStep = null
    } else if (event.type === 'compaction/start') {
      activeCompactionStart = event
    } else if (event.type === 'compaction/end') {
      if (
        activeCompactionStart &&
        activeCompactionStart.data.compactionId === event.data.compactionId
      ) {
        activeCompactionStart = undefined
      }
    }
  }

  return {
    openTurn,
    openStep,
    unmatchedCompactionStart: activeCompactionStart,
    latestEndSeedSeq,
    eventsBySeq,
  }
}

/**
 * Inspect the live DSH session surface and build Penro's atomic node list.
 */
export async function projectSessionSurface(params: {
  readonly session: Session
  readonly tokenMeter: TokenMeter
  readonly archiveStore: PenroArchiveStore
  readonly requestHeader?: EpochHeader
}): Promise<SurfaceProjectionSnapshot> {
  const { session, tokenMeter, archiveStore, requestHeader } = params

  // Capture log events, surface nodes, token measurement, and metadata reconciliation inside
  // the SAME per-session lock as WAL staging/commit so a concurrent projection can NEVER
  // reconcile or prune against a pre-commit stale snapshot!
  const locked = await archiveStore.withSessionLock(session.id, async () => {
    let allEvents = await session.readEvents(SessionLogOffset(0))
    for (let retry = 0; retry < 3 && allEvents.length < Number(session.seq); retry += 1) {
      allEvents = await session.readEvents(SessionLogOffset(0))
    }
    const measurement = tokenMeter.measure(session, requestHeader)
    const surfaceSeqs = [...session.surface.nodes]
    const lifecycle = inspectLogLifecycle(allEvents)

    // Pre-scan authenticated Penro/compaction summary node IDs on the surface so
    // seeded/forked or recovered sessions advance `nextNodeId` above all inherited IDs.
    const observedSurfaceIds: string[] = []
    for (const seq of surfaceSeqs) {
      const ev = lifecycle.eventsBySeq.get(Number(seq))
      if (!ev || ev.type !== 'user/message') continue
      const sourceKind = readSourceKind(ev.data.source)
      if (sourceKind === 'penro-summary' || sourceKind === 'compact-checkpoint') {
        const explicitId = readSourceNodeId(ev.data.source)
        if (explicitId) observedSurfaceIds.push(explicitId)
        else {
          const msg = session.deriveEventMessage(ev)
          const parsed = msg ? parseSummaryContent(renderMessageText(msg)) : null
          if (parsed?.nodeId) observedSurfaceIds.push(parsed.nodeId)
        }
      }
    }

    // Reconcile inherited fork state, pending commit intents, rollback skew, and node counters safely
    const reconciledMeta = await archiveStore.reconcileSessionUnlocked({
      sessionId: session.id,
      parentSessionId: session.header.parentSession ? String(session.header.parentSession) : undefined,
      isSeeded: Boolean(session.header.isSeeded),
      inheritedEventCount: Number(session.inheritedEventCount),
      observedNodeIds: observedSurfaceIds,
      currentLogLength: allEvents.length,
      allEvents,
      getLiveLogLength: () => Number(session.seq),
    })

    return { measurement, surfaceSeqs, lifecycle, meta: reconciledMeta }
  })

  const { measurement, surfaceSeqs, lifecycle } = locked
  const { eventsBySeq, openTurn, openStep, unmatchedCompactionStart, latestEndSeedSeq } = lifecycle

  const tokensBySeq = new Map<number, number>()
  const heuristicTokensBySeq = new Map<number, number>()
  for (const node of measurement.nodes) {
    tokensBySeq.set(Number(node.seq), node.tokens)
    heuristicTokensBySeq.set(Number(node.seq), node.heuristicTokens)
  }

  let meta = locked.meta
  let metaDirty = false

  const nodes: PolicyNode[] = []
  const rawJsonByNodeId = new Map<string, string>()
  const seenActiveIds = new Set<string>()
  let systemTokens = 0

  const pushUniqueNode = (node: PolicyNode, rawMessages: readonly Message[]): void => {
    if (seenActiveIds.has(node.id)) {
      throw new Error(
        `Penro surface projection detected duplicate active node ID "${node.id}". Aborting fail-closed to protect archive provenance.`,
      )
    }
    seenActiveIds.add(node.id)
    rawJsonByNodeId.set(node.id, JSON.stringify(rawMessages))
    nodes.push(node)
  }

  let idx = 0
  while (idx < surfaceSeqs.length) {
    const seq = surfaceSeqs[idx]!
    const event = eventsBySeq.get(Number(seq))
    if (!event) {
      idx += 1
      continue
    }

    // Projection-aware derivation (applies image-offload and any DSH message projections)
    const msg = session.deriveEventMessage(event)
    if (msg === null) {
      idx += 1
      continue
    }

    // Protected system head (node 0)
    if (idx === 0 && event.type === 'system/message') {
      systemTokens += tokensBySeq.get(Number(seq)) ?? estimateMessageTokens(msg)
      idx += 1
      continue
    }

    if (event.type === 'system/message' || event.type === 'developer/message') {
      const text = renderMessageText(msg)
      const alloc = archiveStore.ensureRawNodeId(meta, Number(seq))
      meta = alloc.meta
      if (alloc.allocated) metaDirty = true
      pushUniqueNode(
        {
          id: alloc.id,
          kind: 'work',
          tokens: tokensBySeq.get(Number(seq)) ?? estimateTokens(text),
          complete: true,
          cue: buildCue(event.type === 'system/message' ? 'system' : 'developer', text),
          startSeq: Number(seq),
          endSeq: Number(seq),
          surfaceSeqs: [Number(seq)],
          visibleText: text,
          isUserRequest: false,
        },
        [msg],
      )
      idx += 1
      continue
    }

    if (event.type === 'user/message') {
      const text = renderMessageText(msg)
      const sourceKind = readSourceKind(event.data.source)

      // 1. Authenticated Penro or compaction summaries ONLY (never trust raw user prose!)
      if (sourceKind === 'penro-summary' || sourceKind === 'compact-checkpoint') {
        const parsedSummary = parseSummaryContent(text)
        let nodeId = readSourceNodeId(event.data.source) ?? parsedSummary?.nodeId
        if (!nodeId) {
          const k = String(seq)
          if (meta.seqToNodeId[k]) {
            nodeId = meta.seqToNodeId[k]!
          } else {
            const xAlloc = archiveStore.allocateNodeId(meta, 'x')
            nodeId = xAlloc.id
            meta = {
              ...xAlloc.meta,
              seqToNodeId: { ...xAlloc.meta.seqToNodeId, [k]: xAlloc.id },
            }
            metaDirty = true
          }
        }
        const summaryBody = parsedSummary?.bodyWithoutDirectory ?? text
        pushUniqueNode(
          {
            id: nodeId,
            kind: 'summary',
            tokens: tokensBySeq.get(Number(seq)) ?? estimateTokens(text),
            complete: true,
            cue: buildCue('summary', summaryBody),
            startSeq: Number(seq),
            endSeq: Number(seq),
            surfaceSeqs: [Number(seq)],
            visibleText: text,
            isUserRequest: false,
          },
          [msg],
        )
        idx += 1
        continue
      }

      // 2. Authenticated Penro receipts ONLY
      if (sourceKind === 'penro-receipt') {
        const alloc = archiveStore.ensureRawNodeId(meta, Number(seq))
        meta = alloc.meta
        if (alloc.allocated) metaDirty = true
        pushUniqueNode(
          {
            id: alloc.id,
            kind: 'receipt',
            tokens: tokensBySeq.get(Number(seq)) ?? estimateTokens(text),
            complete: true,
            cue: 'receipt',
            startSeq: Number(seq),
            endSeq: Number(seq),
            surfaceSeqs: [Number(seq)],
            visibleText: text,
            isUserRequest: false,
          },
          [msg],
        )
        idx += 1
        continue
      }

      // 3. Genuine human user request vs runtime-context / plugin user-role injections
      const isGenuineUser = sourceKind === 'user'
      const alloc = archiveStore.ensureRawNodeId(meta, Number(seq))
      meta = alloc.meta
      if (alloc.allocated) metaDirty = true
      pushUniqueNode(
        {
          id: alloc.id,
          kind: isGenuineUser ? 'user' : 'work',
          tokens: tokensBySeq.get(Number(seq)) ?? estimateTokens(text),
          complete: true,
          cue: buildCue(isGenuineUser ? 'user' : (sourceKind ?? 'context'), text),
          startSeq: Number(seq),
          endSeq: Number(seq),
          surfaceSeqs: [Number(seq)],
          visibleText: text,
          isUserRequest: isGenuineUser,
        },
        [msg],
      )
      idx += 1
      continue
    }

    if (event.type === 'assistant/message') {
      const assistantCalls = extractToolCalls(event.data.message.content)
      const callNameById = new Map<string, string>(assistantCalls.map(c => [String(c.id), c.name]))
      const pendingCalls = new Set<string>(assistantCalls.map(c => String(c.id)))
      const groupSeqs: number[] = [Number(seq)]
      const groupTexts: string[] = [renderMessageText(msg)]
      const groupMsgs: Message[] = [msg]
      let groupTokens = tokensBySeq.get(Number(seq)) ?? estimateMessageTokens(msg)
      const targets: string[] = assistantCalls.map(c => summarizeToolCall(c.name, c.arguments))

      let scan = idx + 1
      while (pendingCalls.size > 0 && scan < surfaceSeqs.length) {
        const nextSeq = surfaceSeqs[scan]!
        const nextEvent = eventsBySeq.get(Number(nextSeq))
        if (!nextEvent) {
          scan += 1
          continue
        }
        const nextMsg = session.deriveEventMessage(nextEvent)
        if (nextMsg === null) {
          groupSeqs.push(Number(nextSeq))
          scan += 1
          continue
        }
        if (nextEvent.type === 'tool/result') {
          const callId = String(nextEvent.data.message.toolCallId)
          groupSeqs.push(Number(nextSeq))
          groupTexts.push(renderMessageText(nextMsg, callNameById.get(callId)))
          groupMsgs.push(nextMsg)
          groupTokens += tokensBySeq.get(Number(nextSeq)) ?? estimateMessageTokens(nextMsg)
          pendingCalls.delete(callId)
          scan += 1
          continue
        }
        break
      }

      const complete = pendingCalls.size === 0
      const alloc = archiveStore.ensureRawNodeId(meta, Number(seq))
      meta = alloc.meta
      if (alloc.allocated) metaDirty = true

      const visibleText = groupTexts.join('\n\n')
      const cue =
        targets.length > 0
          ? targets.slice(0, 3).join('; ')
          : buildCue('assistant', visibleText)

      const kind: PolicyNodeKind = 'work'
      pushUniqueNode(
        {
          id: alloc.id,
          kind,
          tokens: groupTokens,
          complete,
          cue,
          targets,
          startSeq: groupSeqs[0]!,
          endSeq: groupSeqs[groupSeqs.length - 1]!,
          surfaceSeqs: groupSeqs,
          visibleText,
          isUserRequest: false,
        },
        groupMsgs,
      )

      idx = scan
      continue
    }

    // Defensive fallback for orphan tool/result
    const text = renderMessageText(msg)
    const alloc = archiveStore.ensureRawNodeId(meta, Number(seq))
    meta = alloc.meta
    if (alloc.allocated) metaDirty = true
    pushUniqueNode(
      {
        id: alloc.id,
        kind: 'work',
        tokens: tokensBySeq.get(Number(seq)) ?? estimateTokens(text),
        complete: true,
        cue: buildCue('tool', text),
        startSeq: Number(seq),
        endSeq: Number(seq),
        surfaceSeqs: [Number(seq)],
        visibleText: text,
        isUserRequest: false,
      },
      [msg],
    )
    idx += 1
  }

  const surfaceNodeTokens = systemTokens + nodes.reduce((acc, n) => acc + n.tokens, 0)
  // Prefer DSH's full request envelope total (includes tool definitions + usage anchor)
  const totalTokens = Math.max(surfaceNodeTokens, measurement.totalTokens)

  return {
    nodes,
    totalTokens,
    surfaceNodeTokens,
    systemTokens,
    meta,
    metaDirty,
    heuristicTokensBySeq,
    tokensBySeq,
    eventsBySeq,
    rawJsonByNodeId,
    openTurn,
    openStep,
    unmatchedCompactionStart,
    latestEndSeedSeq,
  }
}

export function parseToolCallArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed JSON arguments during inspection
  }
  return {}
}

export function extractToolCalls(
  content: readonly ContentBlock[],
): { readonly id: ToolCallId; readonly name: string; readonly arguments: Record<string, unknown> }[] {
  const out: { readonly id: ToolCallId; readonly name: string; readonly arguments: Record<string, unknown> }[] = []
  for (const block of content) {
    if (block.type === 'tool-call') {
      out.push({
        id: block.id,
        name: block.name,
        arguments: parseToolCallArgs(block.arguments),
      })
    }
  }
  return out
}

/**
 * Render message blocks verbatim without stripping leading/trailing whitespace,
 * preserving attachment IDs, tool call IDs, and block boundaries.
 */
export function renderMessageText(message: Message, toolNameHint?: string): string {
  const parts: string[] = []
  const rolePrefix =
    message.role === 'tool'
      ? `[tool:${toolNameHint ?? 'tool'} call=${String(message.toolCallId)}${message.isError ? ' error=true' : ''}]`
      : `[${message.role}]`

  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'reasoning':
        parts.push(`<reasoning>${block.text}</reasoning>`)
        break
      case 'tool-call':
        parts.push(`call ${block.name}#${String(block.id)}(${block.arguments})`)
        break
      case 'image':
        parts.push(
          `[image:${block.attachment.attachmentId} ${block.attachment.mediaType} ${block.attachment.width}x${block.attachment.height}]`,
        )
        break
      case 'file':
        parts.push(`[file:${block.attachment.attachmentId}]`)
        break
      default:
        parts.push(`[${block.type}]`)
        break
    }
  }

  const body = parts.join('\n')
  if (message.role === 'user') return body
  return body.length > 0 ? `${rolePrefix}\n${body}` : rolePrefix
}

function readSourceKind(source: unknown): string | undefined {
  if (typeof source === 'object' && source !== null && 'kind' in source) {
    const k = (source as { kind?: unknown }).kind
    return typeof k === 'string' ? k : undefined
  }
  return undefined
}

function readSourceNodeId(source: unknown): string | undefined {
  if (typeof source === 'object' && source !== null && 'nodeId' in source) {
    const id = (source as { nodeId?: unknown }).nodeId
    return typeof id === 'string' && /^[rx]\d{6,}$/.test(id) ? id : undefined
  }
  return undefined
}

function estimateMessageTokens(msg: Message): number {
  return estimateTokens(renderMessageText(msg))
}

function summarizeToolCall(name: string, args: Record<string, unknown>): string {
  const argHint =
    typeof args.path === 'string'
      ? args.path
      : typeof args.file_path === 'string'
        ? args.file_path
        : typeof args.command === 'string'
          ? args.command
          : typeof args.query === 'string'
            ? args.query
            : typeof args.action === 'string'
              ? args.action
              : ''
  if (!argHint) return name
  const shortHint = argHint.replace(/\s+/g, ' ').trim().slice(0, 32)
  return `${name} ${shortHint}`
}

function buildCue(prefix: string, text: string): string {
  const firstNonEmpty = text
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0 && !l.startsWith('['))
  if (!firstNonEmpty) return prefix
  const clean = firstNonEmpty.replace(/\s+/g, ' ')
  return clean.length <= 56 ? clean : clean.slice(0, 55) + '…'
}
