/**
 * Cordis configuration schema, defaults, and model pricing catalog.
 */
import z from '@deepseek-ai/schemastery';
import type { ModelPricingEntry, PenroLoopConfig, PricingRatios, ResolvedPenroConfig, UsageSample } from './types.js';
/**
 * Built-in reference pricing catalog (USD per 1M tokens).
 * Used to derive economic cost ratios (`k_out`, `k_in`, `k_rewrite`)
 * and cost-ledger estimates; users can override any route via `config.pricing`.
 */
export declare const MODEL_PRICING_CATALOG: readonly ModelPricingEntry[];
export declare const DEFAULT_FALLBACK_PRICING: ModelPricingEntry;
export declare const PenroLoopConfigSchema: z<PenroLoopConfig>;
export declare function resolvePenroConfig(raw?: PenroLoopConfig): ResolvedPenroConfig;
/** Normalize model IDs by stripping vendor prefixes, date suffixes, and preview tags. */
export declare function normalizeModelId(model: string): string;
/**
 * Resolve pricing ratios for a `(provider, model)` route.
 * Prioritizes: user overrides > built-ins, provider-specific > global,
 * exact match > wildcard > longest prefix match (so `gpt-5-mini` always beats `gpt-5`).
 */
export declare function resolvePricingRatios(provider: string | undefined, model: string | undefined, catalog?: readonly ModelPricingEntry[]): PricingRatios;
export declare function toPricingRatios(entry: ModelPricingEntry): PricingRatios;
/** Compute exact USD cost for one billed model call, honoring pricing-cliff tiers. */
export declare function computeCallCostUsd(usage: UsageSample, pricing: PricingRatios): number;
/**
 * Compute effective usable window from an advertised model context window.
 * Never exceeds the advertised context window.
 */
export declare function computeUsableWindow(advertisedContextWindow: number | undefined, config: Pick<ResolvedPenroConfig, 'defaultUsableWindow' | 'windowReserveTokens'>): number;
//# sourceMappingURL=config.d.ts.map