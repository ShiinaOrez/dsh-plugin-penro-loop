/**
 * Cordis configuration schema, defaults, and model pricing catalog.
 */

import z from '@deepseek-ai/schemastery'
import type {
  ModelPricingEntry,
  PenroLoopConfig,
  PenroPreset,
  PricingRatios,
  ResolvedPenroConfig,
  UsageSample,
} from './types.js'

/**
 * Built-in reference pricing catalog (USD per 1M tokens).
 * Used to derive economic cost ratios (`k_out`, `k_in`, `k_rewrite`)
 * and cost-ledger estimates; users can override any route via `config.pricing`.
 */
export const MODEL_PRICING_CATALOG: readonly ModelPricingEntry[] = [
  // DeepSeek models
  { model: 'deepseek-flash', inputPerMTok: 0.15, cacheReadPerMTok: 0.003, outputPerMTok: 0.60 },
  { model: 'deepseek-v4.1-flash', inputPerMTok: 0.15, cacheReadPerMTok: 0.003, outputPerMTok: 0.60 },
  { model: 'deepseek-chat', inputPerMTok: 0.28, cacheReadPerMTok: 0.028, outputPerMTok: 0.42 },
  { model: 'deepseek-reasoner', inputPerMTok: 0.28, cacheReadPerMTok: 0.028, outputPerMTok: 0.42 },
  { model: 'deepseek-v3', inputPerMTok: 0.28, cacheReadPerMTok: 0.028, outputPerMTok: 0.42 },
  { model: 'deepseek-v4', inputPerMTok: 0.50, cacheReadPerMTok: 0.05, outputPerMTok: 2.00 },

  // OpenAI / GPT models (including paper reference rates)
  { model: 'gpt-6-astra', inputPerMTok: 10.0, cacheReadPerMTok: 1.0, outputPerMTok: 50.0 },
  { model: 'gpt-6.1-sol', inputPerMTok: 2.0, cacheReadPerMTok: 0.10, outputPerMTok: 10.0 },
  { model: 'gpt-6-sol', inputPerMTok: 2.0, cacheReadPerMTok: 0.10, outputPerMTok: 10.0 },
  { model: 'gpt-5-mini', inputPerMTok: 0.25, cacheReadPerMTok: 0.025, outputPerMTok: 2.0 },
  { model: 'gpt-5', inputPerMTok: 1.25, cacheReadPerMTok: 0.125, outputPerMTok: 10.0 },
  { model: 'gpt-4.1', inputPerMTok: 2.0, cacheReadPerMTok: 0.50, outputPerMTok: 8.0 },
  { model: 'gpt-4o', inputPerMTok: 2.5, cacheReadPerMTok: 1.25, outputPerMTok: 10.0 },
  { model: 'o3', inputPerMTok: 2.0, cacheReadPerMTok: 0.50, outputPerMTok: 8.0 },
  { model: 'o4-mini', inputPerMTok: 1.1, cacheReadPerMTok: 0.275, outputPerMTok: 4.4 },

  // Anthropic Claude models (1.25x cache write multiplier)
  {
    model: 'claude-opus-4',
    inputPerMTok: 15.0,
    cacheReadPerMTok: 1.5,
    cacheWritePerMTok: 18.75,
    outputPerMTok: 75.0,
    pricingCliffTokens: 200_000,
    pricingCliffMultiplier: 2,
  },
  {
    model: 'claude-sonnet-4',
    inputPerMTok: 3.0,
    cacheReadPerMTok: 0.30,
    cacheWritePerMTok: 3.75,
    outputPerMTok: 15.0,
    pricingCliffTokens: 200_000,
    pricingCliffMultiplier: 2,
  },
  {
    model: 'claude-haiku-4',
    inputPerMTok: 0.80,
    cacheReadPerMTok: 0.08,
    cacheWritePerMTok: 1.0,
    outputPerMTok: 4.0,
  },

  // Google Gemini models (200K pricing cliff)
  {
    model: 'gemini-2.5-pro',
    inputPerMTok: 1.25,
    cacheReadPerMTok: 0.125,
    outputPerMTok: 10.0,
    pricingCliffTokens: 200_000,
    pricingCliffMultiplier: 2,
  },
  {
    model: 'gemini-2.5-flash',
    inputPerMTok: 0.30,
    cacheReadPerMTok: 0.03,
    outputPerMTok: 2.5,
  },
]

export const DEFAULT_FALLBACK_PRICING: ModelPricingEntry = {
  model: 'default',
  inputPerMTok: 10.0,
  cacheReadPerMTok: 1.0,
  outputPerMTok: 50.0,
}

const pricingEntrySchema: z<ModelPricingEntry> = z.object({
  model: z.string().required(),
  provider: z.string(),
  inputPerMTok: z.number().min(0).required(),
  cacheReadPerMTok: z.number().min(0).required(),
  outputPerMTok: z.number().min(0).required(),
  cacheWritePerMTok: z.number().min(0),
  pricingCliffTokens: z.number().step(1).min(1),
  pricingCliffMultiplier: z.number().min(1),
})

export const PenroLoopConfigSchema: z<PenroLoopConfig> = z.object({
  preset: z.union(['paper-v1', 'latest', 'experimental'] as const),
  lambda: z.number().min(1).max(32),
  activeWorkHysteresis: z.number().min(1).max(10),
  fidelityContract: z.boolean(),
  defaultUsableWindow: z.number().step(1).min(8_000),
  windowReserveTokens: z.number().step(1).min(0),
  enableIngressOffload: z.boolean(),
  enableTransientNotice: z.boolean(),
  enableTimeTravel: z.boolean(),
  allowCrossSessionTimeTravel: z.boolean(),
  maxRecallTokens: z.number().step(1).min(512).max(12_000),
  autoCompactionFallback: z.boolean(),
  maxSummaryTokens: z.number().step(1).min(256),
  maxOverflowRetries: z.number().step(1).min(0),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  pricing: z.array(pricingEntrySchema),
  enableCommands: z.boolean(),
})

export function resolvePenroConfig(raw: PenroLoopConfig = {}): ResolvedPenroConfig {
  const preset: PenroPreset = raw.preset ?? 'latest'
  const isPaperV1 = preset === 'paper-v1'
  const configuredLambda = clampNumber(raw.lambda ?? 1, 1, 32)
  const configuredHysteresis = clampNumber(raw.activeWorkHysteresis ?? 2.0, 1, 10)
  const configuredFidelityContract = Boolean(raw.fidelityContract ?? false)
  const lambda = isPaperV1 ? 1 : configuredLambda
  const activeWorkHysteresis = isPaperV1 ? 2.0 : configuredHysteresis
  const fidelityContract = isPaperV1 ? false : configuredFidelityContract

  return {
    preset,
    lambda,
    activeWorkHysteresis,
    fidelityContract,
    configuredLambda,
    configuredHysteresis,
    configuredFidelityContract,
    defaultUsableWindow: Math.max(8_000, Math.round(raw.defaultUsableWindow ?? 112_000)),
    windowReserveTokens: Math.max(0, Math.round(raw.windowReserveTokens ?? 16_000)),
    enableIngressOffload: raw.enableIngressOffload ?? true,
    enableTransientNotice: raw.enableTransientNotice ?? true,
    enableTimeTravel: raw.enableTimeTravel ?? true,
    allowCrossSessionTimeTravel: raw.allowCrossSessionTimeTravel ?? false,
    authorizeTimeTravel: raw.authorizeTimeTravel,
    maxRecallTokens: clampNumber(Math.round(raw.maxRecallTokens ?? 6_000), 512, 12_000),
    autoCompactionFallback: raw.autoCompactionFallback ?? true,
    maxSummaryTokens: Math.max(256, Math.round(raw.maxSummaryTokens ?? 4096)),
    maxOverflowRetries: Math.max(0, Math.round(raw.maxOverflowRetries ?? 2)),
    summarizationProvider: raw.summarizationProvider?.trim() ?? '',
    summarizationModel: raw.summarizationModel?.trim() ?? '',
    pricing: [...(raw.pricing ?? []), ...MODEL_PRICING_CATALOG],
    enableCommands: raw.enableCommands ?? true,
  }
}

/** Normalize model IDs by stripping vendor prefixes, date suffixes, and preview tags. */
export function normalizeModelId(model: string): string {
  const trimmed = model.trim().toLowerCase()
  const withoutVendor = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed
  return withoutVendor
    .replace(/[-_](20\d{2}[-_]?\d{2}[-_]?\d{2}|preview|latest|exp|beta)$/i, '')
    .replace(/:.*$/, '')
}

/**
 * Score how specifically `entry` matches `(normProvider, rawModel, normModel)`.
 * Higher score wins; ties preserve declaration order so user overrides always beat built-ins.
 * Returns -1 when the entry does not match.
 */
function scorePricingMatch(
  entry: ModelPricingEntry,
  normProvider: string | undefined,
  rawModel: string,
  normModel: string,
  isUserOverride: boolean,
): number {
  const entryProvider = entry.provider?.trim().toLowerCase()
  if (entryProvider && entryProvider !== normProvider) return -1

  const pattern = entry.model.trim().toLowerCase()
  if (!pattern) return -1

  let modelScore = -1
  if (pattern === rawModel && rawModel.length > 0) {
    modelScore = 4000 + pattern.length
  } else if (pattern === normModel && normModel.length > 0) {
    modelScore = 3000 + pattern.length
  } else if (pattern.endsWith('*') && pattern.length > 1) {
    const prefix = pattern.slice(0, -1)
    if (rawModel.startsWith(prefix) || normModel.startsWith(prefix)) {
      modelScore = 2000 + prefix.length
    }
  } else if (pattern !== '*') {
    if (
      rawModel.startsWith(`${pattern}-`) ||
      rawModel.startsWith(`${pattern}.`) ||
      normModel.startsWith(`${pattern}-`) ||
      normModel.startsWith(`${pattern}.`)
    ) {
      modelScore = 1000 + pattern.length
    }
  } else {
    modelScore = 100
  }

  if (modelScore < 0) return -1
  const overrideBoost = isUserOverride ? 100_000 : 0
  const providerBoost = entryProvider ? 10_000 : 0
  return overrideBoost + providerBoost + modelScore
}

/**
 * Resolve pricing ratios for a `(provider, model)` route.
 * Prioritizes: user overrides > built-ins, provider-specific > global,
 * exact match > wildcard > longest prefix match (so `gpt-5-mini` always beats `gpt-5`).
 */
export function resolvePricingRatios(
  provider: string | undefined,
  model: string | undefined,
  catalog: readonly ModelPricingEntry[] = MODEL_PRICING_CATALOG,
): PricingRatios {
  const normProvider = provider?.trim().toLowerCase()
  const rawModel = model?.trim().toLowerCase() ?? ''
  const normModel = normalizeModelId(rawModel)

  // Entries prepended ahead of MODEL_PRICING_CATALOG are user overrides.
  const overrideCount = Math.max(0, catalog.length - MODEL_PRICING_CATALOG.length)

  let bestEntry: ModelPricingEntry | undefined
  let bestScore = -1

  for (let i = 0; i < catalog.length; i += 1) {
    const entry = catalog[i]!
    const isUserOverride = catalog !== MODEL_PRICING_CATALOG && i < overrideCount
    const score = scorePricingMatch(entry, normProvider, rawModel, normModel, isUserOverride)
    if (score > bestScore) {
      bestScore = score
      bestEntry = entry
    }
  }

  return toPricingRatios(bestEntry ?? DEFAULT_FALLBACK_PRICING)
}

export function toPricingRatios(entry: ModelPricingEntry): PricingRatios {
  const input = Math.max(0, entry.inputPerMTok)
  const cacheRead = Math.max(1e-9, entry.cacheReadPerMTok)
  const output = Math.max(0, entry.outputPerMTok)
  const cacheWrite = Math.max(0, entry.cacheWritePerMTok ?? input)
  const cacheWriteMultiplier = input > 0 ? cacheWrite / input : 1
  const kOut = output / cacheRead
  const kIn = (input * cacheWriteMultiplier) / cacheRead
  const kRewrite = Math.max(0, kIn - 1)

  return {
    inputPerMTok: input,
    cacheReadPerMTok: entry.cacheReadPerMTok,
    outputPerMTok: output,
    cacheWritePerMTok: cacheWrite,
    cacheWriteMultiplier,
    kOut,
    kIn,
    kRewrite,
    pricingCliffTokens: entry.pricingCliffTokens,
    pricingCliffMultiplier: Math.max(1, entry.pricingCliffMultiplier ?? 2),
  }
}

/** Compute exact USD cost for one billed model call, honoring pricing-cliff tiers. */
export function computeCallCostUsd(usage: UsageSample, pricing: PricingRatios): number {
  const cliffMult =
    pricing.pricingCliffTokens !== undefined &&
    usage.inputTokens > pricing.pricingCliffTokens &&
    pricing.pricingCliffMultiplier > 1
      ? pricing.pricingCliffMultiplier
      : 1

  const baseUsd =
    (usage.uncachedInputTokens * pricing.inputPerMTok +
      usage.cacheReadTokens * pricing.cacheReadPerMTok +
      usage.cacheWriteTokens * pricing.cacheWritePerMTok +
      usage.outputTokens * pricing.outputPerMTok) /
    1_000_000

  return baseUsd * cliffMult
}

/**
 * Compute effective usable window from an advertised model context window.
 * Never exceeds the advertised context window.
 */
export function computeUsableWindow(
  advertisedContextWindow: number | undefined,
  config: Pick<ResolvedPenroConfig, 'defaultUsableWindow' | 'windowReserveTokens'>,
): number {
  if (
    advertisedContextWindow === undefined ||
    !Number.isFinite(advertisedContextWindow) ||
    advertisedContextWindow <= 0
  ) {
    return config.defaultUsableWindow
  }
  const reserve = Math.min(config.windowReserveTokens, Math.floor(advertisedContextWindow / 2))
  return Math.max(1, Math.min(advertisedContextWindow, advertisedContextWindow - reserve))
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}
