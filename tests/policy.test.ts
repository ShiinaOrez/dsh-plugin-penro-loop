import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  PolicyController,
  SessionEstimators,
  computeFixedCompactionCost,
  computeReworkCost,
  evaluateIngressOffload,
  extractPathsFromShellCommand,
  extractReadObservation,
  inventoryContext,
  selectActivePrefix,
} from '../src/policy/index.js'
import { resolvePricingRatios, toPricingRatios } from '../src/config.js'
import type { PolicyNode } from '../src/types.js'

function makeNode(
  id: string,
  kind: PolicyNode['kind'],
  tokens: number,
  seq: number,
  overrides: Partial<PolicyNode> = {},
): PolicyNode {
  return {
    id,
    kind,
    tokens,
    complete: true,
    cue: `${kind}-${id}`,
    startSeq: seq,
    endSeq: seq,
    surfaceSeqs: [seq],
    visibleText: `text for ${id}`,
    isUserRequest: kind === 'user',
    ...overrides,
  }
}

describe('Context Economics & PolicyController', () => {
  const astraPricing = toPricingRatios({
    model: 'gpt-6-astra',
    inputPerMTok: 10,
    cacheReadPerMTok: 1,
    outputPerMTok: 50,
  })

  it('computes Eq. (5) fixed editing cost and Eq. (7) rework cost in cached-read equivalents', () => {
    // k_out = 50, k_in = 10, k_rewrite = 9
    assert.equal(astraPricing.kOut, 50)
    assert.equal(astraPricing.kIn, 10)
    assert.equal(astraPricing.kRewrite, 9)

    const cFix = computeFixedCompactionCost(50_000, 1_000, 2_000, astraPricing)
    // 50_000 + 50*1_000 + 9*2_000 = 118_000
    assert.equal(cFix, 118_000)

    const kRt = computeReworkCost(40_000, 3_000, astraPricing)
    // 40_000 + 350*50 + 400*9 + 10*3_000 = 91_100
    assert.equal(kRt, 91_100)
  })

  it('Eq. (6) selectActivePrefix always protects at least the newest active span', () => {
    const active: PolicyNode[] = [
      makeNode('r000001', 'work', 15_000, 1),
      makeNode('r000002', 'work', 15_000, 2),
      makeNode('r000003', 'work', 15_000, 3),
      makeNode('r000004', 'work', 15_000, 4),
      makeNode('r000005', 'work', 4_000, 5),
    ]
    const sel = selectActivePrefix(active, 64_000, 12, 0.08, astraPricing)
    assert.ok(sel.protectedNodes.length >= 1)
    assert.equal(sel.protectedNodes.at(-1)?.id, 'r000005')
    assert.equal(sel.olderNodes.length + sel.protectedNodes.length, active.length)
  })

  it('inventoryContext splits completed turns, active turns, and summaries cleanly', () => {
    const nodes: PolicyNode[] = [
      makeNode('x000001', 'summary', 800, 1),
      makeNode('r000002', 'user', 200, 2),
      makeNode('r000003', 'work', 5000, 3),
      makeNode('r000004', 'user', 250, 4),
      makeNode('r000005', 'work', 3000, 5),
      makeNode('r000006', 'receipt', 40, 6),
    ]
    const inv = inventoryContext(nodes)
    assert.equal(inv.summaryNodes.length, 1)
    assert.equal(inv.completedNodes.map(n => n.id).join(','), 'r000003')
    assert.equal(inv.activeWorkNodes.map(n => n.id).join(','), 'r000005')
  })

  it('fires routine done-economic advisory only after rent clears fixed cost, respects lambda & 1-step cooldown', () => {
    const est = new SessionEstimators('latest')
    const ctrl = new PolicyController(est, 1, 2.0)

    const nodes: PolicyNode[] = [
      makeNode('r000001', 'user', 300, 1),
      makeNode('r000002', 'work', 25_000, 2),
      makeNode('r000003', 'user', 300, 3),
      makeNode('r000004', 'work', 2_000, 4),
    ]

    // First step should not churn immediately
    const d1 = ctrl.decide({
      nodes,
      latestTokens: 27_600,
      usableWindow: 112_000,
      pricing: astraPricing,
    })
    assert.equal(d1.shouldNotify, false)

    // Accumulate carrying cost over multiple calls until rent-or-buy clears
    let triggeredAt = -1
    for (let step = 2; step <= 15; step += 1) {
      const d = ctrl.decide({
        nodes,
        latestTokens: 27_600,
        usableWindow: 112_000,
        pricing: astraPricing,
      })
      if (d.shouldNotify) {
        triggeredAt = step
        assert.equal(d.reason, 'done-economic')
        assert.deepEqual(d.candidateIds, ['r000002'])
        break
      }
    }
    assert.ok(triggeredAt > 1, 'Expected done-economic advisory to trigger after rent accumulation')

    // Doubling lambda should delay trigger proportionally
    const est2 = new SessionEstimators('latest')
    const ctrl2 = new PolicyController(est2, 2, 2.0)
    let triggeredAtLambda2 = -1
    for (let step = 1; step <= 30; step += 1) {
      const d = ctrl2.decide({
        nodes,
        latestTokens: 27_600,
        usableWindow: 112_000,
        pricing: astraPricing,
      })
      if (d.shouldNotify) {
        triggeredAtLambda2 = step
        break
      }
    }
    assert.ok(triggeredAtLambda2 > triggeredAt, 'lambda=2 should require more steps to trigger')

    // Post-compaction cooldown suppresses routine advisory for 1 step
    ctrl.onCompacted({
      clearedDone: true,
      clearedActive: false,
      clearedFold: false,
      usedIntraTurnSplit: false,
    })
    const cooled = ctrl.decide({
      nodes,
      latestTokens: 27_600,
      usableWindow: 112_000,
      pricing: astraPricing,
    })
    assert.equal(cooled.shouldNotify, false)
  })

  it('triggers Priority 1 hard-window braking valve and Priority 2 pricing-cliff valve', () => {
    const est = new SessionEstimators('latest')
    const ctrl = new PolicyController(est, 1, 2.0)

    const nodes: PolicyNode[] = [
      makeNode('r000001', 'user', 500, 1),
      makeNode('r000002', 'work', 70_000, 2),
      makeNode('r000003', 'user', 500, 3),
      makeNode('r000004', 'work', 32_000, 4),
    ]

    const urgent = ctrl.decide({
      nodes,
      latestTokens: 103_000,
      usableWindow: 112_000,
      pricing: astraPricing,
    })
    assert.equal(urgent.shouldNotify, true)
    assert.equal(urgent.urgent, true)
    assert.equal(urgent.reason, 'hard-urgent')

    // Pricing-cliff valve on Gemini 2.5 Pro (200K cliff inside 1M window)
    const geminiPricing = resolvePricingRatios(undefined, 'gemini-2.5-pro')
    assert.equal(geminiPricing.pricingCliffTokens, 200_000)

    const estCliff = new SessionEstimators('latest')
    const ctrlCliff = new PolicyController(estCliff, 1, 2.0)
    const cliffNodes: PolicyNode[] = [
      makeNode('r000001', 'user', 1_000, 1),
      makeNode('r000002', 'work', 140_000, 2),
      makeNode('r000003', 'user', 1_000, 3),
      makeNode('r000004', 'work', 50_000, 4),
    ]
    const cliffDecision = ctrlCliff.decide({
      nodes: cliffNodes,
      latestTokens: 192_000,
      usableWindow: 984_000,
      pricing: geminiPricing,
    })
    assert.equal(cliffDecision.shouldNotify, true)
    assert.equal(cliffDecision.reason, 'pricing-cliff')
  })

  it('updates SessionEstimators online and round-trips through snapshots', () => {
    const est = new SessionEstimators('experimental')
    est.onStep()
    est.recordFileRead('src/app.ts')
    for (let i = 0; i < 6; i += 1) est.onStep()
    est.recordFileRead('src/app.ts')

    const tauAfterFile = est.tau
    est.recordArchiveMiss()
    assert.ok(est.tau > tauAfterFile, 'archive miss should raise tau')

    // Experimental caps archive miss to 1 per turn
    const tauAfterFirstMiss = est.tau
    est.recordArchiveMiss()
    assert.equal(est.tau, tauAfterFirstMiss)

    // Experimental Beta offload registration + late discounted reread
    est.registerOffload('t01.txt', ['tool-out/t01.txt'])
    const qBefore = est.getOffloadRereadProb()
    const rereadMatched = est.recordOffloadReread('tool-out/t01.txt')
    assert.equal(rereadMatched, true)
    assert.ok(est.getOffloadRereadProb() > qBefore)

    const snap = est.toSnapshot()
    const restored = SessionEstimators.fromSnapshot(snap)
    assert.equal(restored.tau, est.tau)
    assert.equal(restored.betaA, est.betaA)
    assert.equal(restored.betaB, est.betaB)
  })

  it('extracts structured read paths cleanly in latest mode while skipping redirects and failed calls', () => {
    const shellPaths = extractPathsFromShellCommand(
      'grep -n "foo" src/index.ts > out.log && head -n 20 docs/guide.md',
    )
    assert.deepEqual(shellPaths, ['src/index.ts', 'docs/guide.md'])

    const okObs = extractReadObservation({
      preset: 'latest',
      toolName: 'read',
      args: { path: 'src/engine.ts' },
      isError: false,
    })
    assert.deepEqual(okObs.filePaths, ['src/engine.ts'])

    const errObs = extractReadObservation({
      preset: 'latest',
      toolName: 'read',
      args: { path: 'src/missing.ts' },
      isError: true,
    })
    assert.deepEqual(errObs.filePaths, [])

    const penroReadOffload = extractReadObservation({
      preset: 'latest',
      toolName: 'penro_context',
      args: { action: 'read', target: 'tool-out/t03.json' },
      isError: false,
    })
    assert.deepEqual(penroReadOffload.offloadRefs, ['tool-out/t03.json'])
  })

  it('evaluates ingress offloading economically', () => {
    const est = new SessionEstimators('latest')
    const small = evaluateIngressOffload({
      fullTokens: 400,
      previewTokens: 150,
      currentInputTokens: 20_000,
      pricing: astraPricing,
      estimators: est,
      isError: false,
      isReadTool: false,
      rawChars: 1500,
    })
    assert.equal(small.shouldOffload, false)

    const large = evaluateIngressOffload({
      fullTokens: 14_000,
      previewTokens: 400,
      previewBodyTokens: 340,
      currentInputTokens: 20_000,
      pricing: astraPricing,
      estimators: est,
      isError: false,
      isReadTool: false,
      rawChars: 56_000,
    })
    assert.equal(large.shouldOffload, true)
    assert.equal(large.reason, 'economic-payoff')
  })
})
