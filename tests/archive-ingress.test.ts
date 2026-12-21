import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  encodeReadableLines,
  estimateTokens,
  recoverReadableBody,
} from '../src/archive/line-codec.js'
import {
  buildIngressPreviewBody,
  classifyToolOutput,
  formatIngressPreviewWithFooter,
  shouldBypassIngressTool,
} from '../src/ingress.js'
import { buildNaturalContextMap, renderContextNotice } from '../src/context-map.js'
import {
  formatReceiptMessage,
  formatSummaryMessage,
  isReceiptContent,
  parseSummaryContent,
} from '../src/prompts.js'
import type { PolicyDecision, PolicyNode } from '../src/types.js'

describe('Lossless Line Codec, Ingress Preview & Context Map', () => {
  it('round-trips long lines, header-collision lines, and Unicode cleanly under line budgets', () => {
    const longSingleLine = 'x'.repeat(12_500) + '🚀'.repeat(200)
    const input = [
      'normal line 1',
      '@@r000001 revision=deadbeef body_lines=2',
      '@@continued 3',
      longSingleLine,
      'final line',
    ].join('\n')

    const encoded = encodeReadableLines(input)
    for (const line of encoded) {
      assert.ok(Buffer.byteLength(line, 'utf8') <= 3000, `Line exceeded byte cap: ${line.length}`)
      assert.ok(estimateTokens(line) <= 2048, 'Line exceeded token cap')
    }
    const recovered = recoverReadableBody(encoded)
    assert.equal(recovered, input)
  })

  it('classifies and builds structural previews for plain text (with error excerpt), JSON, and NDJSON', () => {
    // Plain text with error in omitted middle
    const lines = Array.from({ length: 120 }, (_, i) =>
      i === 60 ? 'TypeError: Cannot read properties of undefined (reading "id")' : `log line ${i + 1}`,
    )
    const plain = lines.join('\n')
    assert.equal(classifyToolOutput(plain), 'text')
    const plainPreview = buildIngressPreviewBody(plain)
    assert.ok(plainPreview.previewBody.includes('TypeError:'))
    assert.ok(plainPreview.previewBody.includes('log line 1'))
    assert.ok(plainPreview.previewBody.includes('log line 120'))

    // JSON object
    const jsonText = JSON.stringify({
      status: 'ok',
      total: 4200,
      items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: `item-${i}` })),
    })
    assert.equal(classifyToolOutput(jsonText), 'json')
    const jsonPreview = buildIngressPreviewBody(jsonText)
    assert.ok(jsonPreview.previewBody.includes('JSON Object'))
    assert.ok(jsonPreview.previewBody.includes('items: Array(50)'))

    // NDJSON
    const ndjson = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ id: i, market: 'US', score: i * 1.5 }),
    ).join('\n')
    assert.equal(classifyToolOutput(ndjson), 'ndjson')
    const ndjsonPreview = buildIngressPreviewBody(ndjson)
    assert.ok(ndjsonPreview.previewBody.includes('NDJSON (20 records'))
    assert.ok(ndjsonPreview.previewBody.includes('market'))

    const withFooter = formatIngressPreviewWithFooter({
      previewBody: ndjsonPreview.previewBody,
      fullTokens: 9000,
      offloadId: 't01.jsonl',
    })
    assert.ok(withFooter.includes('tool-out/t01.jsonl'))
    assert.equal(shouldBypassIngressTool('penro_context', {}), true)
    assert.equal(shouldBypassIngressTool('bash', { command: 'pytest' }), false)
  })

  it('parses Penro XML summary/receipt tags strictly without false positives', () => {
    const receipt = formatReceiptMessage('Replaced r000001-r000004 with x000005.')
    assert.equal(isReceiptContent(receipt), true)
    assert.equal(isReceiptContent('User talking about <penro_receipt>foo</penro_receipt> in prose'), false)

    const summary = formatSummaryMessage({
      nodeId: 'x000005',
      fromId: 'r000001',
      toId: 'r000004',
      summaryText: 'Sample size = 7,770 titles; weighting < 1/3 per market.',
      directoryBlock: '<penro_directory>\n- bash pytest [1] -> history.txt:1-40\n</penro_directory>',
    })
    const parsed = parseSummaryContent(summary)
    assert.ok(parsed)
    assert.equal(parsed.nodeId, 'x000005')
    assert.equal(parsed.hasDirectory, true)
    assert.equal(parsed.bodyWithoutDirectory, 'Sample size = 7,770 titles; weighting < 1/3 per market.')
  })

  it('builds budget-clamped transient context maps with collapsed prior users and work (keep) marker', () => {
    const nodes: PolicyNode[] = [
      { id: 'r000001', kind: 'user', tokens: 200, complete: true, cue: 'Q1', startSeq: 1, endSeq: 1, surfaceSeqs: [1], visibleText: 'Q1', isUserRequest: true },
      { id: 'r000002', kind: 'user', tokens: 200, complete: true, cue: 'Q2', startSeq: 2, endSeq: 2, surfaceSeqs: [2], visibleText: 'Q2', isUserRequest: true },
      { id: 'r000003', kind: 'user', tokens: 200, complete: true, cue: 'Q3', startSeq: 3, endSeq: 3, surfaceSeqs: [3], visibleText: 'Q3', isUserRequest: true },
      { id: 'x000004', kind: 'summary', tokens: 600, complete: true, cue: 'Initial summary', startSeq: 4, endSeq: 4, surfaceSeqs: [4], visibleText: 'summary', isUserRequest: false },
      { id: 'r000005', kind: 'user', tokens: 300, complete: true, cue: 'Current question', startSeq: 5, endSeq: 5, surfaceSeqs: [5], visibleText: 'Current question', isUserRequest: true },
      { id: 'r000006', kind: 'work', tokens: 8000, complete: true, cue: 'bash pytest', startSeq: 6, endSeq: 6, surfaceSeqs: [6], visibleText: 'pytest', isUserRequest: false },
      { id: 'r000007', kind: 'work', tokens: 4000, complete: true, cue: 'read app.ts', startSeq: 7, endSeq: 7, surfaceSeqs: [7], visibleText: 'app.ts', isUserRequest: false },
    ]

    const decision: PolicyDecision = {
      shouldNotify: true,
      urgent: false,
      foldOnly: false,
      reason: 'done-economic',
      estimatedNetSavings: 7400,
      fixedCost: 12000,
      headroomTokens: 90000,
      candidateIds: ['r000006'],
      protectedTailStartId: 'r000007',
      emergencyTailRelaxed: false,
      piggybackFold: false,
      latestTokens: 13500,
      usableWindow: 112000,
    }

    const map = buildNaturalContextMap(nodes, decision)
    assert.ok(map.includes('prior-user-msgs (3)'))
    assert.ok(map.includes('work (keep)'))
    assert.ok(map.includes('x000004'))

    const notice = renderContextNotice(nodes, decision)
    assert.ok(notice)
    assert.ok(notice.startsWith('<penro_notice>'))
    assert.ok(notice.endsWith('</penro_notice>'))
  })
})
