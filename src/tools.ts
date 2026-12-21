/**
 * LLM-facing DSH tools for Penro Loop:
 * 1. `penro_context` (exclusive, host-independent): `find`, `replace`, `read`
 * 2. `penro_time_travel` (concurrent-safe read-only, host-independent): `list`, `consult`
 */

import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PenroPreset } from './types.js'
import type { ReplaceChangeInput } from './surface/commit.js'
import type { ReadArchiveResult } from './archive/store.js'

export interface PenroToolHandlers {
  getPreset(session: Session): PenroPreset
  executeFind(session: Session, queries: readonly string[]): Promise<{
    readonly selfId: string | null
    readonly matches: readonly {
      readonly id: string
      readonly tokens: number
      readonly head: string
      readonly tail: string
    }[]
    readonly totalMatches: number
    readonly truncated: boolean
  }>
  executeReplace(
    session: Session,
    changes: readonly ReplaceChangeInput[],
    callId: string,
    options: { readonly isNestedPtcCall: boolean; readonly signal: AbortSignal },
  ): Promise<{
    readonly editId: string
    readonly receipt: string
    readonly createdNodeIds: readonly string[]
  }>
  executeRead(
    session: Session,
    params: {
      readonly target: string
      readonly startLine?: number
      readonly endLine?: number
      readonly maxLines?: number
      readonly charOffset?: number
    },
  ): Promise<ReadArchiveResult>
  executeTimeTravelList(
    session: Session,
    targetSessionId?: string,
  ): Promise<{
    readonly sessionId: string
    readonly latestSeq: number
    readonly checkpoints: readonly {
      readonly checkpointId: string
      readonly cursorSeq: number
      readonly kind: string
      readonly label: string
      readonly activeTokensBefore: number
      readonly activeTokensAfter: number
      readonly createdAt: string
    }[]
  }>
  executeTimeTravelConsult(
    session: Session,
    params: {
      readonly targetSessionId?: string
      readonly checkpointId?: string
      readonly cursorSeq?: number
      readonly question: string
    },
    signal: AbortSignal,
  ): Promise<{
    readonly sessionId: string
    readonly cursorSeq: number
    readonly checkpointId?: string
    readonly answer: string
    readonly cacheHitRatio?: number
    readonly inputTokens?: number
    readonly outputTokens?: number
  }>
}

/**
 * Create the `penro_context` ToolDefinition.
 */
export function createPenroContextTool(handlers: PenroToolHandlers): ToolDefinition {
  return {
    name: 'penro_context',
    host: 'independent',
    description:
      'Self-manage active conversation context. Actions: ' +
      '(1) "find": search current complete groups by 1-8 literal queries; ' +
      '(2) "replace": replace disjoint completed ranges with compact effective-state text, or null to delete (omit end_id for one group; to fold non-adjacent summaries, pass text: null on the earlier summary and reconciled text on the later span in the same call; call alone as a direct native call; success leaves a receipt); ' +
      '(3) "read": recall exact verbatim archived lines from history.txt:<start>-<end>, a node ID, catalog/<id>.md, or tool-out/t01.txt (token-budgeted).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['find', 'replace', 'read'],
          description: 'Operation to execute: find active spans, replace/fold/delete ranges, or read archived originals.',
        },
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string', minLength: 1 },
          description: 'For action="find": 1-8 literal case-sensitive substrings to search across current complete groups.',
        },
        changes: {
          type: 'array',
          minItems: 1,
          description: 'For action="replace": one or more disjoint active node ranges to summarize, fold, or delete.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['start_id', 'text'],
            properties: {
              start_id: {
                type: 'string',
                pattern: '^[rx][0-9]{6,}$',
                description: 'Inclusive starting node ID (e.g. r000003 or x000005).',
              },
              end_id: {
                type: 'string',
                pattern: '^[rx][0-9]{6,}$',
                description: 'Optional inclusive ending node ID; defaults to start_id.',
              },
              text: {
                anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }],
                description: 'Compact effective-state summary preserving constraints and exact facts, or null to delete.',
              },
              correction: {
                type: 'boolean',
                description: 'Experimental preset only. Append a prefix-preserving factual correction to one summary at the tail.',
              },
              override: {
                type: 'boolean',
                description: 'Experimental preset only. Permit a non-shrinking in-place summary rewrite.',
              },
            },
          },
        },
        target: {
          type: 'string',
          minLength: 1,
          description: 'For action="read": archive target such as "history.txt:12-48", "r000003", "catalog/x000006.md", or "tool-out/t01.txt".',
        },
        start_line: {
          type: 'integer',
          minimum: 1,
          description: 'For action="read": optional 1-based starting line number.',
        },
        end_line: {
          type: 'integer',
          minimum: 1,
          description: 'For action="read": optional 1-based inclusive ending line number.',
        },
        max_lines: {
          type: 'integer',
          minimum: 1,
          maximum: 400,
          description: 'For action="read": maximum lines to return (default 120, max 400; also bounded by recall token budget).',
        },
        char_offset: {
          type: 'integer',
          minimum: 0,
          description: 'For action="read": optional character offset within start_line when continuing a clipped oversized line.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render(_args, value) {
        const obj = (value ?? {}) as Record<string, unknown>
        if (typeof obj.rendered === 'string') {
          return [{ type: 'text', text: obj.rendered }]
        }
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(rawArgs, exec) {
      const session = exec.agent?.session
      if (!session) {
        throw new Error('penro_context requires an active agent session.')
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>
      const action = args.action

      if (action === 'find') {
        if (args.changes !== undefined || args.target !== undefined) {
          throw new Error('action="find" accepts only queries.')
        }
        if (!Array.isArray(args.queries) || args.queries.length === 0) {
          throw new Error('action="find" requires a non-empty queries array.')
        }
        const queries = args.queries.map(q => String(q))
        const result = await handlers.executeFind(session, queries)
        const lines: string[] = []
        if (result.selfId) lines.push(`self_id: ${result.selfId}`)
        for (const m of result.matches) {
          lines.push(`${m.id} | ${m.tokens} | ${m.head} | ${m.tail}`)
        }
        if (result.matches.length === 0) {
          lines.push('No matching current complete groups.')
        }
        if (result.truncated) {
          lines.push(
            `Showing first ${result.matches.length} of ${result.totalMatches} matches. Narrow the search with a more specific phrase.`,
          )
        }
        return {
          action: 'find',
          selfId: result.selfId,
          totalMatches: result.totalMatches,
          truncated: result.truncated,
          rendered: lines.join('\n'),
        } satisfies JsonValue
      }

      if (action === 'replace') {
        if (args.queries !== undefined || args.target !== undefined) {
          throw new Error('action="replace" accepts only changes.')
        }
        if (!Array.isArray(args.changes) || args.changes.length === 0) {
          throw new Error('action="replace" requires a non-empty changes array.')
        }
        const changes = args.changes as ReplaceChangeInput[]
        const result = await handlers.executeReplace(session, changes, String(exec.callId), {
          isNestedPtcCall: exec.parent !== undefined,
          signal: exec.signal,
        })
        return {
          action: 'replace',
          editId: result.editId,
          createdNodeIds: [...result.createdNodeIds],
          receipt: result.receipt,
          rendered: result.receipt,
        } satisfies JsonValue
      }

      if (action === 'read') {
        if (args.queries !== undefined || args.changes !== undefined) {
          throw new Error('action="read" accepts only target, start_line, end_line, max_lines.')
        }
        if (typeof args.target !== 'string' || args.target.trim().length === 0) {
          throw new Error('action="read" requires a non-empty target.')
        }
        const result = await handlers.executeRead(session, {
          target: args.target,
          startLine: typeof args.start_line === 'number' ? args.start_line : undefined,
          endLine: typeof args.end_line === 'number' ? args.end_line : undefined,
          maxLines: typeof args.max_lines === 'number' ? args.max_lines : undefined,
          charOffset: typeof args.char_offset === 'number' ? args.char_offset : undefined,
        })
        const statusFlag = result.outOfRange
          ? ' (out of range)'
          : result.nextCharOffset !== undefined
            ? ` (line clipped; continue with start_line=${result.startLine}, char_offset=${result.nextCharOffset})`
            : result.truncated && result.nextStartLine !== undefined
              ? ` (truncated; next_start_line=${result.nextStartLine})`
              : result.truncated
                ? ' (truncated)'
                : ''
        const header = `[Penro Archive Read: ${result.target} | lines ${result.startLine}-${result.endLine} of ${result.totalLines} | ~${result.tokenCount} tok${statusFlag}]`
        return {
          action: 'read',
          target: result.target,
          startLine: result.startLine,
          endLine: result.endLine,
          totalLines: result.totalLines,
          tokenCount: result.tokenCount,
          outOfRange: result.outOfRange,
          truncated: result.truncated,
          ...(result.nextStartLine !== undefined ? { nextStartLine: result.nextStartLine } : {}),
          ...(result.nextCharOffset !== undefined ? { nextCharOffset: result.nextCharOffset } : {}),
          rendered: `${header}\n${result.content}`,
        } satisfies JsonValue
      }

      throw new Error(`Unsupported penro_context action: ${String(action)}`)
    },
  }
}

/**
 * Create the `penro_time_travel` read-only ToolDefinition.
 */
export function createPenroTimeTravelTool(handlers: PenroToolHandlers): ToolDefinition {
  return {
    name: 'penro_time_travel',
    host: 'independent',
    isConcurrencySafe: () => true,
    description:
      'Read-only Contextual Time Travel over sealed historical context versions (V_t). ' +
      'Actions: (1) "list": list saved checkpoints and cursor sequence numbers; ' +
      '(2) "consult": ask a focused read-only question inside an earlier version (or explicitly authorized session branch) and return only the distilled conclusion without altering workspace files or current context.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'consult'],
          description: 'List available version checkpoints or consult a specific historical version.',
        },
        session_id: {
          type: 'string',
          minLength: 1,
          description: 'Optional target session ID (requires explicit host cross-session authorization); defaults to the current session.',
        },
        checkpoint_id: {
          type: 'string',
          pattern: '^v[0-9]{6,}$',
          description: 'For action="consult": checkpoint ID from action="list" (e.g. "v000001").',
        },
        cursor_seq: {
          type: 'integer',
          minimum: 0,
          description: 'For action="consult": arbitrary balanced historical SessionSeq cursor to replay.',
        },
        question: {
          type: 'string',
          minLength: 1,
          description: 'For action="consult": focused read-only question to answer from that historical context.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render(_args, value) {
        const obj = (value ?? {}) as Record<string, unknown>
        if (typeof obj.rendered === 'string') {
          return [{ type: 'text', text: obj.rendered }]
        }
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(rawArgs, exec) {
      const session = exec.agent?.session
      if (!session) {
        throw new Error('penro_time_travel requires an active agent session.')
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>
      const action = args.action
      const targetSessionId = typeof args.session_id === 'string' ? args.session_id : undefined

      if (action === 'list') {
        const res = await handlers.executeTimeTravelList(session, targetSessionId)
        const lines = [
          `Session: ${res.sessionId} (latest seq: ${res.latestSeq})`,
          ...(res.checkpoints.length === 0
            ? ['No Penro edit checkpoints yet. You may still consult any balanced cursor_seq (0..latestSeq).']
            : res.checkpoints.map(
                cp =>
                  `- ${cp.checkpointId} | seq=${cp.cursorSeq} | ${cp.kind} | ~${cp.activeTokensBefore}->${cp.activeTokensAfter} tok | ${cp.label}`,
              )),
        ]
        return {
          action: 'list',
          sessionId: res.sessionId,
          latestSeq: res.latestSeq,
          checkpoints: res.checkpoints.map(cp => ({ ...cp })),
          rendered: lines.join('\n'),
        } satisfies JsonValue
      }

      if (action === 'consult') {
        if (typeof args.question !== 'string' || args.question.trim().length === 0) {
          throw new Error('action="consult" requires a non-empty question.')
        }
        const res = await handlers.executeTimeTravelConsult(
          session,
          {
            targetSessionId,
            checkpointId: typeof args.checkpoint_id === 'string' ? args.checkpoint_id : undefined,
            cursorSeq: typeof args.cursor_seq === 'number' ? args.cursor_seq : undefined,
            question: args.question,
          },
          exec.signal,
        )
        const cacheInfo =
          res.cacheHitRatio !== undefined
            ? ` | cache hit ${(res.cacheHitRatio * 100).toFixed(0)}%`
            : ''
        const tag = res.checkpointId ? `${res.checkpointId} (seq ${res.cursorSeq})` : `seq ${res.cursorSeq}`
        const rendered = `[Time Travel Receipt · ${res.sessionId} @ ${tag}${cacheInfo}]\n${res.answer}`
        return {
          action: 'consult',
          sessionId: res.sessionId,
          cursorSeq: res.cursorSeq,
          ...(res.checkpointId ? { checkpointId: res.checkpointId } : {}),
          answer: res.answer,
          ...(res.cacheHitRatio !== undefined ? { cacheHitRatio: res.cacheHitRatio } : {}),
          rendered,
        } satisfies JsonValue
      }

      throw new Error(`Unsupported penro_time_travel action: ${String(action)}`)
    },
  }
}
