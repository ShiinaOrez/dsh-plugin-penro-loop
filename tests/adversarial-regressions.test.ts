import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import * as CompactCommand from '@deepseek-ai/dsh-command-compact'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import LocalSpillStore from '@deepseek-ai/dsh-spill-local'

import PenroLoopPlugin, {
  PenroLoopEngine,
  PolicyController,
  SessionEstimators,
  resolvePricingRatios,
  computeCallCostUsd,
  computeUsableWindow,
  extractReadObservation,
  runTimeTravelConsultation,
  type PenroLoopConfig,
  type PolicyNode,
} from '../src/index.js'
import { expectedFoldOut, expectedSummaryOut } from '../src/policy/index.js'
import { assertTimeTravelAuthorized } from '../src/time-travel.js'
import { encodeReadableLines, recoverReadableBody } from '../src/archive/line-codec.js'
import { projectSessionSurface } from '../src/surface/mapper.js'
import { commitPenroReplace } from '../src/surface/commit.js'
import { assertDeepSeekWireSerializable } from './helpers.js'

type ScriptedResponder = (options: GenerateOptions, callIndex: number) => StreamChunk[]

class RegressionAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  private idx = 0

  constructor(
    private readonly contextWindow: number,
    private readonly responder: ScriptedResponder,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const i = this.idx
    this.idx += 1
    const chunks = this.responder(options, i)
    for (const c of chunks) {
      yield c
    }
  }
}

function stopChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 800, cacheReadTokens: 400, outputTokens: 80 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function bootTestEnv(params?: {
  readonly tempDir?: string
  readonly contextWindow?: number
  readonly penroConfig?: PenroLoopConfig
  readonly responder?: ScriptedResponder
  readonly cleanupTempDir?: boolean
}) {
  const tempDir = params?.tempDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-penro-reg-')))
  const ctx = new Context()
  ctx.plugin(Storage)
  ctx.plugin(StorageJson, { root: path.join(tempDir, 'storages') })
  ctx.plugin(StorageDomain, { backend: 'json' })
  ctx.plugin(LocalSpillStore, { root: path.join(tempDir, 'spills') })
  ctx.plugin(LlmRuntime)
  ctx.plugin(JsonlSessionPersistence, { root: path.join(tempDir, 'sessions') })
  ctx.plugin(PersistedSessionDataService)
  ctx.plugin(SessionStore)
  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(TokenMeter)
  ctx.plugin(SystemPrompt)
  ctx.plugin(ToolsService)
  ctx.plugin(NativeToolRegistry)
  ctx.plugin(CommandRuntime)
  ctx.plugin(CompactCommand)
  ctx.plugin(AgentRegistry)
  ctx.plugin(AgentLoop)
  ctx.plugin(PenroLoopPlugin, params?.penroConfig ?? { preset: 'latest' })

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Cordis mount timeout')), 5000)
    ctx.inject(['compaction', 'agents', 'commands', 'tools', 'llm', 'systemPrompt'], () => {
      clearTimeout(t)
      resolve()
    })
  })

  const adapter = new RegressionAdapter(
    params?.contextWindow ?? 128_000,
    params?.responder ?? (() => stopChunks('Compact distilled summary.')),
  )
  ctx.llm.registerAdapter(['mock-provider'], adapter)

  const engine = ctx.compaction as PenroLoopEngine
  const shouldRemove = params?.cleanupTempDir ?? params?.tempDir === undefined

  return {
    ctx,
    tempDir,
    adapter,
    engine,
    async cleanup() {
      await ctx.fiber.dispose()
      if (shouldRemove) {
        await fs.rm(tempDir, { recursive: true, force: true })
      }
    },
  }
}

async function waitTurn(ctx: Context, agent: Agent, text: string): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    let running = false
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Turn timed out (status=${agent.status})`))
    }, 8000)
    const off = ctx.on('agent/status', ({ agent: a, status }) => {
      if (a !== agent) return
      if (status === 'running') running = true
      else if (running && status === 'idle') {
        clearTimeout(timer)
        off()
        resolve()
      }
    })
  })
  agent.send(
    createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    'next-turn',
    true,
  )
  await done
}

describe('Adversarial Regression Suite (P0 / P1 / P2)', () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  // ── P1-17, P1-18, P1-15, P1-16: Mathematical fidelity & policy state ─────

  it('P1-17 & P1-18: matches frozen v1.0-paper estimators, caps, and marginal fold formulas', () => {
    const est = new SessionEstimators('paper-v1')
    // 1. Initial tau=10, reread gap=1 -> blends before [4,40] clamp -> ~7.8607
    est.onStep()
    est.recordFileRead('src/app.ts')
    est.onStep()
    est.recordFileRead('src/app.ts')
    assert.ok(
      Math.abs(est.tau - 7.8607) < 0.01,
      `Expected tau ~= 7.8607, got ${est.tau}`,
    )

    // 2. Initial sumRatio=0.08, observed ratio=1.0 -> observation clamped to 0.35 -> 0.7*0.08 + 0.3*0.35 = 0.161
    est.recordCompactionOutcome({
      kind: 'summary',
      removedRawTokens: 1000,
      removedSummaryTokens: 0,
      summaryTokens: 1000,
      outputTokens: 10_000,
      includedCompletedTurn: true,
    })
    assert.ok(
      Math.abs(est.ewmaSummaryRatio - 0.161) < 0.001,
      `Expected sumRatio ~= 0.161, got ${est.ewmaSummaryRatio}`,
    )
    // 3. Initial compactOut=1000, sample=10000 -> observation clamped to 4500 -> 0.7*1000 + 0.3*4500 = 2050
    assert.ok(
      Math.abs(est.ewmaCompactOut - 2050) < 1,
      `Expected compactOut ~= 2050, got ${est.ewmaCompactOut}`,
    )

    // 4. Growth P90 index = min(n-1, floor(0.9*n)) -> initial [480,915,1584,2024] + 12000 -> P90 = 12000 -> brakingMargin = 24000
    const estGrowth = new SessionEstimators('paper-v1')
    estGrowth.recordTokenGrowth(12_000)
    assert.equal(estGrowth.getBrakingMargin(112_000), 24_000)

    // 5. expectedSummaryOut capped at 4500 -> 100K completed -> 95,500 saved tokens
    const freshPaper = new SessionEstimators('paper-v1')
    assert.equal(expectedSummaryOut(100_000, freshPaper.ewmaSummaryRatio), 4500)
    assert.equal(100_000 - expectedSummaryOut(100_000, freshPaper.ewmaSummaryRatio), 95_500)

    // 6. paper-v1 marginal fold output delta vs latest mixedRatio
    const paperFoldOut = expectedFoldOut(4000, freshPaper.ewmaFoldRatio) // 4000 * 0.4 = 1600
    const paperMarginal = Math.max(0, paperFoldOut - freshPaper.ewmaCompactOut) // max(0, 1600 - 1000) = 600
    assert.equal(paperMarginal, 600)

    // 3b. Missing outputTokens falls back to summaryTokens (frozen v1.0-paper: 1000 -> 0.7*1000 + 0.3*3000 = 1600)
    const estMissingOut = new SessionEstimators('paper-v1')
    estMissingOut.recordCompactionOutcome({
      kind: 'summary',
      removedRawTokens: 10_000,
      removedSummaryTokens: 0,
      summaryTokens: 3_000,
      includedCompletedTurn: true,
    })
    assert.equal(estMissingOut.ewmaCompactOut, 1600, 'Missing outputTokens must fall back to summaryTokens')

    // 7. Exact Round 2 frozen counterexample: activeRent = 41,400 and first active advisory fires on call 20 (NOT 19)!
    const frozenCtrl = new PolicyController(new SessionEstimators('paper-v1'), 1, 2.0)
    const paperRates = resolvePricingRatios(undefined, 'unknown-default-10-1-50')
    const mixedNodes: PolicyNode[] = [
      { id: 'r000001', kind: 'user', tokens: 100, complete: true, cue: 'u1', startSeq: 1, endSeq: 1, surfaceSeqs: [1], visibleText: 'u1', isUserRequest: true },
      { id: 'r000002', kind: 'work', tokens: 24_000, complete: true, cue: 'w1', startSeq: 2, endSeq: 2, surfaceSeqs: [2], visibleText: 'w1', isUserRequest: false },
      { id: 'r000003', kind: 'user', tokens: 100, complete: true, cue: 'u2', startSeq: 3, endSeq: 3, surfaceSeqs: [3], visibleText: 'u2', isUserRequest: true },
      { id: 'r000004', kind: 'work', tokens: 45_000, complete: true, cue: 'w2', startSeq: 4, endSeq: 4, surfaceSeqs: [4], visibleText: 'w2', isUserRequest: false },
      { id: 'r000005', kind: 'work', tokens: 1_000, complete: true, cue: 'w3', startSeq: 5, endSeq: 5, surfaceSeqs: [5], visibleText: 'w3', isUserRequest: false },
    ]
    let firstActiveCall = -1
    for (let call = 1; call <= 22; call += 1) {
      const dec = frozenCtrl.decide({
        nodes: mixedNodes,
        latestTokens: 71_000,
        usableWindow: 112_000,
        pricing: paperRates,
        advanceStep: true,
      })
      if (call === 1) {
        assert.equal(frozenCtrl.toSnapshot().rentActive, 41_400, 'Active rent must equal netActiveOnly (41,400)')
      }
      if (dec.reason === 'active-economic' && firstActiveCall === -1) {
        firstActiveCall = call
      }
    }
    assert.equal(firstActiveCall, 20, `Frozen paper-v1 counterexample must fire active advisory on call 20 (got ${firstActiveCall})`)
  })

  it('P1-15: consumes advisory rent on delivery so ignored advisories do not spam every step', () => {
    const controller = new PolicyController(new SessionEstimators('paper-v1'), 1)
    const pricing = resolvePricingRatios('openai', 'gpt-6-astra')
    const nodes: PolicyNode[] = [
      { id: 'r000001', kind: 'user', tokens: 200, complete: true, cue: 'Turn 1', startSeq: 1, endSeq: 1, surfaceSeqs: [1], visibleText: 'Turn 1', isUserRequest: true },
      { id: 'r000002', kind: 'work', tokens: 25_000, complete: true, cue: 'Heavy work', startSeq: 2, endSeq: 3, surfaceSeqs: [2, 3], visibleText: 'work', isUserRequest: false },
      { id: 'r000003', kind: 'user', tokens: 200, complete: true, cue: 'Turn 2', startSeq: 4, endSeq: 4, surfaceSeqs: [4], visibleText: 'Turn 2', isUserRequest: true },
      { id: 'r000004', kind: 'work', tokens: 300, complete: true, cue: 'Small step', startSeq: 5, endSeq: 5, surfaceSeqs: [5], visibleText: 'ok', isUserRequest: false },
    ]

    const firedIndices: number[] = []
    for (let i = 0; i < 12; i += 1) {
      const dec = controller.decide({
        nodes,
        latestTokens: 25_700,
        usableWindow: 112_000,
        pricing,
        advanceStep: true,
      })
      if (dec.reason !== 'none') firedIndices.push(i)
    }
    assert.ok(firedIndices.length >= 2, `Expected repeated advisories only after rent re-accrues, got ${JSON.stringify(firedIndices)}`)
    assert.ok(
      firedIndices[1]! - firedIndices[0]! >= 4,
      `Ignored advisory must consume rent and wait >=4 steps before re-firing (got ${JSON.stringify(firedIndices)})`,
    )
  })

  it('P1-16: preview() is strictly pure and leaves serialized policy snapshot byte-identical', () => {
    const controller = new PolicyController(new SessionEstimators('latest'), 1)
    const pricing = resolvePricingRatios('openai', 'gpt-6-astra')
    const urgentNodes: PolicyNode[] = [
      { id: 'r000001', kind: 'user', tokens: 200, complete: true, cue: 'T1', startSeq: 1, endSeq: 1, surfaceSeqs: [1], visibleText: 'T1', isUserRequest: true },
      { id: 'r000002', kind: 'work', tokens: 95_000, complete: true, cue: 'Huge', startSeq: 2, endSeq: 3, surfaceSeqs: [2, 3], visibleText: 'Huge', isUserRequest: false },
      { id: 'r000003', kind: 'user', tokens: 200, complete: true, cue: 'T2', startSeq: 4, endSeq: 4, surfaceSeqs: [4], visibleText: 'T2', isUserRequest: true },
    ]

    const beforeSnap = JSON.stringify(controller.toSnapshot())
    const previewDec = controller.preview({
      nodes: urgentNodes,
      latestTokens: 108_000,
      usableWindow: 112_000,
      pricing,
    })
    assert.equal(previewDec.reason, 'hard-urgent')
    const afterSnap = JSON.stringify(controller.toSnapshot())
    assert.equal(afterSnap, beforeSnap, 'preview() must never mutate policy controller state')

    const actualDec = controller.decide({
      nodes: urgentNodes,
      latestTokens: 108_000,
      usableWindow: 112_000,
      pricing,
      advanceStep: true,
    })
    assert.equal(actualDec.reason, 'hard-urgent', 'Preview must not suppress subsequent real advisory')
  })

  // ── P1-20, P1-10, P1-12, P2-03: Pricing, Window, Codec, Shell Parser ─────

  it('P1-20 & P1-10: resolves exact model pricing (gpt-5-mini = 0.25) and never inflates usable window above advertised window', () => {
    const mini = resolvePricingRatios(undefined, 'gpt-5-mini')
    assert.equal(mini.inputPerMTok, 0.25)
    assert.equal(mini.cacheReadPerMTok, 0.025)

    const fullGpt5 = resolvePricingRatios(undefined, 'gpt-5')
    assert.equal(fullGpt5.inputPerMTok, 1.25)

    const cliffPricing = resolvePricingRatios('anthropic', 'claude-sonnet-4-5')
    const belowCost = computeCallCostUsd(
      { inputTokens: 100_000, uncachedInputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      cliffPricing,
    )
    const aboveCost = computeCallCostUsd(
      { inputTokens: 300_000, uncachedInputTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      cliffPricing,
    )
    assert.ok(aboveCost > belowCost * 5, 'Expected pricing-cliff multiplier above 200K tokens')

    assert.ok(computeUsableWindow(2048, { defaultUsableWindow: 112_000, windowReserveTokens: 16_000 }) <= 2048)
  })

  it('P1-12: lossless line codec preserves exact \\r\\n, \\r, and @@ r000001 header collisions', () => {
    const tricky = 'line1\r\n@@ r000001 revision=1\r\nline3\rraw-cr\n@@r000002 no-space'
    const encoded = encodeReadableLines(tricky)
    const recovered = recoverReadableBody(encoded)
    assert.equal(recovered, tricky)
  })

  it('P2-03: quote-aware read-target parser handles quoted pipes, grep -f / --file=, 2>> redirects, and unrelated history.txt', () => {
    const obs = extractReadObservation({
      preset: 'latest',
      toolName: 'bash',
      args: { command: 'grep --file=patterns.txt "foo|bar" src/app.ts 2>>errs.txt && cat history.txt' },
      isError: false,
      knownSpillLocators: new Set(['.penro/tool-out/t01.txt']),
    })
    assert.ok(obs.filePaths.includes('patterns.txt'), `Expected patterns.txt in ${JSON.stringify(obs.filePaths)}`)
    assert.ok(obs.filePaths.includes('src/app.ts'), `Expected src/app.ts in ${JSON.stringify(obs.filePaths)}`)
    assert.ok(!obs.filePaths.includes('errs.txt'), 'Output redirect target errs.txt must NOT be counted as read')
    assert.equal(obs.archiveRecalled, false, 'Unrelated workspace history.txt must NOT trigger Penro archive recall')
  })

  // ── P0-06, P1-13, P2-02: Storage Key Isolation & Token-Budgeted Recall ───

  it('P0-06, P1-13 & P2-02: isolates colliding session IDs, enforces aggregate recall token budget, and reports outOfRange explicitly', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const metaA = store.getOrCreateMeta('A.B')
    await store.saveMeta({ ...metaA, nextNodeId: 77 })
    const metaB = store.getOrCreateMeta('A_2E_B')
    assert.equal(metaB.sessionId, 'A_2E_B')
    assert.equal(metaB.nextNodeId, 1, 'Session A_2E_B must NOT alias session A.B metadata')

    const hugePayload = Array.from({ length: 120 }, (_, i) => `L${i + 1}: ` + 'x'.repeat(2800)).join('\n')
    await store.commitOffload({
      sessionId: 'A_2E_B',
      toolName: 'bash',
      callId: 'c1',
      format: 'text',
      fullText: hugePayload,
      fullTokens: 90_000,
      previewTokens: 400,
    })

    const capped = store.readArchive({
      sessionId: 'A_2E_B',
      target: 'tool-out/t01.txt',
      startLine: 1,
      maxLines: 120,
      maxTokens: 12_000,
    })
    assert.equal(capped.truncated, true)
    assert.ok(capped.tokenCount <= 12_000, `Expected <=12000 tokens, got ${capped.tokenCount}`)
    assert.ok(capped.nextStartLine && capped.nextStartLine > 1)

    const eof = store.readArchive({
      sessionId: 'A_2E_B',
      target: 'tool-out/t01.txt',
      startLine: 99_999,
    })
    assert.equal(eof.outOfRange, true)

    assert.throws(
      () => store.readArchive({ sessionId: 'A_2E_B', target: 'tool-out/t01.txt', startLine: 10, endLine: 5 }),
      /Invalid line range/,
    )
  })

  // ── P1-01: Concurrent metadata writes & offload handle serialization ─────

  it('P1-01: serializes concurrent metadata mutations and overlapping offload handle allocations without lost updates', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const origSave = store.saveMeta.bind(store)
    store.saveMeta = async meta => {
      await new Promise(r => setTimeout(r, 12))
      return origSave(meta)
    }

    const sid = 'concurrent-session-1'
    const [o1, o2, o3] = await Promise.all([
      store.allocateOffloadId(sid, 'text').then(id =>
        store.commitOffload({
          sessionId: sid,
          offloadId: id,
          toolName: 'ptc',
          callId: 'c1',
          format: 'text',
          fullText: 'payload-1',
          fullTokens: 1000,
          previewTokens: 100,
        }),
      ),
      store.allocateOffloadId(sid, 'text').then(id =>
        store.commitOffload({
          sessionId: sid,
          offloadId: id,
          toolName: 'ptc',
          callId: 'c2',
          format: 'text',
          fullText: 'payload-2',
          fullTokens: 1000,
          previewTokens: 100,
        }),
      ),
      store.mutateMeta(sid, m => ({
        meta: { ...m, ledger: { ...m.ledger, calls: m.ledger.calls + 1 } },
        result: 'ok',
      })),
    ])

    assert.notEqual(o1.offloadId, o2.offloadId, 'Overlapping offloads must allocate distinct handles')
    assert.equal(o3, 'ok')
    const finalMeta = store.getOrCreateMeta(sid)
    assert.equal(finalMeta.ledger.offloadsCompleted, 2)
    assert.equal(finalMeta.ledger.calls, 1)
  })

  // ── P0-02, P0-03, P1-07, P1-08: Compaction locking, fault isolation, shrink ─

  it('P0-02: concurrent compactRegion allows only 1 transaction and keeps V4 JSONL log valid', async () => {
    const env = await bootTestEnv({
      responder: () => stopChunks('Short summary.'),
    })
    cleanups.push(() => env.cleanup())

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('p0-02-concurrent'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })

    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    const u1 = s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'First '.repeat(300) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const a1 = s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Reply '.repeat(300) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Keep me' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    const results = await Promise.allSettled([
      env.ctx.compaction.compactRegion(u1.seq, a1.seq, agent),
      env.ctx.compaction.compactRegion(u1.seq, a1.seq, agent),
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent compaction must succeed')
    assert.equal(rejected.length, 1, 'Second concurrent compaction must reject')
    assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof ManualCompactionError)

    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await env.ctx.sessions.flush(s)

    const env2 = await bootTestEnv({ tempDir: env.tempDir, cleanupTempDir: false })
    cleanups.push(() => env2.cleanup())
    const reopened = await env2.ctx.sessionData.open(s.id, { mode: 'read' })
    const events = await reopened.readEvents(SessionLogOffset(0))
    assert.equal(events.filter(e => e.type === 'compaction/start').length, 1)
    assert.equal(events.filter(e => e.type === 'compaction/end').length, 1)
  })

  it('P0-03: post-commit metadata failure does NOT append a second compaction/end and preserves V4 replay', async () => {
    const env = await bootTestEnv({
      responder: () => stopChunks('Compact OK.'),
    })
    cleanups.push(() => env.cleanup())

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('p0-03-meta-fail'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })

    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Old context '.repeat(400) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Old answer '.repeat(400) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.append('turn/start', { turn: 2 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Latest short question.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Fail the 3rd saveMeta call (post-commit metadata finalization AFTER billing & pre-commit intent save!)
    const store = env.engine.getArchiveStore()
    const origSave = store.saveMeta.bind(store)
    let saveCalls = 0
    let allowPostSave = false
    store.saveMeta = async meta => {
      saveCalls += 1
      if (!allowPostSave && saveCalls === 3) throw new Error('Simulated post-commit disk error')
      return origSave(meta)
    }

    const ac = new AbortController()
    const cmdRes = await env.ctx.commands.execute(agent, '/compact', [], ac.signal)
    assert.equal(cmdRes?.result.kind, 'success')

    const events = await s.readEvents(SessionLogOffset(0))
    const ends = events.filter(e => e.type === 'compaction/end')
    assert.equal(ends.length, 1, 'Must emit exactly ONE compaction/end even if post-commit saveMeta fails')

    // Resume / re-project reconciles `pendingCommitIntent` automatically so provenance, checkpoint & ledger are restored!
    allowPostSave = true
    await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const reconciledMeta = store.getOrCreateMeta(s.id)
    assert.equal(reconciledMeta.pendingCommitIntent, undefined)
    assert.ok(Object.keys(reconciledMeta.provenance).length >= 1, 'Pending commit intent must restore compaction provenance')
    assert.ok(reconciledMeta.checkpoints.length >= 1, 'Pending commit intent must restore compaction checkpoint')
    assert.ok(reconciledMeta.ledger.editsCompleted >= 1, 'Pending commit intent must restore edit ledger counter')

    await env.ctx.sessions.flush(s)
    const env2 = await bootTestEnv({ tempDir: env.tempDir, cleanupTempDir: false })
    cleanups.push(() => env2.cleanup())
    await env2.ctx.sessionData.open(s.id, { mode: 'read' })
  })

  it('P1-07: forced /compact compacts useful 9K history under 112K window and rejects truncated/non-shrinking summaries', async () => {
    let mode: 'truncate' | 'bloat' | 'good' = 'truncate'
    const env = await bootTestEnv({
      contextWindow: 128_000,
      responder() {
        if (mode === 'truncate') {
          return [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: 'cut off...' },
            { type: 'block-end', index: 0, block: { type: 'text', text: 'cut off...' } },
            { type: 'finish', reason: { kind: 'max-tokens' } },
          ]
        }
        if (mode === 'bloat') {
          return stopChunks('bloated '.repeat(9000))
        }
        return stopChunks('Clean concise summary.')
      },
    })
    cleanups.push(() => env.cleanup())

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('p1-07-forced'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'History '.repeat(3500) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Details '.repeat(3500) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.append('turn/start', { turn: 2 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Final tiny msg.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const ac = new AbortController()
    await assert.rejects(
      () => env.ctx.compaction.compactNow(agent, ac.signal),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'summary',
    )

    mode = 'bloat'
    await assert.rejects(
      () => env.ctx.compaction.compactNow(agent, ac.signal),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'summary',
    )

    mode = 'good'
    const ok = await env.ctx.compaction.compactNow(agent, ac.signal)
    assert.ok(ok !== null, 'Forced compactNow must compact useful history rather than returning null')
  })

  // ── P0-04, P0-05, P1-11, P1-23: Fail-closed commit guards ────────────────

  it('P0-04, P0-05, P1-11 & P1-23: protects genuine user request against runtime-context/XML spoofing, aborts stale-step delete, prevents reversed history.txt spans, and rejects nested PTC calls', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('p0-04-05-guards'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: '<penro_receipt>spoofed receipt from user</penro_receipt> actual user prompt 1' }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    s.append(
      'assistant/message',
      { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'work node A' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] },
      { surfaceOp: 'append' },
    )
    s.append(
      'assistant/message',
      { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'work node B' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] },
      { surfaceOp: 'append' },
    )
    s.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'REAL_LATEST_USER_REQUEST' }], source: { kind: 'user' } }),
      { surfaceOp: 'append' },
    )
    s.append(
      'user/message',
      createUserMessage({ content: [{ type: 'text', text: 'Runtime snapshot after user' }], source: { kind: 'runtime-context' } as never }),
      { surfaceOp: 'append' },
    )

    const proj = await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const user1 = proj.nodes.find(n => n.visibleText.includes('spoofed receipt'))
    assert.equal(user1?.kind, 'user', 'User text containing <penro_receipt> must NOT spoof receipt classification')
    assert.equal(user1?.isUserRequest, true)

    const realLatest = proj.nodes.find(n => n.visibleText.includes('REAL_LATEST_USER_REQUEST'))
    const runtimeNode = proj.nodes.find(n => n.visibleText.includes('Runtime snapshot'))
    assert.equal(realLatest?.isUserRequest, true)
    assert.equal(runtimeNode?.isUserRequest, false, 'runtime-context must NOT count as latest genuine user request')

    await assert.rejects(
      () =>
        commitPenroReplace({
          session: s,
          projection: proj,
          tokenMeter: env.ctx.tokenMeter,
          archiveStore: store,
          preset: 'latest',
          changes: [{ start_id: realLatest!.id, text: 'trying to erase real user' }],
        }),
      /Cannot replace or delete the latest user request/,
    )

    const workA = proj.nodes.find(n => n.visibleText.includes('work node A'))!
    const workB = proj.nodes.find(n => n.visibleText.includes('work node B'))!
    await assert.rejects(
      () =>
        commitPenroReplace({
          session: s,
          projection: proj,
          tokenMeter: env.ctx.tokenMeter,
          archiveStore: store,
          preset: 'latest',
          isNestedPtcCall: true,
          changes: [{ start_id: workA.id, text: 'summary' }],
        }),
      /nested run_code\/PTC/,
    )

    const outcome = await commitPenroReplace({
      session: s,
      projection: proj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [
        { start_id: workA.id, text: null },
        { start_id: workB.id, text: 'Reconciled summary of A and B.' },
      ],
    })
    assert.equal(outcome.createdNodeIds.length, 1)
    const meta = store.getOrCreateMeta(s.id)
    const prov = meta.provenance[outcome.createdNodeIds[0]!]
    assert.ok(prov, 'Expected provenance for reconciled summary')
    for (const entry of prov.directoryEntries) {
      assert.ok(
        entry.firstLine <= entry.lastLine,
        `Archive reference must never be reversed (got ${entry.ref}: ${entry.firstLine}-${entry.lastLine})`,
      )
    }

    // P0-04: Stale-step pure deletion aborted fail-closed when step closes during archiveNode delay!
    const proj2 = await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const summaryNode = proj2.nodes.find(n => n.id === outcome.createdNodeIds[0])!
    const origArchiveNode = store.archiveNode.bind(store)
    store.archiveNode = async (...args) => {
      s.append('step/end', { turn: 1, step: 1 })
      s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      return origArchiveNode(...args)
    }

    await assert.rejects(
      () =>
        commitPenroReplace({
          session: s,
          projection: proj2,
          tokenMeter: env.ctx.tokenMeter,
          archiveStore: store,
          preset: 'latest',
          changes: [{ start_id: summaryNode.id, text: null }],
        }),
      /Pure deletion aborted fail-closed/,
    )
    await env.ctx.sessions.flush(s)
    const env2 = await bootTestEnv({ tempDir: env.tempDir, cleanupTempDir: false })
    cleanups.push(() => env2.cleanup())
    await env2.ctx.sessionData.open(s.id, { mode: 'read' })
  })

  // ── P0-07: Forked/seeded child session archive inheritance ───────────────

  it('P0-07: seeded child session inherits parent archive & allocates non-colliding summary IDs', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const parentId = SessionId('p0-07-parent')
    const { agent: parentAgent } = await env.ctx.agents.create({
      sessionId: parentId,
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const ps = parentAgent.session
    ps.append('turn/start', { turn: 1 })
    ps.append('step/start', { turn: 1, step: 1 })
    ps.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Parent turn 1' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    ps.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'PARENT_SECRET_EVIDENCE_777' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    ps.append('step/end', { turn: 1, step: 1 })
    ps.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Parent turn 2' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    ps.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const pProj = await projectSessionSurface({ session: ps, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const pWork = pProj.nodes.find(n => n.visibleText.includes('PARENT_SECRET_EVIDENCE_777'))!
    const pOut = await commitPenroReplace({
      session: ps,
      projection: pProj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: pWork.id, text: 'Parent summary of turn 1.' }],
    })
    const parentSummaryId = pOut.createdNodeIds[0]!
    await env.ctx.sessions.flush(ps)

    // Fork a seeded child session from persisted parent using DSH's real fork API with parentSession lineage!
    const parentData = await env.ctx.sessionData.open(parentId, { mode: 'read' })
    const childId = SessionId('p0-07-child')
    const childData = await parentData.fork(childId, {
      at: SessionSeq(Number(ps.seq) - 1),
      meta: { parentSession: parentId },
    })
    const childSession = env.ctx.sessions.prepare(childData, { mode: 'create' })
    env.ctx.sessions.enter(childSession)
    env.ctx.sessions.announce(childSession)

    childSession.append('turn/start', { turn: 2 })
    childSession.append('step/start', { turn: 2, step: 1 })
    childSession.append('assistant/message', { turn: 2, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Child extra work' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    childSession.append('step/end', { turn: 2, step: 1 })
    childSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Child current ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    childSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const cProj = await projectSessionSurface({ session: childSession, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const inheritedRead = store.readArchive({ sessionId: childId, target: pWork.id })
    assert.ok(inheritedRead.content.includes('PARENT_SECRET_EVIDENCE_777'), 'Child session must inherit parent archive records')

    const childWork = cProj.nodes.find(n => n.visibleText.includes('Child extra work'))!
    const cOut = await commitPenroReplace({
      session: childSession,
      projection: cProj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: childWork.id, text: 'Child own summary.' }],
    })
    assert.notEqual(cOut.createdNodeIds[0], parentSummaryId, 'Child must never reuse inherited parent summary ID')
  })

  // ── P0-08 & P1-03: Cross-session Time Travel Authorization & Balanced Wire ─

  it('P0-08 & P1-03: denies cross-session Time Travel by default, honors authorizeTimeTravel callback, and rejects unbalanced cursor_seq', async () => {
    let allowGrant = false
    const authCallback = (callerSessionId: string, targetSessionId: string) =>
      allowGrant && callerSessionId === 'sess-a' && targetSessionId === 'sess-b'

    const ttConfig = {
      allowCrossSessionTimeTravel: false,
      authorizeTimeTravel: authCallback,
      pricing: [],
    }

    const env = await bootTestEnv({
      penroConfig: {
        preset: 'latest',
        enableTimeTravel: true,
        allowCrossSessionTimeTravel: false,
        authorizeTimeTravel: authCallback,
      },
      responder: () => stopChunks('Authorized cross-session consultation receipt.'),
    })
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const { agent: agentA } = await env.ctx.agents.create({
      sessionId: SessionId('sess-a'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const { agent: agentB } = await env.ctx.agents.create({
      sessionId: SessionId('sess-b'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })

    agentB.session.append('turn/start', { turn: 1 })
    agentB.session.append('step/start', { turn: 1, step: 1 })
    agentB.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'PRIVATE_B_SECRET' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const callId = brandString<ToolCallId>('call_unbalanced_1')
    const unbalancedAsst = agentB.session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: callId, name: 'mock_tool', arguments: '{}' }],
          source: { provider: 'mock-provider', model: 'gpt-6-astra' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    agentB.session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: 'tool result ok' }],
          isError: false,
        }),
      },
      { surfaceOp: 'append' },
    )
    agentB.session.append('step/end', { turn: 1, step: 1 })
    agentB.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // 1. Cross-session denied by default!
    await assert.rejects(
      () =>
        assertTimeTravelAuthorized({
          callerSessionId: String(agentA.session.id),
          targetSessionId: String(agentB.session.id),
          config: ttConfig,
        }),
      /Unauthorized cross-session/,
    )
    await assert.rejects(
      () =>
        runTimeTravelConsultation({
          ctx: env.ctx,
          liveSession: agentA.session,
          archiveStore: store,
          config: ttConfig,
          targetSessionId: String(agentB.session.id),
          question: 'Steal private B secret',
          fallbackProvider: 'mock-provider',
          fallbackModel: 'gpt-6-astra',
          maxTokens: 1024,
        }),
      /Unauthorized cross-session/,
    )

    // 2. Grant cross-session access -> unbalanced cursor_seq MUST be rejected BEFORE LLM dispatch!
    allowGrant = true
    await assert.rejects(
      () =>
        runTimeTravelConsultation({
          ctx: env.ctx,
          liveSession: agentA.session,
          archiveStore: store,
          config: ttConfig,
          targetSessionId: String(agentB.session.id),
          cursorSeq: Number(unbalancedAsst.seq),
          question: 'Consult mid-tool-call',
          fallbackProvider: 'mock-provider',
          fallbackModel: 'gpt-6-astra',
          maxTokens: 1024,
        }),
      /unresolved tool call/,
    )

    // 3. Valid balanced latest cursor succeeds and serializes cleanly on REAL DeepSeek wire!
    const res = await runTimeTravelConsultation({
      ctx: env.ctx,
      liveSession: agentA.session,
      archiveStore: store,
      config: ttConfig,
      targetSessionId: String(agentB.session.id),
      cursorSeq: Number(agentB.session.seq) - 1,
      question: 'What happened in session B?',
      fallbackProvider: 'mock-provider',
      fallbackModel: 'gpt-6-astra',
      maxTokens: 1024,
    })
    assert.ok(res.answer.includes('Authorized'))
    await assertDeepSeekWireSerializable(env.adapter.calls.at(-1)!)
  })

  // ── P1-05: Retry-safe transient notice ───────────────────────────────────

  it('P1-05: preserves transient <penro_notice> across same-step retries', async () => {
    let attemptsOnStep = 0
    const noticesSeen: boolean[] = []
    let turnNum = 0

    const env = await bootTestEnv({
      contextWindow: 14_000,
      penroConfig: {
        preset: 'latest',
        windowReserveTokens: 2_000,
        enableIngressOffload: false,
        autoCompactionFallback: true,
        maxOverflowRetries: 1,
      },
      responder(options, callIndex) {
        if (String(options.purpose) === 'compaction') {
          return stopChunks('Recovered summary.')
        }
        const last = options.messages.at(-1)
        const lastText = last
          ? last.content
              .filter(b => b.type === 'text')
              .map(b => b.text)
              .join('\n')
          : ''
        if (callIndex === 0) {
          return stopChunks('Heavy initial output: ' + 'token-pad '.repeat(3200))
        }
        if (turnNum === 2) {
          noticesSeen.push(lastText.includes('<penro_notice>'))
          attemptsOnStep += 1
          if (attemptsOnStep === 1) {
            throw new LlmError('transient empty completion', 'EMPTY_RESPONSE')
          }
          return stopChunks('Recovered after retry.')
        }
        return stopChunks('Done.')
      },
    })
    cleanups.push(() => env.cleanup())

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('p1-05-retry'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })

    // Trigger real DSH same-step retry on the injected transient EMPTY_RESPONSE error
    env.ctx.on('agent/request-error', async ({ failure }, next) => {
      if (failure.code === 'EMPTY_RESPONSE') return { kind: 'retry' }
      return next()
    })

    turnNum = 1
    await waitTurn(env.ctx, agent, 'Turn 1 heavy work.')
    turnNum = 2
    await waitTurn(env.ctx, agent, 'Turn 2 triggers notice + retry.')

    assert.equal(noticesSeen.length, 2, `Expected 2 attempts (initial + retry), got ${noticesSeen.length}`)
    assert.equal(noticesSeen[0], true, 'First attempt must carry transient <penro_notice>')
    assert.equal(noticesSeen[1], true, 'Same-step retry MUST preserve transient <penro_notice>')
  })

  // ── P1-21: Optional peer runtime & declaration independence ──────────────

  it('P1-21: emitted lib/index.js, lib/engine.d.ts, and lib/ingress.d.ts have zero imports of optional peerDependencies', async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8')) as {
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    const optionalPeers = Object.entries(pkg.peerDependenciesMeta ?? {})
      .filter(([, m]) => m?.optional === true)
      .map(([k]) => k)
    assert.ok(optionalPeers.length >= 3)

    const emittedFiles = [
      await fs.readFile(path.resolve('lib/index.js'), 'utf8'),
      await fs.readFile(path.resolve('lib/engine.d.ts'), 'utf8'),
      await fs.readFile(path.resolve('lib/ingress.d.ts'), 'utf8'),
    ]
    for (const content of emittedFiles) {
      for (const peer of optionalPeers) {
        assert.ok(
          !content.includes(peer),
          `Emitted artifact must not import optional peer "${peer}"`,
        )
      }
    }
  })

  // ── Round 2 Release-Gate Regressions (P0-A, P0-B, P0-C, P1-A..I) ────────

  it('Round 2/3 P0-A: rejects compactRegion cleanly when turn/end races at 0, 8, 10, or 20 microtasks, keeping V4 JSONL 100% valid', async () => {
    for (const delay of [0, 8, 10, 20]) {
      const env = await bootTestEnv({ responder: () => stopChunks('Short summary.') })
      cleanups.push(() => env.cleanup())
      const { agent } = await env.ctx.agents.create({
        sessionId: SessionId(`r3-p0-a-race-${delay}`),
        agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
      })
      const s = agent.session
      s.append('turn/start', { turn: 1 })
      s.append('step/start', { turn: 1, step: 1 })
      const u1 = s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Work '.repeat(400) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const a1 = s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Ans '.repeat(400) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
      s.append('step/end', { turn: 1, step: 1 })
      s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Tail' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

      const pending = env.ctx.compaction.compactRegion(u1.seq, a1.seq, agent)
      for (let i = 0; i < delay; i += 1) await Promise.resolve()
      s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      await assert.rejects(pending, (err: unknown) => err instanceof ManualCompactionError)

      await env.ctx.sessions.flush(s)
      const env2 = await bootTestEnv({ tempDir: env.tempDir, cleanupTempDir: false })
      cleanups.push(() => env2.cleanup())
      await env2.ctx.sessionData.open(s.id, { mode: 'read' })
    }
  })

  it('Round 2 P0-B: restart skew (metadata ahead of rolled-back JSONL) never aliases obsolete archived evidence', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()
    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('r2-p0-b-skew'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Turn 1' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'NEW_VERSION_EVIDENCE_2026' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Current ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Simulate metadata containing a stale archived node `r000002` with OLD content at seq 3
    // PLUS out-of-bounds seq/checkpoint entries ahead of the rolled-back JSONL!
    const staleNode: PolicyNode = {
      id: 'r000002',
      kind: 'work',
      tokens: 20,
      complete: true,
      cue: 'OLD_VERSION',
      startSeq: 3,
      endSeq: 3,
      surfaceSeqs: [3],
      visibleText: 'STALE_OBSOLETE_ORIGINAL_VERSION',
      isUserRequest: false,
    }
    let meta = store.getOrCreateMeta(s.id)
    const arch = await store.archiveNode(meta, staleNode)
    await store.saveMeta({
      ...arch.meta,
      seqToNodeId: { ...arch.meta.seqToNodeId, '3': 'r000002', '99': 'r000099' },
      checkpoints: [
        {
          checkpointId: 'v000001',
          cursorSeq: 99,
          kind: 'edit',
          label: 'stale future checkpoint',
          activeTokensBefore: 100,
          activeTokensAfter: 50,
          createdAt: new Date().toISOString(),
        },
      ],
    })

    // Re-project: stale seq 99 & checkpoint 99 must be pruned, and replacing seq 3 must archive NEW_VERSION!
    const proj = await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const afterProjMeta = store.getOrCreateMeta(s.id)
    assert.equal(afterProjMeta.checkpoints.length, 0, 'Out-of-bounds checkpoint ahead of JSONL must be pruned')
    assert.equal(afterProjMeta.seqToNodeId['99'], undefined, 'Out-of-bounds seq mapping must be pruned')

    // Simulate rollback pruning of an archived future node `r000099`: direct node lookup MUST NOT read discarded chunk!
    const futureNode: PolicyNode = {
      id: 'r000099',
      kind: 'work',
      tokens: 10,
      complete: true,
      cue: 'future',
      startSeq: 99,
      endSeq: 99,
      surfaceSeqs: [99],
      visibleText: 'DISCARDED_ROLLBACK_CONTENT',
      isUserRequest: false,
    }
    const archFuture = await store.archiveNode(afterProjMeta, futureNode)
    await store.saveMeta(archFuture.meta)
    await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    assert.throws(
      () => store.readArchive({ sessionId: s.id, target: 'r000099' }),
      /archived node not found/,
      'Discarded rollback node must not remain readable via direct node ID lookup',
    )

    const newWork = proj.nodes.find(n => n.visibleText.includes('NEW_VERSION_EVIDENCE_2026'))!
    const out = await commitPenroReplace({
      session: s,
      projection: proj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: newWork.id, text: 'Summary of new version.' }],
    })
    const prov = store.getOrCreateMeta(s.id).provenance[out.createdNodeIds[0]!]!
    const recalled = store.readArchive({ sessionId: s.id, target: prov.directoryEntries[0]!.ref })
    assert.ok(recalled.content.includes('NEW_VERSION_EVIDENCE_2026'), 'Archive must contain NEW_VERSION, not stale OLD_VERSION')
    assert.ok(!recalled.content.includes('STALE_OBSOLETE_ORIGINAL_VERSION'))
  })

  it('Round 2 P0-C: ordinary rc.4 fork without meta.parentSession never aliases child lines into parent history.txt references, and linked fork enforces cut on offloads', async () => {
    const env = await bootTestEnv()
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    const parentId = SessionId('r2-p0-c-parent')
    const { agent: parentAgent } = await env.ctx.agents.create({
      sessionId: parentId,
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const ps = parentAgent.session
    ps.append('turn/start', { turn: 1 })
    ps.append('step/start', { turn: 1, step: 1 })
    ps.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Parent turn 1' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    ps.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'PARENT_ARCHIVE_DATA' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    ps.append('step/end', { turn: 1, step: 1 })
    ps.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Parent turn 2' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    ps.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const pProj = await projectSessionSurface({ session: ps, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const pWork = pProj.nodes.find(n => n.visibleText.includes('PARENT_ARCHIVE_DATA'))!
    await commitPenroReplace({
      session: ps,
      projection: pProj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: pWork.id, text: 'Parent summary.' }],
    })
    // Also put an inherited tool-out/t01.txt reference in parent log so unlinked child MUST NOT alias t01.txt!
    ps.append('turn/start', { turn: 2 })
    ps.append('step/start', { turn: 2, step: 1 })
    ps.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Parent referenced tool-out/t01.txt earlier.' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    ps.append('step/end', { turn: 2, step: 1 })
    ps.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const cutSeq = Number(ps.seq) - 1
    // Create a parent offload AFTER the fork cut!
    await store.commitOffload({
      sessionId: parentId,
      toolName: 'bash',
      callId: 'post_cut_call',
      format: 'text',
      fullText: 'POST_CUT_SECRET_OFFLOAD',
      fullTokens: 1000,
      previewTokens: 100,
      createdAtLogSeq: cutSeq + 5,
    })
    await env.ctx.sessions.flush(ps)

    // 1. Ordinary fork WITHOUT `meta.parentSession`
    const parentData = await env.ctx.sessionData.open(parentId, { mode: 'read' })
    const unlinkedChildId = SessionId('r2-p0-c-unlinked-child')
    const unlinkedData = await parentData.fork(unlinkedChildId, { at: SessionSeq(cutSeq) })
    const unlinkedSession = env.ctx.sessions.prepare(unlinkedData, { mode: 'create' })
    env.ctx.sessions.enter(unlinkedSession)
    env.ctx.sessions.announce(unlinkedSession)

    unlinkedSession.append('turn/start', { turn: 2 })
    unlinkedSession.append('step/start', { turn: 2, step: 1 })
    unlinkedSession.append('assistant/message', { turn: 2, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'UNRELATED_CHILD_WORK' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    unlinkedSession.append('step/end', { turn: 2, step: 1 })
    unlinkedSession.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Child ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    unlinkedSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const uProj = await projectSessionSurface({ session: unlinkedSession, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const uWork = uProj.nodes.find(n => n.visibleText.includes('UNRELATED_CHILD_WORK'))!
    await commitPenroReplace({
      session: unlinkedSession,
      projection: uProj,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: uWork.id, text: 'Child summary.' }],
    })
    // Reading parent's inherited `history.txt:1-3` MUST throw lineage error instead of returning UNRELATED_CHILD_WORK!
    assert.throws(
      () => store.readArchive({ sessionId: unlinkedChildId, target: 'history.txt:1-3' }),
      /archive lineage unavailable/,
    )
    // Unlinked child offload allocation MUST advance past inherited `tool-out/t01.txt` -> `t02.txt`!
    const childOffload = await store.commitOffload({
      sessionId: unlinkedChildId,
      toolName: 'bash',
      callId: 'c_child_offload',
      format: 'text',
      fullText: 'CHILD_OWN_OFFLOAD_DATA',
      fullTokens: 500,
      previewTokens: 50,
    })
    assert.equal(childOffload.offloadId, 't02.txt', 'Unlinked child must NOT alias inherited parent tool-out/t01.txt')
    assert.throws(
      () => store.readArchive({ sessionId: unlinkedChildId, target: 'tool-out/t01.txt' }),
      /offload lineage unavailable/,
    )

    // 2. Linked fork WITH `meta.parentSession` MUST NOT inherit parent offload created AFTER cutSeq!
    const linkedChildId = SessionId('r2-p0-c-linked-child')
    const linkedData = await parentData.fork(linkedChildId, {
      at: SessionSeq(cutSeq),
      meta: { parentSession: parentId },
    })
    const linkedSession = env.ctx.sessions.prepare(linkedData, { mode: 'create' })
    env.ctx.sessions.enter(linkedSession)
    env.ctx.sessions.announce(linkedSession)
    await projectSessionSurface({ session: linkedSession, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const linkedMeta = store.getOrCreateMeta(linkedChildId)
    assert.equal(Object.keys(linkedMeta.offloads).length, 0, 'Post-cut parent offload must NOT leak into forked child')
  })

  it('Round 2 P1-H & P1-I: enforces strict CJK single-line token budget with charOffset continuation, bills rejected summaries, and writes zero orphan chunks', async () => {
    const env = await bootTestEnv({
      responder: () => stopChunks('bloated '.repeat(9000)),
    })
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    // P1-H: CJK 950 chars under maxTokens=512 must stay <= 512 tokens; 1-line 2890 ASCII must return nextCharOffset (NOT nextStartLine=2)
    await store.commitOffload({
      sessionId: 'r2-p1-h',
      toolName: 'bash',
      callId: 'c_cjk',
      format: 'text',
      fullText: '界'.repeat(950),
      fullTokens: 1000,
      previewTokens: 100,
    })
    const cjkRead = store.readArchive({
      sessionId: 'r2-p1-h',
      target: 'tool-out/t01.txt',
      startLine: 1,
      maxTokens: 512,
    })
    assert.ok(cjkRead.tokenCount <= 512, `CJK clipped line exceeded budget: ${cjkRead.tokenCount} > 512`)
    assert.ok(cjkRead.nextCharOffset !== undefined && cjkRead.nextCharOffset > 0)
    assert.equal(cjkRead.nextStartLine, undefined, '1-line archive must NOT advertise nextStartLine=2')

    const cjkTail = store.readArchive({
      sessionId: 'r2-p1-h',
      target: 'tool-out/t01.txt',
      startLine: 1,
      charOffset: cjkRead.nextCharOffset,
      maxTokens: 512,
    })
    assert.ok(cjkTail.content.includes('界'), 'charOffset continuation must recover remaining line suffix')

    // P1-I: Rejected non-shrinking compaction bills usage AND publishes ZERO archive chunks!
    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('r2-p1-i'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Turn 1 '.repeat(300) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Ans 1 '.repeat(300) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.append('turn/start', { turn: 2 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Latest ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const ac = new AbortController()
    await assert.rejects(
      () => env.ctx.compaction.compactNow(agent, ac.signal),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'summary',
    )
    const rejectedMeta = store.getOrCreateMeta(s.id)
    assert.equal(rejectedMeta.ledger.calls, 1, 'Rejected summarizer call MUST still be billed in ledger')
    assert.equal(
      Object.keys(rejectedMeta.archiveRecords).length,
      0,
      'Rejected compaction must publish ZERO archive records',
    )
  })

  it('Round 2 P1-B, P1-G & P1-F: manual /compact preserves latest genuine user request, invokes pruneSession(), and pre-step prices newly registered tool schemas', async () => {
    let pruneSessionCalls = 0
    const env = await bootTestEnv({
      contextWindow: 12_000,
      penroConfig: {
        preset: 'latest',
        windowReserveTokens: 2_000,
        enableIngressOffload: false,
        autoCompactionFallback: true,
      },
      responder: () => stopChunks('Compact summary.'),
    })
    cleanups.push(() => env.cleanup())

    // Register compatible rc.4 toolResultPruner via Cordis service registry exposing `pruneSession(session)`
    env.ctx.provide('toolResultPruner' as never)
    env.ctx.set('toolResultPruner' as never, {
      pruneSession() {
        pruneSessionCalls += 1
        return 0
      },
    } as never)

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('r2-p1-bfg'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    await waitTurn(env.ctx, agent, 'Initial short user prompt.')

    // P1-B: Single turn with genuine user + assistant -> manual /compact must NOT remove the genuine user request!
    const ac = new AbortController()
    await env.ctx.compaction.compactNow(agent, ac.signal)
    const projAfterCompact = await projectSessionSurface({
      session: agent.session,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: env.engine.getArchiveStore(),
    })
    assert.ok(
      projAfterCompact.nodes.some(n => n.isUserRequest && n.visibleText.includes('Initial short user prompt.')),
      'Manual /compact must preserve the latest genuine user request',
    )

    // P1-F & P1-G: Register a giant 50K-char tool between turns -> next turn triggers pressure compaction & pruneSession!
    env.ctx.tools.register({
      name: 'giant_tool',
      host: 'independent',
      description: 'Huge schema description '.repeat(2200),
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      async execute() {
        return {}
      },
    })
    await waitTurn(env.ctx, agent, 'Second turn with giant tool schema.')
    assert.ok(pruneSessionCalls >= 1, 'Pressure recovery must invoke rc.4 toolResultPruner.pruneSession()')
  })

  it('Round 2 P1-A, P1-C & P1-E: aborts replace if active tool call already settled, drains slow usage resolution, and rejects expanding 0-token tombstones', async () => {
    const env = await bootTestEnv({ responder: () => stopChunks('Compact text.') })
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()

    // P1-C: Delayed resolveModel during usage accounting MUST be waited on by drainAll()!
    const origResolve = env.adapter.resolveModel.bind(env.adapter)
    env.adapter.resolveModel = async (provider, model) => {
      await new Promise(r => setTimeout(r, 30))
      return origResolve(provider, model)
    }

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('r2-p1-ace'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Work' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Answer with usage' }],
          source: { provider: 'mock-provider', model: 'gpt-6-astra' },
        }),
        stream: [],
        usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20 },
      },
      { surfaceOp: 'append' },
    )
    await store.drainAll()
    assert.equal(store.getOrCreateMeta(s.id).ledger.calls, 1, 'drainAll() must wait for slow route resolution in _recordUsage')

    // P1-A: Active penro_context call that already received an error tool/result during archiveNode MUST abort!
    s.append('step/end', { turn: 1, step: 1 })
    s.append('step/start', { turn: 1, step: 2 })
    const lateCallId = brandString<ToolCallId>('call_late_fail')
    s.append(
      'assistant/message',
      {
        turn: 1,
        step: 2,
        message: createAssistantMessage({
          content: [{ type: 'tool-call', id: lateCallId, name: 'penro_context', arguments: '{}' }],
          source: { provider: 'mock-provider', model: 'gpt-6-astra' },
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    )
    const proj = await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const workNode = proj.nodes.find(n => n.visibleText.includes('Answer with usage'))!
    const origArchive = store.archiveNode.bind(store)
    let injectedFailResult = false
    store.archiveNode = async (...args) => {
      // Simulate error result landing ONCE while archival is running
      if (!injectedFailResult) {
        injectedFailResult = true
        s.append(
          'tool/result',
          {
            turn: 1,
            step: 2,
            message: createToolResultMessage({
              callId: lateCallId,
              content: [{ type: 'text', text: 'aborted' }],
              isError: true,
            }),
          },
          { surfaceOp: 'append' },
        )
      }
      return origArchive(...args)
    }
    await assert.rejects(
      () =>
        commitPenroReplace({
          session: s,
          projection: proj,
          tokenMeter: env.ctx.tokenMeter,
          archiveStore: store,
          preset: 'latest',
          activeCallId: String(lateCallId),
          changes: [{ start_id: workNode.id, text: 'Late summary' }],
        }),
      /already settled/,
    )
    store.archiveNode = origArchive

    // P1-E: Pure-delete creates a 0-token tombstone -> compacting that 0-token tombstone MUST reject expansion!
    const projDel = await projectSessionSurface({ session: s, tokenMeter: env.ctx.tokenMeter, archiveStore: store })
    const delTarget = projDel.nodes.find(n => n.visibleText.includes('Answer with usage'))!
    await commitPenroReplace({
      session: s,
      projection: projDel,
      tokenMeter: env.ctx.tokenMeter,
      archiveStore: store,
      preset: 'latest',
      changes: [{ start_id: delTarget.id, text: null }],
    })
    const tombstoneSeq = s.surface.nodes.find(seq => {
      const m = env.ctx.tokenMeter.measure(s).nodes.find(n => n.seq === seq)
      return m && m.tokens === 0
    })
    assert.ok(tombstoneSeq !== undefined, 'Expected 0-token deletion tombstone on surface')
    await assert.rejects(
      () => env.ctx.compaction.compactRegion(tombstoneSeq, tombstoneSeq, agent),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'summary',
    )

    // Round 3 P1-B: explicit compactRegion() MUST reject compacting the sole genuine user request!
    const soleUserSeq = s.surface.nodes[0]!
    await assert.rejects(
      () => env.ctx.compaction.compactRegion(soleUserSeq, soleUserSeq, agent),
      /latest genuine user request/,
    )
  })

  it('Round 3 P1-H, P1-I & math: rendered penro_context read stays <= 512 tokens with header, truncated summaries with usage get billed, and step growth updates inside decide()', async () => {
    const env = await bootTestEnv({
      penroConfig: { preset: 'latest', maxRecallTokens: 512 },
      responder: () => [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: 'partial truncated...' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'partial truncated...' } },
        { type: 'usage', usage: { inputTokens: 800, cacheReadTokens: 400, outputTokens: 80 } },
        { type: 'finish', reason: { kind: 'max-tokens' } },
      ],
    })
    cleanups.push(() => env.cleanup())
    const store = env.engine.getArchiveStore()
    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('r3-p1-hi-math'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })

    // P1-H: Full rendered tool output (header + content) for CJK & ASCII must stay <= 512 tokens!
    await store.commitOffload({
      sessionId: agent.session.id,
      toolName: 'bash',
      callId: 'c_cjk',
      format: 'text',
      fullText: '界'.repeat(950),
      fullTokens: 1000,
      previewTokens: 100,
    })
    const readTool = env.ctx.tools.get('penro_context', agent)!
    const toolVal = await readTool.execute(
      { action: 'read', target: 'tool-out/t01.txt', start_line: 1 },
      { agent, callId: brandString<ToolCallId>('c_test_read'), name: 'penro_context', arguments: {}, signal: new AbortController().signal } as never,
    )
    const rendered = String((toolVal as { rendered: string }).rendered)
    const renderedTokens = env.ctx.tokenMeter.estimateMessage(
      createUserMessage({ content: [{ type: 'text', text: rendered }], source: { kind: 'user' } }),
    )
    assert.ok(renderedTokens <= 512, `Rendered penro_context read exceeded 512 budget (got ${renderedTokens} tokens)`)

    // P1-I: Truncated summary carrying usage MUST still be billed into ledger!
    const s = agent.session
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Old '.repeat(400) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'Details '.repeat(400) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s.append('step/end', { turn: 1, step: 1 })
    s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    s.append('turn/start', { turn: 2 })
    s.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Latest ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    await assert.rejects(
      () => env.ctx.compaction.compactNow(agent, new AbortController().signal),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'summary',
    )
    assert.equal(
      store.getOrCreateMeta(s.id).ledger.calls,
      1,
      'Truncated summary carrying provider usage MUST be billed in ledger',
    )

    // P1 math: 89k -> 101k growth updates brakingMargin IMMEDIATELY inside the 101k decide() call!
    const ctrl = new PolicyController(new SessionEstimators('paper-v1'), 1, 2.0)
    const rates = resolvePricingRatios(undefined, 'unknown-default-10-1-50')
    const nodes89k: PolicyNode[] = [
      { id: 'r000001', kind: 'user', tokens: 100, complete: true, cue: 'u1', startSeq: 1, endSeq: 1, surfaceSeqs: [1], visibleText: 'u1', isUserRequest: true },
      { id: 'r000002', kind: 'work', tokens: 88_000, complete: true, cue: 'w1', startSeq: 2, endSeq: 2, surfaceSeqs: [2], visibleText: 'w1', isUserRequest: false },
      { id: 'r000003', kind: 'work', tokens: 900, complete: true, cue: 'w2', startSeq: 3, endSeq: 3, surfaceSeqs: [3], visibleText: 'w2', isUserRequest: false },
    ]
    ctrl.decide({ nodes: nodes89k, latestTokens: 89_000, usableWindow: 112_000, pricing: rates, advanceStep: true })
    const dec101k = ctrl.decide({ nodes: nodes89k, latestTokens: 101_000, usableWindow: 112_000, pricing: rates, advanceStep: true })
    assert.equal(ctrl.estimators.getBrakingMargin(112_000), 24_000, '12K jump 89k->101k must update brakingMargin immediately inside decide()')
    assert.equal(dec101k.reason, 'hard-urgent')
  })

  it('Round 4 WAL staging: late pre-append aborts expose zero readable archive chunks (live & cold reopen), while post-commit save failures promote staged archives on cold reopen', async () => {
    // 1. Late-aborted commitPenroReplace (concurrent tool/result lands DURING pre-commit saveMeta,
    //    AND cleanup saveMeta fails to simulate crash before cleanup!)
    const env1 = await bootTestEnv({ cleanupTempDir: false })
    const store1 = env1.engine.getArchiveStore()
    const { agent: a1 } = await env1.ctx.agents.create({
      sessionId: SessionId('r4-wal-replace-abort'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s1 = a1.session
    const callId1 = brandString<ToolCallId>('call_r4_late_abort')
    s1.append('turn/start', { turn: 1 })
    s1.append('step/start', { turn: 1, step: 1 })
    s1.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Task 1' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    s1.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'ABORTED_REPLACE_SECRET_DATA' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s1.append('step/end', { turn: 1, step: 1 })
    s1.append('step/start', { turn: 1, step: 2 })
    s1.append('assistant/message', {
      turn: 1,
      step: 2,
      message: createAssistantMessage({
        content: [{ type: 'tool-call', id: callId1, name: 'penro_context', arguments: '{}' }],
        source: { provider: 'mock-provider', model: 'gpt-6-astra' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    s1.append('tool/call', { turn: 1, step: 2, callId: callId1, name: 'penro_context', arguments: '{}' })

    const proj1 = await projectSessionSurface({ session: s1, tokenMeter: env1.ctx.tokenMeter, archiveStore: store1 })
    const target1 = proj1.nodes.find(n => n.visibleText.includes('ABORTED_REPLACE_SECRET_DATA'))!
    const origSave1 = store1.saveMeta.bind(store1)
    let preCommitHooked1 = false
    store1.saveMeta = async meta => {
      if (meta.pendingCommitIntent && !preCommitHooked1) {
        preCommitHooked1 = true
        await origSave1(meta)
        // Race: concurrent error tool/result lands right after pre-commit WAL save!
        s1.append('tool/result', {
          turn: 1,
          step: 2,
          message: createToolResultMessage({ callId: callId1, content: [{ type: 'text', text: 'err' }], isError: true }),
          error: { name: 'AbortError', code: 'ABORTED', reason: 'aborted' },
        }, { surfaceOp: 'append' })
        return
      }
      // Also simulate cleanup write failure so uncommitted pendingCommitIntent remains on disk for cold reopen!
      if (preCommitHooked1 && meta.pendingCommitIntent === undefined) {
        throw new Error('simulated crash before intent cleanup')
      }
      return origSave1(meta)
    }

    await assert.rejects(
      () =>
        commitPenroReplace({
          session: s1,
          projection: proj1,
          tokenMeter: env1.ctx.tokenMeter,
          archiveStore: store1,
          preset: 'latest',
          activeCallId: String(callId1),
          changes: [{ start_id: target1.id, text: 'Aborted summary' }],
        }),
      /session log advanced/,
    )
    store1.saveMeta = origSave1
    s1.append('step/end', { turn: 1, step: 2 })
    s1.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // Immediately after abort: ZERO readable archive records!
    assert.equal(Object.keys(store1.getOrCreateMeta(s1.id).archiveRecords).length, 0)
    assert.throws(() => store1.readArchive({ sessionId: s1.id, target: target1.id }), /archived node not found/)
    const emptyHist1 = store1.readArchive({ sessionId: s1.id, target: 'history.txt:1-4' })
    assert.equal(emptyHist1.totalLines, 0)
    assert.equal(emptyHist1.outOfRange, true)
    assert.equal(emptyHist1.content, '(archive is empty)')

    // Cold reopen + reconciliation: shut down live process first, then boot fresh process on same disk!
    await env1.ctx.sessions.flush(s1)
    await env1.cleanup()
    const env1Cold = await bootTestEnv({ tempDir: env1.tempDir, cleanupTempDir: true })
    cleanups.push(() => env1Cold.cleanup())
    const s1ColdData = await env1Cold.ctx.sessionData.open(s1.id, { mode: 'write' })
    const s1Cold = env1Cold.ctx.sessions.prepare(s1ColdData, { mode: 'restore' })
    const store1Cold = env1Cold.engine.getArchiveStore()
    await projectSessionSurface({ session: s1Cold, tokenMeter: env1Cold.ctx.tokenMeter, archiveStore: store1Cold })
    assert.equal(store1Cold.getOrCreateMeta(s1.id).pendingCommitIntent, undefined)
    assert.equal(Object.keys(store1Cold.getOrCreateMeta(s1.id).archiveRecords).length, 0)
    assert.throws(() => store1Cold.readArchive({ sessionId: s1.id, target: target1.id }), /archived node not found/)
    const emptyHist1Cold = store1Cold.readArchive({ sessionId: s1.id, target: 'history.txt:1-4' })
    assert.equal(emptyHist1Cold.totalLines, 0)
    assert.equal(emptyHist1Cold.outOfRange, true)
    assert.equal(emptyHist1Cold.content, '(archive is empty)')

    // 2. Late-aborted compaction (concurrent turn/end lands DURING pre-commit WAL save!)
    const env2 = await bootTestEnv({ responder: () => stopChunks('Short summary.'), cleanupTempDir: false })
    const store2 = env2.engine.getArchiveStore()
    const { agent: a2 } = await env2.ctx.agents.create({
      sessionId: SessionId('r4-wal-compact-abort'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s2 = a2.session
    s2.append('turn/start', { turn: 1 })
    s2.append('step/start', { turn: 1, step: 1 })
    const u2 = s2.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Old '.repeat(350) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const m2 = s2.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'ABORTED_COMPACT_SECRET '.repeat(300) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s2.append('step/end', { turn: 1, step: 1 })
    s2.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Current ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    const origSave2 = store2.saveMeta.bind(store2)
    let preCommitHooked2 = false
    store2.saveMeta = async meta => {
      if (meta.pendingCommitIntent && !preCommitHooked2) {
        preCommitHooked2 = true
        await origSave2(meta)
        s2.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        return
      }
      return origSave2(meta)
    }

    await assert.rejects(
      () => env2.ctx.compaction.compactRegion(u2.seq, m2.seq, a2),
      (err: unknown) => err instanceof ManualCompactionError && err.code === 'changed',
    )
    store2.saveMeta = origSave2
    assert.equal(Object.keys(store2.getOrCreateMeta(s2.id).archiveRecords).length, 0)
    const emptyHist2 = store2.readArchive({ sessionId: s2.id, target: 'history.txt:1-4' })
    assert.equal(emptyHist2.totalLines, 0)
    assert.equal(emptyHist2.outOfRange, true)
    assert.equal(emptyHist2.content, '(archive is empty)')

    await env2.ctx.sessions.flush(s2)
    await env2.cleanup()
    const env2Cold = await bootTestEnv({ tempDir: env2.tempDir, cleanupTempDir: true })
    cleanups.push(() => env2Cold.cleanup())
    const s2ColdData = await env2Cold.ctx.sessionData.open(s2.id, { mode: 'write' })
    const s2Cold = env2Cold.ctx.sessions.prepare(s2ColdData, { mode: 'restore' })
    const store2Cold = env2Cold.engine.getArchiveStore()
    await projectSessionSurface({ session: s2Cold, tokenMeter: env2Cold.ctx.tokenMeter, archiveStore: store2Cold })
    assert.equal(Object.keys(store2Cold.getOrCreateMeta(s2.id).archiveRecords).length, 0)
    const emptyHist2Cold = store2Cold.readArchive({ sessionId: s2.id, target: 'history.txt:1-4' })
    assert.equal(emptyHist2Cold.totalLines, 0)
    assert.equal(emptyHist2Cold.outOfRange, true)
    assert.equal(emptyHist2Cold.content, '(archive is empty)')

    // 3. Post-commit saveMeta failure AFTER session.append succeeds -> cold reopen MUST promote staged archives!
    const env3 = await bootTestEnv({ responder: () => stopChunks('Compact WAL summary.'), cleanupTempDir: false })
    const store3 = env3.engine.getArchiveStore()
    const { agent: a3 } = await env3.ctx.agents.create({
      sessionId: SessionId('r4-wal-post-commit-promote'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const s3 = a3.session
    s3.append('turn/start', { turn: 1 })
    s3.append('step/start', { turn: 1, step: 1 })
    const u3 = s3.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'PROMOTED_USER_EVIDENCE '.repeat(250) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const m3 = s3.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'PROMOTED_WORK_EVIDENCE '.repeat(250) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    s3.append('step/end', { turn: 1, step: 1 })
    s3.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Tail ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    const origSave3 = store3.saveMeta.bind(store3)
    let sawIntent3 = false
    store3.saveMeta = async meta => {
      if (meta.pendingCommitIntent) {
        sawIntent3 = true
        return origSave3(meta)
      }
      if (sawIntent3 && meta.pendingCommitIntent === undefined) {
        throw new Error('simulated post-commit metadata failure')
      }
      return origSave3(meta)
    }

    await env3.ctx.compaction.compactRegion(u3.seq, m3.seq, a3)
    store3.saveMeta = origSave3
    s3.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await env3.ctx.sessions.flush(s3)
    await env3.cleanup()

    const env3Cold = await bootTestEnv({ tempDir: env3.tempDir, cleanupTempDir: true })
    cleanups.push(() => env3Cold.cleanup())
    const s3ColdData = await env3Cold.ctx.sessionData.open(s3.id, { mode: 'write' })
    const s3Cold = env3Cold.ctx.sessions.prepare(s3ColdData, { mode: 'restore' })
    const store3Cold = env3Cold.engine.getArchiveStore()
    await projectSessionSurface({ session: s3Cold, tokenMeter: env3Cold.ctx.tokenMeter, archiveStore: store3Cold })

    const promotedMeta = store3Cold.getOrCreateMeta(s3.id)
    assert.equal(promotedMeta.pendingCommitIntent, undefined, 'Committed WAL intent must reconcile cleanly on cold reopen')
    assert.ok(Object.keys(promotedMeta.archiveRecords).length >= 2, 'Staged archive records must promote on cold reopen')
    assert.ok(Object.keys(promotedMeta.provenance).length >= 1, 'Provenance must promote on cold reopen')
    assert.ok(promotedMeta.checkpoints.length >= 1, 'Checkpoint must promote on cold reopen')
    const recalled = store3Cold.readArchive({ sessionId: s3.id, target: 'history.txt:1-8' })
    assert.ok(recalled.content.includes('PROMOTED_USER_EVIDENCE'), 'Promoted staged archive chunk must be verbatim readable after cold reopen')
  })

  it('Round 5 reconciliation lock: concurrent projectSessionSurface during WAL staging never discards committed intent or prunes committed provenance/catalogs', async () => {
    // A. Concurrent projection during compactRegion WITH failed post-commit promotion save
    const envA = await bootTestEnv({ responder: () => stopChunks('Compact R5 summary.'), cleanupTempDir: false })
    const storeA = envA.engine.getArchiveStore()
    const { agent: aA } = await envA.ctx.agents.create({
      sessionId: SessionId('r5-conc-postfail'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const sA = aA.session
    sA.append('turn/start', { turn: 1 })
    sA.append('step/start', { turn: 1, step: 1 })
    const uA = sA.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'R5_POSTFAIL_USER '.repeat(200) }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    const mA = sA.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'R5_POSTFAIL_WORK '.repeat(200) }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    sA.append('step/end', { turn: 1, step: 1 })
    sA.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Tail ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    let queuedA: Promise<unknown> | undefined
    const origSaveA = storeA.saveMeta.bind(storeA)
    let sawIntentA = false
    let failedOnceA = false
    storeA.saveMeta = async meta => {
      if (meta.pendingCommitIntent && !sawIntentA) {
        sawIntentA = true
        queuedA = projectSessionSurface({ session: sA, tokenMeter: envA.ctx.tokenMeter, archiveStore: storeA })
        return origSaveA(meta)
      }
      if (sawIntentA && !failedOnceA && meta.pendingCommitIntent === undefined) {
        failedOnceA = true
        throw new Error('simulated first promotion failure')
      }
      return origSaveA(meta)
    }

    await envA.ctx.compaction.compactRegion(uA.seq, mA.seq, aA)
    await queuedA
    storeA.saveMeta = origSaveA
    sA.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await envA.ctx.sessions.flush(sA)
    await envA.cleanup()

    const envACold = await bootTestEnv({ tempDir: envA.tempDir, cleanupTempDir: true })
    cleanups.push(() => envACold.cleanup())
    const sACold = envACold.ctx.sessions.prepare(await envACold.ctx.sessionData.open(sA.id, { mode: 'write' }), { mode: 'restore' })
    const storeACold = envACold.engine.getArchiveStore()
    await projectSessionSurface({ session: sACold, tokenMeter: envACold.ctx.tokenMeter, archiveStore: storeACold })
    const metaA = storeACold.getOrCreateMeta(sA.id)
    assert.equal(metaA.pendingCommitIntent, undefined)
    assert.ok(Object.keys(metaA.archiveRecords).length >= 2, 'Concurrent projection must promote staged archives instead of discarding them')
    assert.ok(Object.keys(metaA.provenance).length >= 1, 'Concurrent projection must promote provenance')
    assert.ok(metaA.checkpoints.length >= 1, 'Concurrent projection must promote checkpoint')
    assert.ok(storeACold.readArchive({ sessionId: sA.id, target: 'history.txt:1-8' }).content.includes('R5_POSTFAIL_USER'))

    // B. Concurrent projection during compactRegion WITH successful promotion + populated catalog (>800 tok dir)
    const envB = await bootTestEnv({ responder: () => stopChunks('Compact catalog summary.'), cleanupTempDir: false })
    const storeB = envB.engine.getArchiveStore()
    const { agent: aB } = await envB.ctx.agents.create({
      sessionId: SessionId('r5-conc-catalog'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const sB = aB.session
    sB.append('turn/start', { turn: 1 })
    sB.append('step/start', { turn: 1, step: 1 })
    let firstSeqB: SessionSeq | undefined
    let lastSeqB: SessionSeq | undefined
    // 34 distinct work messages (~1.1K tokens each) so directory paginates into catalog/xNNNNNN.md
    for (let i = 0; i < 34; i += 1) {
      const ev = sB.append('assistant/message', {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: `R5_CAT_ITEM_${i} ` + 'detail-payload '.repeat(360) }],
          source: { provider: 'mock-provider', model: 'gpt-6-astra' },
        }),
        stream: [],
      }, { surfaceOp: 'append' })
      if (!firstSeqB) firstSeqB = ev.seq
      lastSeqB = ev.seq
    }
    sB.append('step/end', { turn: 1, step: 1 })
    sB.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Latest ask' }], source: { kind: 'user' } }), { surfaceOp: 'append' })

    let queuedB: Promise<unknown> | undefined
    const origSaveB = storeB.saveMeta.bind(storeB)
    let sawIntentB = false
    storeB.saveMeta = async meta => {
      if (meta.pendingCommitIntent && !sawIntentB) {
        sawIntentB = true
        queuedB = projectSessionSurface({ session: sB, tokenMeter: envB.ctx.tokenMeter, archiveStore: storeB })
      }
      return origSaveB(meta)
    }

    await envB.ctx.compaction.compactRegion(firstSeqB!, lastSeqB!, aB)
    await queuedB
    storeB.saveMeta = origSaveB
    sB.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const liveMetaB = storeB.getOrCreateMeta(sB.id)
    const provB = Object.values(liveMetaB.provenance)[0]
    assert.ok(provB, 'Concurrent projection must NOT prune newly committed provenance')
    assert.ok(provB.catalogId, 'Expected paginated catalog for 34-chunk compaction')
    const catReadLive = storeB.readArchive({ sessionId: sB.id, target: `catalog/${provB.catalogId}.md` })
    assert.ok(catReadLive.content.includes('Penro Archive Catalog'), 'Populated catalog must remain readable live')

    await envB.ctx.sessions.flush(sB)
    await envB.cleanup()
    const envBCold = await bootTestEnv({ tempDir: envB.tempDir, cleanupTempDir: true })
    cleanups.push(() => envBCold.cleanup())
    const sBCold = envBCold.ctx.sessions.prepare(await envBCold.ctx.sessionData.open(sB.id, { mode: 'write' }), { mode: 'restore' })
    const storeBCold = envBCold.engine.getArchiveStore()
    await projectSessionSurface({ session: sBCold, tokenMeter: envBCold.ctx.tokenMeter, archiveStore: storeBCold })
    const catReadCold = storeBCold.readArchive({ sessionId: sB.id, target: `catalog/${provB.catalogId}.md` })
    assert.ok(catReadCold.content.includes('Penro Archive Catalog'), 'Populated catalog must remain readable after cold reopen')

    // C. Concurrent projection during commitPenroReplace WITH failed post-commit promotion save
    const envC = await bootTestEnv({ cleanupTempDir: false })
    const storeC = envC.engine.getArchiveStore()
    const { agent: aC } = await envC.ctx.agents.create({
      sessionId: SessionId('r5-conc-replace'),
      agentOptions: { provider: 'mock-provider', model: 'gpt-6-astra' },
    })
    const sC = aC.session
    sC.append('turn/start', { turn: 1 })
    sC.append('step/start', { turn: 1, step: 1 })
    sC.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Task C' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    sC.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({ content: [{ type: 'text', text: 'R5_REPLACE_EVIDENCE_999' }], source: { provider: 'mock-provider', model: 'gpt-6-astra' } }), stream: [] }, { surfaceOp: 'append' })
    sC.append('step/end', { turn: 1, step: 1 })
    sC.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Current ask C' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    sC.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const projC = await projectSessionSurface({ session: sC, tokenMeter: envC.ctx.tokenMeter, archiveStore: storeC })
    const workC = projC.nodes.find(n => n.visibleText.includes('R5_REPLACE_EVIDENCE_999'))!
    let queuedC: Promise<unknown> | undefined
    const origSaveC = storeC.saveMeta.bind(storeC)
    let sawIntentC = false
    let failedOnceC = false
    storeC.saveMeta = async meta => {
      if (meta.pendingCommitIntent && !sawIntentC) {
        sawIntentC = true
        queuedC = projectSessionSurface({ session: sC, tokenMeter: envC.ctx.tokenMeter, archiveStore: storeC })
        return origSaveC(meta)
      }
      if (sawIntentC && !failedOnceC && meta.pendingCommitIntent === undefined) {
        failedOnceC = true
        throw new Error('simulated first replace promotion failure')
      }
      return origSaveC(meta)
    }

    await commitPenroReplace({
      session: sC,
      projection: projC,
      tokenMeter: envC.ctx.tokenMeter,
      archiveStore: storeC,
      preset: 'latest',
      changes: [{ start_id: workC.id, text: 'Summary C' }],
    })
    await queuedC
    storeC.saveMeta = origSaveC

    const metaCLive = storeC.getOrCreateMeta(sC.id)
    assert.equal(metaCLive.pendingCommitIntent, undefined)
    assert.ok(Object.keys(metaCLive.archiveRecords).length >= 1)
    assert.ok(Object.keys(metaCLive.provenance).length >= 1)
    assert.ok(storeC.readArchive({ sessionId: sC.id, target: workC.id }).content.includes('R5_REPLACE_EVIDENCE_999'))

    await envC.ctx.sessions.flush(sC)
    await envC.cleanup()
    const envCCold = await bootTestEnv({ tempDir: envC.tempDir, cleanupTempDir: true })
    cleanups.push(() => envCCold.cleanup())
    const sCCold = envCCold.ctx.sessions.prepare(await envCCold.ctx.sessionData.open(sC.id, { mode: 'write' }), { mode: 'restore' })
    const storeCCold = envCCold.engine.getArchiveStore()
    await projectSessionSurface({ session: sCCold, tokenMeter: envCCold.ctx.tokenMeter, archiveStore: storeCCold })
    assert.ok(storeCCold.readArchive({ sessionId: sC.id, target: workC.id }).content.includes('R5_REPLACE_EVIDENCE_999'))
  })
})
