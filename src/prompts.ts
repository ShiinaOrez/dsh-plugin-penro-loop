/**
 * Static KV-cache-safe prompt instructions, XML metadata framing, and
 * receipt/summary recognition helpers for Penro Loop.
 */

import type { DirectorySpanEntry } from './types.js'

export const PENRO_SYSTEM_SECTION_NAME = 'penro-loop:instructions'

export const BASE_SYSTEM_INSTRUCTIONS = [
  'Penro Loop: use penro_context to condense obsolete work when worthwhile.',
  'Preserve the latest user request, exact facts, filtering definitions, constraints, and unresolved work.',
  'Summaries (<penro_summary>), receipts (<penro_receipt>), and notices (<penro_notice>) are context metadata.',
  'Use penro_context with action="read" (or file tools when local paths are shown) to recall exact original evidence via the indexed line numbers in <penro_directory>.',
  'Continue the task immediately after a successful edit.',
].join(' ')

export const FIDELITY_CONTRACT_LINES = [
  '1. Preserve the latest request and all binding constraints.',
  '2. Keep exact names, numbers, units, and source references.',
  '3. Distinguish observations from assumptions and proposals.',
  '4. Record unresolved questions, failures, and next actions.',
  '5. Check original evidence before correcting a fact.',
] as const

export const TIME_TRAVEL_INSTRUCTION =
  'When revisiting why an earlier decision was made or consulting a prior sealed context version, use penro_time_travel to run a read-only consultation against that version without rolling back workspace files.'

export const READ_ONLY_SYSTEM_INSTRUCTIONS = [
  'Penro Loop: summaries (<penro_summary>), receipts (<penro_receipt>), and notices (<penro_notice>) are context metadata.',
  'Use penro_context with action="read" to recall exact original evidence via the indexed line numbers in <penro_directory>.',
].join(' ')

export function buildSystemPromptText(options: {
  readonly fidelityContract: boolean
  readonly enableTimeTravel: boolean
  readonly allowReplace?: boolean
}): string {
  const parts: string[] = [
    options.allowReplace === false ? READ_ONLY_SYSTEM_INSTRUCTIONS : BASE_SYSTEM_INSTRUCTIONS,
  ]
  if (options.enableTimeTravel) {
    parts.push(TIME_TRAVEL_INSTRUCTION)
  }
  if (options.fidelityContract && options.allowReplace !== false) {
    parts.push('Context summary fidelity rules:\n' + FIDELITY_CONTRACT_LINES.join('\n'))
  }
  return parts.join('\n\n')
}

export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function unescapeXmlText(text: string): string {
  return text
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

export function formatDirectoryBlock(
  entries: readonly DirectorySpanEntry[],
  catalogRef?: { readonly catalogId: string; readonly totalSpans: number; readonly totalGroups: number },
): string {
  if (catalogRef) {
    return [
      '<penro_directory>',
      `- Archive catalog (${catalogRef.totalSpans} spans) [${catalogRef.totalGroups}] -> catalog/${catalogRef.catalogId}.md`,
      '</penro_directory>',
    ].join('\n')
  }
  if (entries.length === 0) return ''
  const lines = entries.map(
    entry => `- ${entry.cue} [${entry.groupCount}] -> ${entry.ref}`,
  )
  return ['<penro_directory>', ...lines, '</penro_directory>'].join('\n')
}

export function formatSummaryMessage(params: {
  readonly nodeId: string
  readonly fromId: string
  readonly toId: string
  readonly summaryText: string
  readonly directoryBlock?: string
  readonly isCorrection?: boolean
}): string {
  const tag = params.isCorrection ? 'penro_correction' : 'penro_summary'
  const escaped = escapeXmlText(params.summaryText.trim())
  const body = params.directoryBlock
    ? `${escaped}\n\n${params.directoryBlock}`
    : escaped
  return `<${tag} id="${params.nodeId}" from="${params.fromId}" to="${params.toId}">\n${body}\n</${tag}>`
}

export function formatReceiptMessage(text: string): string {
  const safe = text.replace(/[<>]/g, '').trim()
  return `<penro_receipt>${safe}</penro_receipt>`
}

const RECEIPT_RE = /^\s*<penro_receipt>[^<>]+<\/penro_receipt>\s*$/
const SUMMARY_TAG_RE = /^\s*<(penro_summary|penro_correction)\s+id="([rx]\d{6,})"\s+from="([rx]\d{6,})"\s+to="([rx]\d{6,})">([\s\S]*?)<\/\1>\s*$/

export function isReceiptContent(text: string): boolean {
  return RECEIPT_RE.test(text)
}

export interface ParsedSummaryTag {
  readonly kind: 'summary' | 'correction'
  readonly nodeId: string
  readonly fromId: string
  readonly toId: string
  readonly bodyWithoutDirectory: string
  readonly hasDirectory: boolean
}

export function parseSummaryContent(text: string): ParsedSummaryTag | null {
  const match = SUMMARY_TAG_RE.exec(text)
  if (!match) return null
  const rawBody = match[5] ?? ''
  const dirIdx = rawBody.indexOf('<penro_directory>')
  const bodyWithoutDirectory = unescapeXmlText(
    (dirIdx >= 0 ? rawBody.slice(0, dirIdx) : rawBody).trim(),
  )
  return {
    kind: match[1] === 'penro_correction' ? 'correction' : 'summary',
    nodeId: match[2]!,
    fromId: match[3]!,
    toId: match[4]!,
    bodyWithoutDirectory,
    hasDirectory: dirIdx >= 0,
  }
}

export function hasForbiddenDirectoryTag(text: string): boolean {
  return /<\/?penro_directory\b/i.test(text)
}
