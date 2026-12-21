/**
 * dsh-plugin-penro-loop
 *
 * Penro Loop (arXiv:2612.27532) context self-management, economic tool-output
 * ingress offloading, lossless archival recall, and read-only Contextual Time
 * Travel plugin for DeepSeek Harness (DSH).
 *
 * All optional peer packages use type-only augmentation imports (`import type {}`)
 * so the bundle loads cleanly even when optional DSH peers are absent.
 *
 * @module dsh-plugin-penro-loop
 */

import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-session-log-deepseek'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-spill'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-tools'

import { PenroLoopEngine } from './engine.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Penro Loop model-authored summary or tail correction node. */
    'penro-summary': {
      kind: 'penro-summary'
      nodeId: string
      editId: string
    }
    /** Compact receipt replacing a self-consumed `penro_context` tool call. */
    'penro-receipt': {
      kind: 'penro-receipt'
      callId: string
      editId: string
    }
    /** Open-step zero-token tombstone representing a pure Penro span deletion. */
    'penro-delete': {
      kind: 'penro-delete'
      editId: string
    }
  }
}

export const name = 'penro-loop'
export const inject = PenroLoopEngine.inject
export const Config = PenroLoopEngine.Config

export default PenroLoopEngine
export { PenroLoopEngine }
export {
  DEFAULT_FALLBACK_PRICING,
  MODEL_PRICING_CATALOG,
  PenroLoopConfigSchema,
  computeCallCostUsd,
  computeUsableWindow,
  normalizeModelId,
  resolvePenroConfig,
  resolvePricingRatios,
  toPricingRatios,
} from './config.js'
export {
  PolicyController,
  SessionEstimators,
  computeFixedCompactionCost,
  computeReworkCost,
  evaluateIngressOffload,
  extractPathsFromShellCommand,
  extractReadObservation,
  inventoryContext,
  selectActivePrefix,
} from './policy/index.js'
export { PENRO_DOMAIN_SPEC, PenroArchiveStore } from './archive/index.js'
export { encodeReadableLines, estimateTokens, recoverReadableBody } from './archive/line-codec.js'
export { buildNaturalContextMap, renderContextNotice } from './context-map.js'
export {
  buildIngressPreviewBody,
  classifyToolOutput,
  formatIngressPreviewWithFooter,
  shouldBypassIngressTool,
} from './ingress.js'
export {
  BASE_SYSTEM_INSTRUCTIONS,
  FIDELITY_CONTRACT_LINES,
  PENRO_SYSTEM_SECTION_NAME,
  buildSystemPromptText,
  formatDirectoryBlock,
  formatReceiptMessage,
  formatSummaryMessage,
  isReceiptContent,
  parseSummaryContent,
} from './prompts.js'
export {
  TIME_TRAVEL_PURPOSE,
  reconstructHistoricalContext,
  resolveTimeTravelCursor,
  runTimeTravelConsultation,
} from './time-travel.js'
export type * from './types.js'
