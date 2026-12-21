import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { assertDeepSeekWireSerializable } from './helpers.js'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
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
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import LocalSpillStore from '@deepseek-ai/dsh-spill-local'

import PenroLoopPlugin, {
  PenroLoopEngine,
  TIME_TRAVEL_PURPOSE,
  type PenroLoopConfig,
} from '../src/index.js'

interface RecordedCall {
  readonly options: GenerateOptions
}

type ScriptedResponder = (options: GenerateOptions, callIndex: number) => StreamChunk[]

class ScriptedAdapter extends LlmAdapter {
  readonly calls: RecordedCall[] = []
  readonly errors: unknown[] = []
  private callIndex = 0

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
    this.calls.push({ options })
    const idx = this.callIndex
    this.callIndex += 1
    let chunks: StreamChunk[]
    try {
      chunks = this.responder(options, idx)
    } catch (err) {
      this.errors.push(err)
      throw err
    }
    for (const chunk of chunks) {
      yield chunk
    }
  }
}

function textChunks(
  text: string,
  usage = { inputTokens: 1200, cacheReadTokens: 800, outputTokens: 120 },
): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(
  calls: readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[],
  usage = { inputTokens: 1500, cacheReadTokens: 1000, outputTokens: 180 },
): StreamChunk[] {
  const chunks: StreamChunk[] = []
  calls.forEach((c, index) => {
    const id = brandString<ToolCallId>(c.id)
    const rawArgs = JSON.stringify(c.args)
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name: c.name, argumentsDelta: rawArgs })
    chunks.push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id, name: c.name, arguments: rawArgs },
    })
  })
  chunks.push({ type: 'usage', usage })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

interface HarnessEnv {
  readonly ctx: Context
  readonly tempDir: string
  readonly adapter: ScriptedAdapter
  cleanup(): Promise<void>
}

async function bootDshHarness(params: {
  readonly tempDir?: string
  readonly contextWindow?: number
  readonly penroConfig?: PenroLoopConfig
  readonly responder: ScriptedResponder
  readonly cleanupTempDir?: boolean
}): Promise<HarnessEnv> {
  const tempDir = params.tempDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-penro-test-')))
  const storageRoot = path.join(tempDir, 'storages')
  const spillRoot = path.join(tempDir, 'spills')
  const sessionsRoot = path.join(tempDir, 'sessions')
  const shouldRemoveDir = params.cleanupTempDir ?? params.tempDir === undefined

  const ctx = new Context()

  ctx.plugin(Storage)
  ctx.plugin(StorageJson, { root: storageRoot })
  ctx.plugin(StorageDomain, { backend: 'json' })
  ctx.plugin(LocalSpillStore, { root: spillRoot })
  ctx.plugin(LlmRuntime)
  ctx.plugin(JsonlSessionPersistence, { root: sessionsRoot })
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
  ctx.plugin(PenroLoopPlugin, params.penroConfig ?? { preset: 'latest' })

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for DSH Cordis plugins to mount')), 5000)
    ctx.inject(['compaction', 'agents', 'commands', 'tools', 'llm', 'systemPrompt'], () => {
      clearTimeout(timer)
      resolve()
    })
  })

  const adapter = new ScriptedAdapter(params.contextWindow ?? 128_000, params.responder)
  ctx.llm.registerAdapter(['mock-provider'], adapter)

  return {
    ctx,
    tempDir,
    adapter,
    async cleanup() {
      await ctx.fiber.dispose()
      if (shouldRemoveDir) {
        await fs.rm(tempDir, { recursive: true, force: true })
      }
    },
  }
}

async function sendTurnAndWait(ctx: Context, agent: Agent, text: string): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    let sawRunning = false
    const timer = setTimeout(() => {
      dispose()
      reject(new Error(`Timed out waiting for agent turn to settle (status=${agent.status})`))
    }, 8000)
    const dispose = ctx.on('agent/status', ({ agent: a, status }) => {
      if (a !== agent) return
      if (status === 'running') {
        sawRunning = true
      } else if (sawRunning && status === 'idle') {
        clearTimeout(timer)
        dispose()
        resolve()
      }
    })
  })

  agent.send(
    createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }),
    'next-turn',
    true,
  )
  await done
}

function nonSystemText(options: GenerateOptions): string {
  return options.messages
    .filter(m => m.role !== 'system')
    .flatMap(m => m.content)
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
}

function messageText(m: GenerateOptions['messages'][number]): string {
  return m.content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n')
}

describe('Live Cordis / DSH End-to-End Integration', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('mounts as ctx.compaction, offloads verbose output (non-preview marker recalled via read), commits SurfaceOp edits with <penro_receipt>, passes real DeepSeek wire serialization on Time Travel, executes real /compact, and survives V4 JSONL cold restore', async () => {
    let capturedNodeToReplace: string | undefined
    let capturedSecondNodeToDelete: string | undefined
    let timeTravelSawPreEditOnly = false
    let timeTravelExcludedPostEditSummary = false
    let timeTravelCalls: GenerateOptions[] = []
    let mainCallSeq = 0

    // Mutually exclusive markers so assertions can NEVER pass tautologically!
    const MIDDLE_OFFLOAD_MARKER = 'DEEP_ARCHIVE_ONLY_ROW_550_OMEGA'
    const PRE_EDIT_ONLY_MARKER = 'PRE_EDIT_RAW_WEIGHTING_ALPHA_99'
    const POST_EDIT_ONLY_MARKER = 'POST_EDIT_DISTILLED_SUMMARY_BETA_77'

    const env = await bootDshHarness({
      contextWindow: 36_000,
      penroConfig: {
        preset: 'latest',
        windowReserveTokens: 4_000,
        enableIngressOffload: true,
        enableTimeTravel: true,
        enableCommands: true,
      },
      responder(options) {
        if (options.purpose === TIME_TRAVEL_PURPOSE) {
          timeTravelCalls.push(options)
          const nonSys = nonSystemText(options)
          timeTravelSawPreEditOnly = nonSys.includes(PRE_EDIT_ONLY_MARKER)
          timeTravelExcludedPostEditSummary = !nonSys.includes(POST_EDIT_ONLY_MARKER)
          return textChunks(`Checkpoint v000001 verified: ${PRE_EDIT_ONLY_MARKER}.`, {
            inputTokens: 400,
            cacheReadTokens: 1600,
            outputTokens: 60,
          })
        }

        if (String(options.purpose) === 'compaction') {
          return textChunks(`Compact summary retaining ${POST_EDIT_ONLY_MARKER} cleanly.`)
        }

        const seq = mainCallSeq
        mainCallSeq += 1

        // Turn 1:
        // seq 0: invoke verbose mock_shell (triggers economic ingress offload)
        if (seq === 0) {
          return toolCallChunks([
            { id: 'c_shell_1', name: 'mock_shell', args: { command: 'run_analysis' } },
          ])
        }
        // seq 1: verify offloaded preview does NOT include MIDDLE_OFFLOAD_MARKER, then recall line 545-560!
        if (seq === 1) {
          const toolMsgs = options.messages.filter(m => m.role === 'tool')
          const lastToolText = toolMsgs.map(messageText).join('\n')
          assert.ok(
            lastToolText.includes('tool-out/t01.txt'),
            'Expected verbose mock_shell tool-result to be offloaded to tool-out/t01.txt',
          )
          assert.ok(
            !lastToolText.includes(MIDDLE_OFFLOAD_MARKER),
            'Preview must NOT already contain middle line 550 marker before recall',
          )
          return toolCallChunks([
            {
              id: 'c_read_offload',
              name: 'penro_context',
              args: { action: 'read', target: 'tool-out/t01.txt', start_line: 545, end_line: 560 },
            },
          ])
        }
        // seq 2: verify sandbox-safe read recovered the exact middle marker, then answer Turn 1 with PRE_EDIT_ONLY_MARKER
        if (seq === 2) {
          const lastToolText = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          assert.ok(
            lastToolText.includes(MIDDLE_OFFLOAD_MARKER),
            'Expected penro_context(action="read") to recover middle line 550 verbatim',
          )
          return textChunks(
            'Turn 1 done: completed market weighting derivation over 7,770 titles. ' +
              'analysis-pad '.repeat(1100) +
              `[MIDDLE_EVIDENCE: ${PRE_EDIT_ONLY_MARKER}] ` +
              'analysis-pad '.repeat(1100) +
              'End of Turn 1 analysis report.',
          )
        }

        // Turn 2:
        // seq 3: find Turn 1 work nodes using a query that does NOT embed PRE_EDIT_ONLY_MARKER!
        if (seq === 3) {
          return toolCallChunks([
            {
              id: 'c_find_1',
              name: 'penro_context',
              args: { action: 'find', queries: ['market weighting derivation', 'tool-out/t01.txt'] },
            },
          ])
        }
        // seq 4: verify fail-closed solo-call rejection when sibling tool call is present
        if (seq === 4) {
          const findResult = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          const matches = [...findResult.matchAll(/\b(r\d{6})\s*\|/g)].map(m => m[1]!)
          assert.ok(matches.length >= 2, `Expected >=2 found nodes in: ${findResult}`)
          // Pick the Turn 1 assistant report node (containing PRE_EDIT_ONLY_MARKER, matched last)
          // to replace, and the earlier mock_shell node (matched first) to pure-delete!
          capturedNodeToReplace = matches.at(-1)!
          capturedSecondNodeToDelete = matches[0]!
          return toolCallChunks([
            { id: 'c_sibling', name: 'mock_small', args: { label: 'ping' } },
            {
              id: 'c_replace_fail',
              name: 'penro_context',
              args: {
                action: 'replace',
                changes: [{ start_id: capturedNodeToReplace, text: 'Should fail because sibling exists' }],
              },
            },
          ])
        }
        // seq 5: call penro_context(action="replace") ALONE with mutually exclusive POST_EDIT_ONLY_MARKER
        if (seq === 5) {
          const lastToolText = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          assert.ok(
            lastToolText.includes('Call penro_context replace alone'),
            'Expected fail-closed rejection when penro_context replace has sibling calls',
          )
          return toolCallChunks([
            {
              id: 'c_replace_ok',
              name: 'penro_context',
              args: {
                action: 'replace',
                changes: [
                  {
                    start_id: capturedNodeToReplace!,
                    text: `Turn 1 distilled conclusion: ${POST_EDIT_ONLY_MARKER}.`,
                  },
                  {
                    start_id: capturedSecondNodeToDelete!,
                    text: null,
                  },
                ],
              },
            },
          ])
        }
        // seq 6: verify non-system user messages contain <penro_summary>, <penro_directory>, <penro_receipt>,
        //        AND original PRE_EDIT_ONLY_MARKER is no longer in non-system active context!
        if (seq === 6) {
          const userTexts = options.messages
            .filter(m => m.role === 'user')
            .map(messageText)
          assert.ok(
            userTexts.some(t => t.includes('<penro_summary') && t.includes(POST_EDIT_ONLY_MARKER)),
            'Expected user-role <penro_summary> with POST_EDIT_ONLY_MARKER on active surface',
          )
          assert.ok(
            userTexts.some(t => t.includes('<penro_directory>')),
            'Expected user-role <penro_directory> inside summary',
          )
          assert.ok(
            userTexts.some(t => t.includes('<penro_receipt>')),
            'Expected deferred self-elision to install user-role <penro_receipt>',
          )
          assert.ok(
            !nonSystemText(options).includes(PRE_EDIT_ONLY_MARKER),
            'Replaced PRE_EDIT_ONLY_MARKER must be absent from active non-system surface',
          )
          for (const m of options.messages) {
            if (m.role === 'user') {
              assert.ok(m.content.length > 0, 'Wire user message must never be empty')
            }
          }
          return toolCallChunks([
            {
              id: 'c_read_hist',
              name: 'penro_context',
              args: { action: 'read', target: 'history.txt:1-80' },
            },
          ])
        }
        // seq 7: verify archive history actually recovered PRE_EDIT_ONLY_MARKER, then list Time Travel checkpoints
        if (seq === 7) {
          const histText = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          assert.ok(
            histText.includes('history.txt') && histText.includes(PRE_EDIT_ONLY_MARKER),
            'Expected history.txt archive recall to recover verbatim PRE_EDIT_ONLY_MARKER',
          )
          return toolCallChunks([
            { id: 'c_tt_list', name: 'penro_time_travel', args: { action: 'list' } },
          ])
        }
        // seq 8: consult checkpoint v000001 via read-only Contextual Time Travel
        if (seq === 8) {
          const ttListText = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          assert.ok(ttListText.includes('v000001'), 'Expected v000001 checkpoint in list')
          return toolCallChunks([
            {
              id: 'c_tt_consult',
              name: 'penro_time_travel',
              args: {
                action: 'consult',
                checkpoint_id: 'v000001',
                question: 'What exact pre-edit weighting marker did Turn 1 establish?',
              },
            },
          ])
        }
        return textChunks('Turn 2 complete with verified archive recall and time-travel receipt.')
      },
    })
    cleanups.push(() => env.cleanup())

    assert.ok(env.ctx.compaction instanceof PenroLoopEngine)

    env.ctx.tools.register({
      name: 'mock_shell',
      host: 'independent',
      description: 'Emit verbose analysis table',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: String((value as { stdout: string }).stdout) }]
        },
      },
      async execute() {
        const lines = [
          'HEADER: movie market dataset analysis',
          ...Array.from({ length: 1200 }, (_, i) => {
            if (i === 548) return `row_0550: ${MIDDLE_OFFLOAD_MARKER} | markets=US,EU,JP`
            if (i === 900) return 'Warning: Error recovered on record 900 (normalized nulls)'
            return `row_${String(i + 2).padStart(4, '0')}: title="Film_${i}" revenue=${(i + 1) * 1234} markets=US,JP`
          }),
        ]
        return { stdout: lines.join('\n') }
      },
    })

    env.ctx.tools.register({
      name: 'mock_small',
      host: 'independent',
      description: 'Small helper',
      parameters: { type: 'object', properties: { label: { type: 'string' } } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }]
        },
      },
      async execute(args) {
        return { ok: true, args: (args ?? {}) as Record<string, string> }
      },
    })

    const sessionId = SessionId('penro-e2e-session-1')
    const { agent } = await env.ctx.agents.create({
      sessionId,
      agentOptions: {
        provider: 'mock-provider',
        model: 'gpt-6-astra',
      },
    })

    const assembled = await env.ctx.systemPrompt.assemble({})
    assert.ok(
      assembled.sections.some(s => s.name === 'penro-loop:instructions'),
      'Expected static penro-loop:instructions section',
    )

    await sendTurnAndWait(env.ctx, agent, 'Analyze dataset and establish the market-weighting rule.')
    await sendTurnAndWait(env.ctx, agent, 'Organize obsolete context, recall archive, and time-travel.')

    // Propagate any assertion error raised inside ScriptedAdapter immediately!
    if (env.adapter.errors.length > 0) {
      throw env.adapter.errors[0]
    }
    assert.equal(agent.status, 'idle')

    assert.equal(timeTravelSawPreEditOnly, true, 'Time travel must reconstruct PRE_EDIT_ONLY_MARKER')
    assert.equal(
      timeTravelExcludedPostEditSummary,
      true,
      'Time travel must NOT leak POST_EDIT_ONLY_MARKER from after the edit',
    )
    assert.ok(timeTravelCalls.length >= 1, 'Expected at least 1 Time Travel consultation call')

    // Validate EVERY outgoing LLM request (main calls AND Time Travel calls) with REAL DeepSeek serializer!
    for (const recorded of env.adapter.calls) {
      await assertDeepSeekWireSerializable(recorded.options)
    }

    // Verify NO <penro_notice> persisted and EXACTLY 3 `compaction/prune` events emitted (replace + delete + receipt)
    const logEvents = await agent.session.readEvents(SessionLogOffset(0))
    for (const ev of logEvents) {
      if (ev.type === 'user/message') {
        const text = ev.data.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n')
        assert.ok(!text.includes('<penro_notice>'), 'Transient <penro_notice> must never persist to session log')
      }
    }
    const pruneEvents = logEvents.filter(ev => ev.type === 'compaction/prune')
    assert.equal(pruneEvents.length, 3, 'Expected exact 3 compaction/prune events (replace + delete + receipt)')

    // Verify `/penro` slash commands
    const ac = new AbortController()
    const statusExec = await env.ctx.commands.execute(agent, '/penro status', [], ac.signal)
    assert.equal(statusExec?.result.kind, 'success')
    assert.ok(statusExec?.result.text?.includes('Penro Loop Status'))

    const mapExec = await env.ctx.commands.execute(agent, '/penro map', [], ac.signal)
    assert.equal(mapExec?.result.kind, 'success')
    assert.ok(mapExec?.result.text?.includes('Penro Context Map'))

    const histExec = await env.ctx.commands.execute(agent, '/penro history', [], ac.signal)
    assert.equal(histExec?.result.kind, 'success')
    assert.ok(histExec?.result.text?.includes('v000001'))

    const lambdaExec = await env.ctx.commands.execute(agent, '/penro lambda 2', [], ac.signal)
    assert.equal(lambdaExec?.result.kind, 'success')
    assert.ok(lambdaExec?.result.text?.includes('lambda=2x'))

    const presetExec = await env.ctx.commands.execute(agent, '/penro preset experimental', [], ac.signal)
    assert.equal(presetExec?.result.kind, 'success')
    assert.ok(presetExec?.result.text?.includes('experimental'))

    const ttCmdExec = await env.ctx.commands.execute(
      agent,
      '/penro timetravel v000001 What pre-edit marker was established?',
      [],
      ac.signal,
    )
    assert.equal(ttCmdExec?.result.kind, 'success')
    assert.ok(ttCmdExec?.result.text?.includes(PRE_EDIT_ONLY_MARKER))

    // Validate the /penro timetravel consultation request on REAL DeepSeek wire serializer too!
    await assertDeepSeekWireSerializable(timeTravelCalls.at(-1)!)

    // Execute the REAL upstream `/compact` command (with sourceCommandId) via CommandRuntime!
    const compactCmdExec = await env.ctx.commands.execute(agent, '/compact', [], ac.signal)
    assert.equal(compactCmdExec?.result.kind, 'success', `Expected /compact command to succeed: ${JSON.stringify(compactCmdExec)}`)

    // Flush to real V4 JSONL on disk and restore on a BRAND-NEW Cordis Context (full V4 scanner validation!)
    await env.ctx.sessions.flush(agent.session)
    const preRestoreSeq = Number(agent.session.seq)

    const env2 = await bootDshHarness({
      tempDir: env.tempDir,
      cleanupTempDir: false,
      responder: () => textChunks('restored'),
    })
    cleanups.push(() => env2.cleanup())

    const reopenedData = await env2.ctx.sessionData.open(sessionId, { mode: 'read' })
    const restoredEvents = await reopenedData.readEvents(SessionLogOffset(0))
    assert.equal(restoredEvents.length, preRestoreSeq, 'Cold V4 JSONL restore must match exact event log length')
    const compactSummary = restoredEvents.find(ev => ev.type === 'compaction/summary')
    assert.ok(compactSummary, 'Restored V4 log must contain compaction/summary from /compact')
    assert.ok(compactSummary.data.sourceCommandId, 'Restored /compact event must carry sourceCommandId')
  })

  it('injects transient <penro_notice> ONLY into outgoing llm/stream without persisting, and supports experimental tail correction + framed non-shrinking guard', async () => {
    let sawTransientNoticeOnCall1 = false
    let sawTransientNoticeOnCall2 = false
    let summaryIdForExperimental: string | undefined
    let rawWorkId: string | undefined

    const env = await bootDshHarness({
      contextWindow: 14_000,
      penroConfig: {
        preset: 'experimental',
        windowReserveTokens: 2_000,
        enableIngressOffload: false,
        autoCompactionFallback: false,
      },
      responder(options, callIndex) {
        const lastMsg = options.messages.at(-1)
        const lastText = lastMsg ? messageText(lastMsg) : ''

        if (callIndex === 0) {
          return textChunks('Completed heavy Turn 1 analysis: ' + 'metric-row '.repeat(3100))
        }
        if (callIndex === 1) {
          sawTransientNoticeOnCall1 = lastMsg?.role === 'user' && lastText.includes('<penro_notice>')
          const workMatch = /\b(r\d{6})\s+work\b/.exec(lastText) ?? /\b(r\d{6})\b/.exec(lastText)
          rawWorkId = workMatch?.[1]
          assert.ok(rawWorkId, 'Expected work node ID in transient notice')
          return toolCallChunks([
            {
              id: 'c_exp_sum',
              name: 'penro_context',
              args: {
                action: 'replace',
                changes: [
                  {
                    start_id: rawWorkId,
                    text: 'Concise Turn 1 summary: baseline metric = 42.',
                  },
                ],
              },
            },
          ])
        }
        if (callIndex === 2) {
          sawTransientNoticeOnCall2 = lastText.includes('<penro_notice>')
          const sumMatch = /<penro_summary id="(x\d{6})"/.exec(nonSystemText(options))
          summaryIdForExperimental = sumMatch?.[1]
          assert.ok(summaryIdForExperimental, 'Expected summary node ID in non-system prompt')
          // Attempt equal-length rewrite (raw body is shorter than framed summary, testing P1-19 framed measurement!)
          return toolCallChunks([
            {
              id: 'c_exp_nonshrink',
              name: 'penro_context',
              args: {
                action: 'replace',
                changes: [
                  {
                    start_id: summaryIdForExperimental,
                    text: 'Concise Turn 1 summary: baseline metric = 42 (same length!).',
                  },
                ],
              },
            },
          ])
        }
        if (callIndex === 3) {
          const toolText = options.messages
            .filter(m => m.role === 'tool')
            .map(messageText)
            .join('\n')
          assert.ok(
            toolText.includes('Non-shrinking in-place rewrite'),
            `Expected experimental framed non-shrinking guard error, got: ${toolText}`,
          )
          return toolCallChunks([
            {
              id: 'c_exp_corr',
              name: 'penro_context',
              args: {
                action: 'replace',
                changes: [
                  {
                    start_id: summaryIdForExperimental!,
                    text: 'Factual correction: baseline metric is 43 after deduplication.',
                    correction: true,
                  },
                ],
              },
            },
          ])
        }
        if (callIndex === 4) {
          const nonSys = nonSystemText(options)
          assert.ok(
            nonSys.includes('<penro_correction') && nonSys.includes('baseline metric is 43'),
            'Expected prefix-preserving <penro_correction> appended at the tail',
          )
          assert.ok(
            nonSys.includes('baseline metric = 42'),
            'Original summary prefix must stay intact when using tail correction',
          )
          return textChunks('Verified experimental correction flow.')
        }
        return textChunks('Done.')
      },
    })
    cleanups.push(() => env.cleanup())

    const { agent } = await env.ctx.agents.create({
      sessionId: SessionId('penro-e2e-session-2'),
      agentOptions: {
        provider: 'mock-provider',
        model: 'gpt-6-astra',
      },
    })

    await sendTurnAndWait(env.ctx, agent, 'Run Turn 1 heavy analysis.')
    await sendTurnAndWait(env.ctx, agent, 'Now summarize Turn 1 and test experimental correction.')

    if (env.adapter.errors.length > 0) {
      throw env.adapter.errors[0]
    }

    assert.equal(
      sawTransientNoticeOnCall1,
      true,
      'Expected transient <penro_notice> to be injected into outgoing llm/stream when headroom enters braking margin',
    )
    assert.equal(
      sawTransientNoticeOnCall2,
      false,
      'Expected previous transient <penro_notice> to be absent on subsequent request',
    )

    // Verify all outgoing requests (including transient-notice request) serialize cleanly on DeepSeek!
    for (const recorded of env.adapter.calls) {
      await assertDeepSeekWireSerializable(recorded.options)
    }

    const events = await agent.session.readEvents(SessionLogOffset(0))
    const persistedNotice = events.some(
      ev =>
        ev.type === 'user/message' &&
        ev.data.content.some(b => b.type === 'text' && b.text.includes('<penro_notice>')),
    )
    assert.equal(persistedNotice, false, 'Transient <penro_notice> must never enter durable session log')
  })
})
