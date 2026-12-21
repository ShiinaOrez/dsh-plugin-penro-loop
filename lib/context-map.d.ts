/**
 * Transient Phase Map builder & `<penro_notice>` formatter
 * (arXiv:2612.27532, Section 3.3).
 *
 * Appended ONLY to the tail of an ephemeral outgoing LLM request (`RequestUserInput`)
 * so temporary guidance never enters persistent history or invalidates KV prefix cache.
 */
import type { PolicyDecision, PolicyNode } from './types.js';
/**
 * Render the ephemeral `<penro_notice>` phase map when `decision.shouldNotify` is true.
 * Returns `undefined` when no advisory should be emitted.
 */
export declare function renderContextNotice(nodes: readonly PolicyNode[], decision: PolicyDecision): string | undefined;
/**
 * Build a token-budgeted overview of current active groups (`min(900, max(400, round(0.008 * W)))`).
 */
export declare function buildNaturalContextMap(nodes: readonly PolicyNode[], decision: Pick<PolicyDecision, 'usableWindow' | 'protectedTailStartId'>): string;
//# sourceMappingURL=context-map.d.ts.map