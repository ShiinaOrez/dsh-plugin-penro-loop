/**
 * PenroLoopEngine — main Cordis Service (`ctx.compaction` provider) for DSH.
 *
 * Hardened against all adversarial review findings:
 * - Passes `sourceCommandId` into `compactCheckpointSource(compactionId, sourceCommandId)` (V4 replay safe)
 * - Synchronous compaction lock reservation + durable unmatched `compaction/start` check (`session/end-seed` aware)
 * - `lifecycleClosed` guard prevents duplicate `compaction/end` on post-commit metadata/flush errors
 * - Full `ManualCompactionError` phase classification + `ctx.sessions.flush(session)` durability checkpoint
 * - Forced compaction retains final balanced unit, enforces complete `stop` finish & route-priced shrink check,
 *   invokes optional `toolResultPruner` & `compaction/summary-error` recovery waterfall
 * - Retry-safe transient `<penro_notice>` keyed by `(turn, step, contentGeneration)`
 * - Per-turn overflow retry budget (`{ turn, attempts }`)
 * - Actual rendered footer/locator pricing BEFORE committing ingress offload
 * - Serialized per-session metadata mutations (`withSessionLock` / `mutateMeta`) & `session/disposed` eviction
 */
import { randomUUID } from 'node:crypto';
import { Service } from '@deepseek-ai/cordis';
import { brandString } from '@deepseek-ai/dsh-brand';
import { CompactionEngine, ManualCompactionError, compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore, } from '@deepseek-ai/dsh-compaction';
import { BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, createUserMessage, isAgentLoopRequest, } from '@deepseek-ai/dsh-llm';
import { SessionLogOffset, } from '@deepseek-ai/dsh-session';
import { PenroLoopConfigSchema, computeCallCostUsd, computeUsableWindow, resolvePenroConfig, resolvePricingRatios, } from './config.js';
import { PolicyController, SessionEstimators, evaluateIngressOffload, extractReadObservation, } from './policy/index.js';
import { PENRO_DOMAIN_SPEC, } from './archive/domain.js';
import { PenroArchiveStore } from './archive/store.js';
import { estimateTokens } from './archive/line-codec.js';
import { inspectLogLifecycle, parseToolCallArgs, projectSessionSurface, } from './surface/mapper.js';
import { applyPendingSelfElision, commitPenroReplace, } from './surface/commit.js';
import { buildNaturalContextMap, renderContextNotice } from './context-map.js';
import { buildIngressPreviewBody, formatIngressPreviewWithFooter, replaceTextWithPreview, shouldBypassIngressTool, splitTextAndNonTextBlocks, } from './ingress.js';
import { PENRO_SYSTEM_SECTION_NAME, buildSystemPromptText, formatSummaryMessage, } from './prompts.js';
import { TIME_TRAVEL_PURPOSE, assertTimeTravelAuthorized, readSessionLatestSeq, runTimeTravelConsultation, } from './time-travel.js';
import { createPenroContextTool, createPenroTimeTravelTool } from './tools.js';
import { registerPenroCommand } from './commands.js';
const COMPACTION_INSTRUCTION = [
    'You are performing a PENRO LOOP CONTEXT COMPACTION CHECKPOINT.',
    'Condense the earlier conversation into a compact effective-state summary so the agent can seamlessly continue.',
    'Preserve: key decisions, exact numbers/definitions/filtering rules, constraints, modified files, unresolved tasks, and failures.',
    'Output ONLY the concise summary text. Do not call any tool.',
].join('\n');
export class PenroLoopEngine extends CompactionEngine {
    static inject = [
        'llm',
        'tokenMeter',
        'sessions',
        'sessionProjections',
        'storageDomain',
        'tools',
        'systemPrompt',
    ];
    static Config = PenroLoopConfigSchema;
    config;
    domain;
    archiveStore;
    sessionStates = new Map();
    activeCompactions = new Set();
    overflowRetries = new WeakMap();
    injectedRequests = new WeakSet();
    constructor(ctx, rawConfig = {}) {
        super(ctx);
        this.config = resolvePenroConfig(rawConfig);
    }
    async [Service.init]() {
        this.domain = await this.ctx.storageDomain.open(PENRO_DOMAIN_SPEC);
        this.archiveStore = new PenroArchiveStore(this.domain);
        this.ctx.effect(() => {
            const domain = this.domain;
            const store = this.archiveStore;
            return async () => {
                if (store)
                    await store.drainAll();
                this.sessionStates.clear();
                if (domain)
                    await domain.close();
            };
        }, 'penro-loop storage domain');
        this._registerSystemPrompt();
        this._registerTools();
        this._registerCommand();
        this._registerLogUploadExclusions();
        this._registerSessionHooks();
        if (this.config.enableTransientNotice) {
            this._registerLlmStreamTransientHook();
        }
        if (this.config.enableIngressOffload) {
            this._registerIngressOffloadHooks();
        }
    }
    /** Public read-only accessor for the session-isolated Penro archive store. */
    getArchiveStore() {
        return this.getStore();
    }
    getStore() {
        if (!this.archiveStore) {
            throw new Error('PenroLoopEngine storage domain is not initialized.');
        }
        return this.archiveStore;
    }
    getOrCreateSessionState(session) {
        const sid = String(session.id);
        const existing = this.sessionStates.get(sid);
        if (existing)
            return existing;
        const store = this.getStore();
        const meta = store.getOrCreateMeta(session.id);
        const preset = meta.presetOverride ?? this.config.preset;
        const lambda = preset === 'paper-v1' ? 1 : (meta.lambdaOverride ?? this.config.configuredLambda);
        const hysteresis = preset === 'paper-v1' ? 2.0 : this.config.configuredHysteresis;
        let controller;
        if (meta.policy) {
            const est = SessionEstimators.fromSnapshot(meta.policy.estimators);
            if (est.getPreset() !== preset) {
                est.resetForPreset(preset);
                controller = new PolicyController(est, lambda, hysteresis);
            }
            else {
                controller = PolicyController.fromSnapshot(meta.policy, est, lambda, hysteresis);
            }
        }
        else {
            const est = new SessionEstimators(preset);
            controller = new PolicyController(est, lambda, hysteresis);
        }
        const knownSpillLocators = new Set();
        for (const offload of Object.values(meta.offloads)) {
            if (offload.spillLocator)
                knownSpillLocators.add(offload.spillLocator);
        }
        const state = {
            controller,
            lastTurnNumber: meta.lastTurnNumber,
            knownSpillLocators,
        };
        this.sessionStates.set(sid, state);
        return state;
    }
    async resolveRouteInfo(session, override) {
        const headerCfg = session.requestHeader()?.config;
        const reqCtx = session.requestContext();
        // Explicit incoming modelSelection / override takes precedence over stale previous header!
        const provider = override?.provider ?? headerCfg?.provider ?? reqCtx?.provider;
        const model = override?.model ?? headerCfg?.model ?? reqCtx?.model;
        const pricing = resolvePricingRatios(provider, model, this.config.pricing);
        let advertisedWindow;
        if (provider && model) {
            try {
                const info = await this.ctx.llm.resolveModelInfo(provider, model);
                advertisedWindow = info?.context?.contextWindow;
            }
            catch {
                // Fall back to logged context window
            }
        }
        advertisedWindow ??=
            reqCtx?.contextWindow ?? this.ctx.tokenMeter.contextPressure(session).contextWindow;
        const usableWindow = computeUsableWindow(advertisedWindow, this.config);
        return { provider, model, pricing, usableWindow };
    }
    // ── System Prompt Registration ───────────────────────────────────────────
    _hasDirectPenroContext(scope) {
        try {
            const defs = this.ctx.tools.getAll(scope);
            return defs.some(t => t.name === 'penro_context');
        }
        catch {
            return true;
        }
    }
    _buildProposedHeader(session, scope, modelSelection) {
        const existing = session.requestHeader();
        let liveTools;
        try {
            const defs = this.ctx.tools.getAll(scope);
            if (defs.length > 0) {
                liveTools = defs.map(d => ({
                    name: d.name,
                    description: d.description,
                    parameters: d.parameters,
                }));
            }
        }
        catch {
            liveTools = existing?.tools;
        }
        const provider = modelSelection?.provider ?? existing?.config.provider;
        const model = modelSelection?.model ?? existing?.config.model;
        if (!provider || !model)
            return existing;
        return {
            config: {
                ...(existing?.config ?? {}),
                provider,
                model,
            },
            ...(existing?.adapterDefaults ? { adapterDefaults: existing.adapterDefaults } : {}),
            ...(liveTools ? { tools: liveTools } : {}),
        };
    }
    _registerSystemPrompt() {
        this.ctx.systemPrompt.section({
            name: PENRO_SYSTEM_SECTION_NAME,
            order: 260,
            text: assembleCtx => {
                const session = assembleCtx.session;
                const sessionPreset = session
                    ? (this.sessionStates.get(String(session.id))?.controller.estimators.getPreset() ??
                        this.archiveStore?.getExistingMeta(session.id)?.presetOverride ??
                        this.config.preset)
                    : this.config.preset;
                const fidelity = sessionPreset === 'paper-v1' ? false : this.config.configuredFidelityContract;
                const allowReplace = this._hasDirectPenroContext(assembleCtx.scope);
                return buildSystemPromptText({
                    fidelityContract: fidelity,
                    enableTimeTravel: this.config.enableTimeTravel,
                    allowReplace,
                });
            },
            interpolate: false,
            retirement: 'Penro Loop context self-management instructions no longer apply.',
        });
    }
    // ── Tools Registration ───────────────────────────────────────────────────
    _registerTools() {
        const handlers = {
            getPreset: (session) => this.getOrCreateSessionState(session).controller.estimators.getPreset(),
            executeFind: async (session, queries) => {
                const store = this.getStore();
                const projection = await projectSessionSurface({
                    session,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                });
                if (projection.metaDirty) {
                    await store.mutateMeta(session.id, cur => ({
                        meta: {
                            ...cur,
                            nextNodeId: Math.max(cur.nextNodeId, projection.meta.nextNodeId),
                            seqToNodeId: { ...cur.seqToNodeId, ...projection.meta.seqToNodeId },
                        },
                        result: undefined,
                    }));
                }
                const state = this.getOrCreateSessionState(session);
                const preset = state.controller.estimators.getPreset();
                const tail = projection.nodes.at(-1);
                const selfId = tail && !tail.complete ? tail.id : null;
                const complete = projection.nodes.filter(n => n.complete && n.kind !== 'receipt');
                const hits = complete.filter(node => queries.some(q => node.visibleText.includes(q)));
                if (hits.length > 20 && preset === 'paper-v1') {
                    throw new Error(`${hits.length} matches; refine the query to at most 20 current nodes.`);
                }
                const truncated = hits.length > 20;
                const shown = hits.slice(0, 20).map(node => {
                    const clean = node.visibleText.replace(/\s+/g, ' ').trim();
                    return {
                        id: node.id,
                        tokens: node.tokens,
                        head: clean.slice(0, 40),
                        tail: clean.length > 40 ? clean.slice(-40) : clean,
                    };
                });
                return { selfId, matches: shown, totalMatches: hits.length, truncated };
            },
            executeReplace: async (session, changes, callId, options) => {
                const store = this.getStore();
                const state = this.getOrCreateSessionState(session);
                const projection = await projectSessionSurface({
                    session,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                });
                if (projection.metaDirty) {
                    await store.mutateMeta(session.id, cur => ({
                        meta: {
                            ...cur,
                            nextNodeId: Math.max(cur.nextNodeId, projection.meta.nextNodeId),
                            seqToNodeId: { ...cur.seqToNodeId, ...projection.meta.seqToNodeId },
                        },
                        result: undefined,
                    }));
                }
                const preset = state.controller.estimators.getPreset();
                const outcome = await commitPenroReplace({
                    session,
                    projection,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                    preset,
                    changes,
                    activeCallId: callId,
                    isNestedPtcCall: options.isNestedPtcCall,
                    signal: options.signal,
                });
                state.controller.estimators.recordCompactionOutcome({
                    kind: outcome.kind,
                    removedRawTokens: outcome.removedRawTokens,
                    removedSummaryTokens: outcome.removedSummaryTokens,
                    summaryTokens: outcome.newSummaryTokens,
                    outputTokens: state.latestUsage?.outputTokens,
                    includedCompletedTurn: outcome.includedCompletedTurn,
                });
                state.controller.onCompacted({
                    clearedDone: outcome.includedCompletedTurn,
                    clearedActive: outcome.includedActiveTurn,
                    clearedFold: outcome.includedSummaryFold,
                    usedIntraTurnSplit: outcome.includedActiveTurn,
                });
                state.pendingNotice = undefined;
                state.pendingDecision = undefined;
                try {
                    await store.persistPolicySnapshot(session.id, state.controller.toSnapshot());
                }
                catch (err) {
                    this.ctx.logger.warn(`penro-loop: post-commit policy snapshot save failed: ${String(err)}`);
                }
                return {
                    editId: outcome.editId,
                    receipt: outcome.receipt,
                    createdNodeIds: outcome.createdNodeIds,
                };
            },
            executeRead: async (session, params) => {
                const store = this.getStore();
                const state = this.getOrCreateSessionState(session);
                const route = await this.resolveRouteInfo(session);
                const currentTokens = this.ctx.tokenMeter.measure(session).totalTokens;
                const headroomCap = Math.max(512, Math.floor((route.usableWindow - currentTokens) * 0.5));
                const effectiveMaxTokens = Math.min(this.config.maxRecallTokens, headroomCap);
                // Reserve 56 tokens for the rendered `[Penro Archive Read: ...]` tool header so total
                // tool-result tokens strictly respect `effectiveMaxTokens` for both CJK and ASCII!
                const bodyTokenBudget = Math.max(64, effectiveMaxTokens - 56);
                const res = store.readArchive({
                    sessionId: session.id,
                    target: params.target,
                    startLine: params.startLine,
                    endLine: params.endLine,
                    maxLines: params.maxLines,
                    maxTokens: bodyTokenBudget,
                    charOffset: params.charOffset,
                });
                if (!res.outOfRange) {
                    if (res.target.startsWith('tool-out/')) {
                        const offloadId = res.target.slice('tool-out/'.length);
                        state.controller.estimators.recordOffloadReread(offloadId);
                        await store.persistPolicySnapshot(session.id, state.controller.toSnapshot());
                    }
                    else {
                        state.controller.estimators.recordArchiveMiss();
                        const policySnap = state.controller.toSnapshot();
                        await store.mutateMeta(session.id, meta => ({
                            meta: {
                                ...meta,
                                ledger: {
                                    ...meta.ledger,
                                    archiveRecalls: meta.ledger.archiveRecalls + 1,
                                },
                                policy: policySnap,
                            },
                            result: undefined,
                        }));
                    }
                }
                return res;
            },
            executeTimeTravelList: async (session, targetSessionId) => {
                const callerId = String(session.id);
                const sid = targetSessionId?.trim() || callerId;
                // Enforce authorization BEFORE touching target metadata or reading cold session!
                await assertTimeTravelAuthorized({
                    callerSessionId: callerId,
                    targetSessionId: sid,
                    config: this.config,
                });
                const store = this.getStore();
                const meta = store.getOrCreateMeta(sid);
                const latestSeq = await readSessionLatestSeq({
                    ctx: this.ctx,
                    liveSession: session,
                    targetSessionId: sid,
                });
                return {
                    sessionId: sid,
                    latestSeq,
                    checkpoints: meta.checkpoints,
                };
            },
            executeTimeTravelConsult: async (session, params, signal) => {
                const route = await this.resolveRouteInfo(session);
                const res = await runTimeTravelConsultation({
                    ctx: this.ctx,
                    archiveStore: this.getStore(),
                    liveSession: session,
                    config: this.config,
                    targetSessionId: params.targetSessionId,
                    checkpointId: params.checkpointId,
                    cursorSeq: params.cursorSeq,
                    question: params.question,
                    fallbackProvider: route.provider,
                    fallbackModel: route.model,
                    maxTokens: this.config.maxSummaryTokens,
                    signal,
                });
                return {
                    sessionId: res.sessionId,
                    cursorSeq: res.cursorSeq,
                    checkpointId: res.checkpointId,
                    answer: res.answer,
                    cacheHitRatio: res.cacheHitRatio,
                    inputTokens: res.usage?.inputTokens,
                    outputTokens: res.usage?.outputTokens,
                };
            },
        };
        this.ctx.tools.register(createPenroContextTool(handlers));
        if (this.config.enableTimeTravel) {
            this.ctx.tools.register(createPenroTimeTravelTool(handlers));
        }
    }
    // ── Human `/penro` Command ───────────────────────────────────────────────
    _registerCommand() {
        if (!this.config.enableCommands)
            return;
        registerPenroCommand(this.ctx, {
            formatStatus: async (session) => {
                const store = this.getStore();
                await store.drainSession(session.id);
                const state = this.getOrCreateSessionState(session);
                const projection = await projectSessionSurface({
                    session,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                });
                const route = await this.resolveRouteInfo(session);
                const est = state.controller.estimators;
                const meta = store.getOrCreateMeta(session.id);
                const l = meta.ledger;
                const totalInput = l.totalUncachedInputTokens + l.totalCacheReadTokens + l.totalCacheWriteTokens;
                const cacheRate = totalInput > 0 ? ((l.totalCacheReadTokens / totalInput) * 100).toFixed(1) : '0.0';
                return [
                    `Penro Loop Status (${session.id})`,
                    `  Preset: ${est.getPreset()} | lambda: ${state.controller.getLambda()}x | hysteresis: ${state.controller.getActiveWorkHysteresis()}x`,
                    `  Active Context: ~${projection.totalTokens} / ${route.usableWindow} usable tokens (${projection.nodes.length} groups; surface=${projection.surfaceNodeTokens})`,
                    `  Estimators: tau=${est.tau.toFixed(1)} (base=${est.baseTau.toFixed(1)}), q_reread=${(est.getOffloadRereadProb() * 100).toFixed(1)}%, sumRatio=${(est.ewmaSummaryRatio * 100).toFixed(1)}%, foldRatio=${(est.ewmaFoldRatio * 100).toFixed(1)}%`,
                    `  Pricing Ratios: k_out=${route.pricing.kOut.toFixed(1)}, k_in=${route.pricing.kIn.toFixed(1)}, k_rewrite=${route.pricing.kRewrite.toFixed(1)} (${route.model ?? 'default'})`,
                    `  Activity: ${l.calls} calls | cache hit ${cacheRate}% | est. cost $${l.estimatedCostUsd.toFixed(4)}`,
                    `  Context Edits: ${l.editsCompleted} (${l.summariesCreated} summaries, ${l.foldsCompleted} folds, ${l.deletionsCompleted} deletes) | advisories: ${l.advisoriesEmitted}`,
                    `  Archive & Time Travel: ${l.offloadsCompleted} offloads (~${l.offloadTokensSaved} tok saved) | ${l.archiveRecalls} recalls | ${l.timeTravelQueries} time-travel queries | ${meta.checkpoints.length} checkpoints`,
                ].join('\n');
            },
            formatContextMap: async (session) => {
                const store = this.getStore();
                const state = this.getOrCreateSessionState(session);
                const projection = await projectSessionSurface({
                    session,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                });
                const route = await this.resolveRouteInfo(session);
                // Pure side-effect-free preview (never mutates live controller or estimators!)
                const decision = state.controller.preview({
                    nodes: projection.nodes,
                    latestTokens: projection.totalTokens,
                    usableWindow: route.usableWindow,
                    pricing: route.pricing,
                });
                return [
                    `Penro Context Map (~${projection.totalTokens} / ${route.usableWindow} tokens):`,
                    buildNaturalContextMap(projection.nodes, decision),
                ].join('\n');
            },
            setSessionPreset: async (session, preset) => {
                const store = this.getStore();
                const state = this.getOrCreateSessionState(session);
                const metaBefore = store.getOrCreateMeta(session.id);
                const lambda = preset === 'paper-v1' ? 1 : (metaBefore.lambdaOverride ?? this.config.configuredLambda);
                const hyst = preset === 'paper-v1' ? 2.0 : this.config.configuredHysteresis;
                // Rebuild controller cleanly so rent, cooldown, and latches reset consistently
                const freshEst = new SessionEstimators(preset);
                state.controller = new PolicyController(freshEst, lambda, hyst);
                state.pendingNotice = undefined;
                state.pendingDecision = undefined;
                const snap = state.controller.toSnapshot();
                await store.mutateMeta(session.id, meta => ({
                    meta: {
                        ...meta,
                        presetOverride: preset,
                        policy: snap,
                    },
                    result: undefined,
                }));
                return `Switched Penro Loop preset to "${preset}" (controller & learned estimators reset; archive and history preserved).`;
            },
            setSessionLambda: async (session, lambda) => {
                const store = this.getStore();
                const state = this.getOrCreateSessionState(session);
                if (state.controller.estimators.getPreset() === 'paper-v1') {
                    return 'Preset is currently "paper-v1" (frozen lambda=1). Switch to "latest" or "experimental" first.';
                }
                state.controller.setTuning(lambda, state.controller.getActiveWorkHysteresis());
                const snap = state.controller.toSnapshot();
                await store.mutateMeta(session.id, meta => ({
                    meta: {
                        ...meta,
                        lambdaOverride: lambda,
                        policy: snap,
                    },
                    result: undefined,
                }));
                return `Set Penro Loop advisory conservatism multiplier lambda=${lambda}x for this session.`;
            },
            formatHistory: async (session) => {
                const store = this.getStore();
                const meta = store.getOrCreateMeta(session.id);
                const latestSeq = Math.max(0, Number(session.seq) - 1);
                if (meta.checkpoints.length === 0) {
                    return `No Penro checkpoints yet (latest log seq=${latestSeq}). You can still run /penro timetravel <seq> <question>.`;
                }
                const rows = meta.checkpoints.map(cp => `${cp.checkpointId}  seq=${cp.cursorSeq}  [${cp.kind}]  ~${cp.activeTokensBefore}->${cp.activeTokensAfter} tok  ${cp.label}`);
                return [`Penro Version Checkpoints (latest log seq=${latestSeq}):`, ...rows].join('\n');
            },
            runCommandTimeTravel: async (session, ref, question, signal) => {
                const route = await this.resolveRouteInfo(session);
                const isCheckpoint = /^v\d{6,}$/.test(ref);
                const cursorSeq = isCheckpoint ? undefined : Number(ref);
                if (!isCheckpoint && (!Number.isSafeInteger(cursorSeq) || cursorSeq < 0)) {
                    throw new Error(`Invalid checkpoint or seq "${ref}". Use v000001 or a non-negative integer seq.`);
                }
                const res = await runTimeTravelConsultation({
                    ctx: this.ctx,
                    archiveStore: this.getStore(),
                    liveSession: session,
                    config: this.config,
                    checkpointId: isCheckpoint ? ref : undefined,
                    cursorSeq,
                    question,
                    fallbackProvider: route.provider,
                    fallbackModel: route.model,
                    maxTokens: this.config.maxSummaryTokens,
                    signal,
                });
                const cacheStr = res.cacheHitRatio !== undefined
                    ? ` | cache hit ${(res.cacheHitRatio * 100).toFixed(0)}%`
                    : '';
                return `[Time Travel @ ${res.checkpointId ?? `seq ${res.cursorSeq}`}${cacheStr}]\n${res.answer}`;
            },
        });
    }
    // ── Log Upload Exclusions ────────────────────────────────────────────────
    _registerLogUploadExclusions() {
        const logService = this.ctx.get('sessionLogDeepSeek');
        if (!logService)
            return;
        const dispose = logService.registerExclusion(req => req.purpose === TIME_TRAVEL_PURPOSE);
        this.ctx.effect(() => dispose, 'penro-loop log upload exclusion');
    }
    // ── Session Lifecycle, Pre-Step Advisory, Overflow Recovery & Telemetry ──
    _registerSessionHooks() {
        // Evict disposed sessions to prevent memory leaks
        this.ctx.on('session/disposed', (session) => {
            const sid = String(session.id);
            this.sessionStates.delete(sid);
            this.activeCompactions.delete(sid);
        });
        // Observe durable events for usage telemetry, notice retirement, & read-target learning
        this.ctx.on('session/event', (session, event) => {
            if (!this.archiveStore)
                return;
            const state = this.getOrCreateSessionState(session);
            if (event.type === 'assistant/message') {
                // Step succeeded: retire transient notice so next step starts clean
                state.pendingNotice = undefined;
                const usage = event.data.usage;
                if (usage) {
                    void this._recordUsage(session, state, usage);
                }
                return;
            }
            if (event.type === 'step/start') {
                state.activeStep = { turn: event.data.turn, step: event.data.step };
                return;
            }
            if (event.type === 'step/end' || event.type === 'turn/end') {
                state.pendingNotice = undefined;
                state.activeStep = undefined;
                return;
            }
            if (event.type === 'tool/result') {
                void this._observeToolResultReadTargets(session, state, event);
            }
        });
        // Pre-step: commit durable pending self-elision, evaluate economic advisory
        this.ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal, modelSelection }, next) => {
            if (signal.aborted)
                return next();
            const session = agent.session;
            const store = this.getStore();
            const state = this.getOrCreateSessionState(session);
            // Reset active-turn rent & latches on new user turn (persisting lastTurnNumber across restores)
            if (state.lastTurnNumber !== undefined && turn !== state.lastTurnNumber) {
                state.controller.onUserTurn();
            }
            state.lastTurnNumber = turn;
            // Step A: Reconcile any durable pending self-elision (`<penro_receipt>` or `<penro_correction>`)
            const currentMeta = store.getOrCreateMeta(session.id);
            if (currentMeta.pendingSelfElision?.status === 'pending') {
                const preProjection = await projectSessionSurface({
                    session,
                    tokenMeter: this.ctx.tokenMeter,
                    archiveStore: store,
                });
                try {
                    await applyPendingSelfElision({
                        session,
                        archiveStore: store,
                        heuristicTokensBySeq: preProjection.heuristicTokensBySeq,
                    });
                }
                catch (err) {
                    this.ctx.logger.warn(`penro-loop: deferred self-elision skipped: ${String(err)}`);
                }
            }
            // Step B: Project active surface using PROPOSED request header (including newly registered tool schemas!)
            const proposedHeader = this._buildProposedHeader(session, agent, {
                provider: modelSelection?.provider ?? agent.options.provider,
                model: modelSelection?.model ?? agent.options.model,
            });
            const projection = await projectSessionSurface({
                session,
                tokenMeter: this.ctx.tokenMeter,
                archiveStore: store,
                requestHeader: proposedHeader,
            });
            if (projection.metaDirty) {
                await store.mutateMeta(session.id, cur => ({
                    meta: {
                        ...cur,
                        nextNodeId: Math.max(cur.nextNodeId, projection.meta.nextNodeId),
                        seqToNodeId: { ...cur.seqToNodeId, ...projection.meta.seqToNodeId },
                    },
                    result: undefined,
                }));
            }
            // Price incoming pre-step user messages accurately via tokenMeter.estimateMessage
            const incomingUserNodes = [];
            let incomingUserTokens = 0;
            for (let i = 0; i < messages.length; i += 1) {
                const u = messages[i];
                const uText = u.content
                    .filter(b => b.type === 'text')
                    .map(b => b.text)
                    .join('\n');
                const uTok = this.ctx.tokenMeter.estimateMessage(u);
                incomingUserTokens += uTok;
                const sourceKind = typeof u.source === 'object' && u.source !== null && 'kind' in u.source
                    ? String(u.source.kind)
                    : 'user';
                const isGenuineUser = sourceKind === 'user';
                incomingUserNodes.push({
                    id: `pending_user_${i}`,
                    kind: isGenuineUser ? 'user' : 'work',
                    tokens: uTok,
                    complete: true,
                    cue: uText.slice(0, 56),
                    startSeq: Number.MAX_SAFE_INTEGER,
                    endSeq: Number.MAX_SAFE_INTEGER,
                    surfaceSeqs: [],
                    visibleText: uText,
                    isUserRequest: isGenuineUser,
                });
            }
            const effectiveNodes = incomingUserNodes.length > 0
                ? [...projection.nodes, ...incomingUserNodes]
                : projection.nodes;
            const effectiveTokens = projection.totalTokens + incomingUserTokens;
            const route = await this.resolveRouteInfo(session, {
                provider: modelSelection?.provider ?? agent.options.provider,
                model: modelSelection?.model ?? agent.options.model,
            });
            // Emergency fallback compaction if effective request tokens already reach usableWindow
            if (this.config.autoCompactionFallback &&
                effectiveTokens >= route.usableWindow &&
                projection.nodes.length >= 2) {
                try {
                    // Try optional model-free toolResultPruner first if mounted
                    await this._tryToolResultPruner(session);
                    const compacted = await this.compactIfNeeded(agent, 'pressure', signal, { effectiveTokensOverride: effectiveTokens, routeOverride: { provider: route.provider, model: route.model } });
                    if (compacted) {
                        state.pendingNotice = undefined;
                        state.pendingDecision = undefined;
                        return next();
                    }
                }
                catch (err) {
                    this.ctx.logger.warn(`penro-loop: emergency pressure fallback failed: ${String(err)}`);
                }
            }
            const decision = state.controller.decide({
                nodes: effectiveNodes,
                latestTokens: effectiveTokens,
                usableWindow: route.usableWindow,
                pricing: route.pricing,
                advanceStep: true,
            });
            state.pendingDecision = decision;
            state.activeStep = { turn, step };
            const allowDirectReplace = this._hasDirectPenroContext(agent);
            const renderedNotice = this.config.enableTransientNotice && allowDirectReplace
                ? renderContextNotice(projection.nodes, decision)
                : undefined;
            state.pendingNotice = renderedNotice
                ? {
                    turn,
                    step,
                    contentGeneration: session.surface.contentGeneration,
                    text: renderedNotice,
                }
                : undefined;
            const policySnap = state.controller.toSnapshot();
            await store.mutateMeta(session.id, meta => ({
                meta: {
                    ...meta,
                    lastTurnNumber: turn,
                    ledger: {
                        ...meta.ledger,
                        advisoriesEmitted: meta.ledger.advisoriesEmitted + (renderedNotice ? 1 : 0),
                    },
                    policy: policySnap,
                },
                result: undefined,
            }));
            return next();
        });
        // Overflow recovery fallback with per-turn retry budget
        if (this.config.autoCompactionFallback) {
            this.ctx.on('agent/request-error', async ({ agent, turn, failure, signal }, next) => {
                if (signal.aborted || failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE) {
                    return next();
                }
                const tracker = this.overflowRetries.get(agent);
                const attempts = tracker && tracker.turn === turn ? tracker.attempts : 0;
                if (attempts >= this.config.maxOverflowRetries) {
                    return next();
                }
                try {
                    await this._tryToolResultPruner(agent.session);
                    const result = await this.compactIfNeeded(agent, 'context-overflow', signal);
                    if (result !== null) {
                        this.overflowRetries.set(agent, { turn, attempts: attempts + 1 });
                        const state = this.sessionStates.get(String(agent.session.id));
                        if (state)
                            state.pendingNotice = undefined;
                        this.ctx.logger.info(`penro-loop: recovered from context-overflow by compacting ${result.shadowedSeqs.length} surface nodes (~${result.shadowedTokenCount} tokens)`);
                        return { kind: 'retry' };
                    }
                }
                catch (err) {
                    this.ctx.logger.warn(`penro-loop: overflow compaction recovery failed: ${String(err)}`);
                }
                return next();
            });
        }
    }
    // ── Transient Phase Map Injection (`llm/stream`) ─────────────────────────
    /**
     * Append the ephemeral `<penro_notice>` phase map as a trailing `RequestUserInput`
     * on the outgoing LLM request without persisting it into the session log.
     *
     * Retains the notice across same-step retries (matching `contentGeneration`),
     * and clears it only upon `assistant/message` commit, `step/end`, or compaction.
     * Registered WITHOUT `{ prepend: true }` so `session-title` observes the original request first.
     */
    _registerLlmStreamTransientHook() {
        const engine = this;
        this.ctx.on('llm/stream', function (options, next) {
            if (engine.injectedRequests.has(options) ||
                !isAgentLoopRequest(options) ||
                !options.sessionId) {
                return next();
            }
            const sid = String(options.sessionId);
            const state = engine.sessionStates.get(sid);
            const pending = state?.pendingNotice;
            if (!pending)
                return next();
            if (state.activeStep &&
                (state.activeStep.turn !== pending.turn || state.activeStep.step !== pending.step)) {
                state.pendingNotice = undefined;
                return next();
            }
            const liveSession = engine.ctx.sessions.get(options.sessionId);
            if (liveSession && liveSession.surface.contentGeneration !== pending.contentGeneration) {
                // Surface changed (e.g. emergency compaction ran); discard stale map
                state.pendingNotice = undefined;
                return next();
            }
            const transientMsg = {
                role: 'user',
                content: [{ type: 'text', text: pending.text }],
            };
            const augmented = {
                ...options,
                messages: [...options.messages, transientMsg],
            };
            engine.injectedRequests.add(augmented);
            return this.stream(augmented);
        });
    }
    // ── Economic Tool-Output Ingress Offloading ──────────────────────────────
    _registerIngressOffloadHooks() {
        const maybeOffloadContent = async (exec, content, toolName, callId, isError, label) => {
            if (shouldBypassIngressTool(toolName, exec.arguments))
                return undefined;
            const session = exec.agent?.session;
            if (!session)
                return undefined;
            const { joinedText, nonTextBlocks, textBlockCount } = splitTextAndNonTextBlocks(content);
            if (textBlockCount === 0 || !joinedText)
                return undefined;
            const state = this.getOrCreateSessionState(session);
            const route = await this.resolveRouteInfo(session, exec.agent?.options);
            const fullTokens = estimateTokens(joinedText);
            const previewBuilt = buildIngressPreviewBody(joinedText);
            const currentInputTokens = this.ctx.tokenMeter.contextPressure(session).pressureTokens ??
                this.ctx.tokenMeter.measure(session).totalTokens;
            const normTool = toolName.trim().toLowerCase();
            const isReadTool = normTool === 'read' || normTool === 'read_file';
            // Quick cheap pre-check using body alone to avoid unnecessary spillStore writes on tiny outputs
            const preCheck = evaluateIngressOffload({
                fullTokens,
                previewTokens: previewBuilt.previewBodyTokens + 30,
                previewBodyTokens: previewBuilt.previewBodyTokens,
                currentInputTokens,
                pricing: route.pricing,
                estimators: state.controller.estimators,
                isError,
                isReadTool,
                rawChars: joinedText.length,
            });
            if (!preCheck.shouldOffload)
                return undefined;
            const store = this.getStore();
            // Reserve unique offload handle atomically under session lock before rendering footer
            const offloadId = await store.allocateOffloadId(session.id, previewBuilt.format);
            let spillRef;
            const spillStore = this.ctx.get('spillStore');
            if (spillStore) {
                try {
                    const ext = previewBuilt.format === 'json'
                        ? 'json'
                        : previewBuilt.format === 'ndjson'
                            ? 'jsonl'
                            : 'txt';
                    spillRef = await spillStore.saveText({
                        owner: { sessionId: session.id },
                        source: { kind: 'tool', toolName, callId: exec.callId, label },
                        suggestedName: `${toolName}.${ext}`,
                        content: joinedText,
                    });
                }
                catch (err) {
                    this.ctx.logger.warn(`penro-loop: spillStore.saveText failed (${String(err)}); using storageDomain archive only`);
                }
            }
            // Render ACTUAL complete preview including real footer + spillRef locator, and measure exact tokens!
            let previewText = formatIngressPreviewWithFooter({
                previewBody: previewBuilt.previewBody,
                fullTokens,
                offloadId,
                spillRef,
            });
            let actualPreviewTokens = estimateTokens(previewText);
            // If a huge spillRef locator inflated the footer past half-size, fall back to compact archive-only footer
            let finalCheck = evaluateIngressOffload({
                fullTokens,
                previewTokens: actualPreviewTokens,
                previewBodyTokens: previewBuilt.previewBodyTokens,
                currentInputTokens,
                pricing: route.pricing,
                estimators: state.controller.estimators,
                isError,
                isReadTool,
                rawChars: joinedText.length,
            });
            if (!finalCheck.shouldOffload && spillRef !== undefined) {
                previewText = formatIngressPreviewWithFooter({
                    previewBody: previewBuilt.previewBody,
                    fullTokens,
                    offloadId,
                });
                actualPreviewTokens = estimateTokens(previewText);
                finalCheck = evaluateIngressOffload({
                    fullTokens,
                    previewTokens: actualPreviewTokens,
                    previewBodyTokens: previewBuilt.previewBodyTokens,
                    currentInputTokens,
                    pricing: route.pricing,
                    estimators: state.controller.estimators,
                    isError,
                    isReadTool,
                    rawChars: joinedText.length,
                });
            }
            if (!finalCheck.shouldOffload)
                return undefined;
            if (spillRef)
                state.knownSpillLocators.add(String(spillRef.locator));
            const record = await store.commitOffload({
                sessionId: session.id,
                offloadId,
                toolName,
                callId,
                format: previewBuilt.format,
                fullText: joinedText,
                fullTokens,
                previewTokens: actualPreviewTokens,
                createdAtLogSeq: Number(session.seq),
                spillLocator: spillRef ? String(spillRef.locator) : undefined,
                retrievalHint: spillRef?.retrievalHint,
            });
            const targetPaths = [
                `tool-out/${record.offloadId}`,
                ...(spillRef ? [String(spillRef.locator)] : []),
            ];
            state.controller.estimators.registerOffload(record.offloadId, targetPaths);
            await store.persistPolicySnapshot(session.id, state.controller.toSnapshot());
            return replaceTextWithPreview(previewText, nonTextBlocks, content);
        };
        this.ctx.on('tools/post-execute', async (exec, result, next) => {
            const decision = await next();
            if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value'))
                return decision;
            const content = decision.content ?? result.content;
            const offloaded = await maybeOffloadContent(exec, content, exec.name, String(exec.callId), result.isError, exec.parent === undefined ? 'result' : 'dispatch');
            if (!offloaded)
                return decision;
            return {
                kind: 'accept',
                content: offloaded,
                ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
            };
        }, { prepend: true });
        const ptcEvents = this.ctx;
        ptcEvents.on('tools/ptc-dispatch-log', async (dispatch, next) => {
            const content = await next();
            return ((await maybeOffloadContent(dispatch.exec, content, dispatch.name, String(dispatch.subCallId), false, 'dispatch')) ?? content);
        }, { prepend: true });
    }
    // ── Usage & Read-Target Learning Helpers ─────────────────────────────────
    async _recordUsage(session, state, usage) {
        const uncached = Math.max(0, usage.inputTokens ?? 0);
        const cached = Math.max(0, usage.cacheReadTokens ?? 0);
        const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
        const output = Math.max(0, usage.outputTokens ?? 0);
        const totalIn = uncached + cached + cacheWrite;
        const sample = {
            inputTokens: totalIn,
            uncachedInputTokens: uncached,
            cacheReadTokens: cached,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
        };
        state.latestUsage = sample;
        state.controller.onModelResponseTokens(totalIn);
        // Enter session lock SYNCHRONOUSLY before awaiting route resolution so `drainSession()`/`drainAll()`
        // ALWAYS waits for pending usage accounting even when route lookup is delayed!
        try {
            await this.getStore().withSessionLock(session.id, async () => {
                const route = await this.resolveRouteInfo(session);
                const callCostUsd = computeCallCostUsd(sample, route.pricing);
                const policySnap = state.controller.toSnapshot();
                const meta = this.getStore().getOrCreateMeta(session.id);
                await this.getStore().saveMeta({
                    ...meta,
                    ledger: {
                        ...meta.ledger,
                        calls: meta.ledger.calls + 1,
                        totalUncachedInputTokens: meta.ledger.totalUncachedInputTokens + uncached,
                        totalCacheReadTokens: meta.ledger.totalCacheReadTokens + cached,
                        totalCacheWriteTokens: meta.ledger.totalCacheWriteTokens + cacheWrite,
                        totalOutputTokens: meta.ledger.totalOutputTokens + output,
                        estimatedCostUsd: meta.ledger.estimatedCostUsd + callCostUsd,
                    },
                    policy: policySnap,
                });
            });
        }
        catch (err) {
            this.ctx.logger.warn(`penro-loop: failed saving usage ledger: ${String(err)}`);
        }
    }
    async _observeToolResultReadTargets(session, state, resultEvent) {
        try {
            const callId = String(resultEvent.data.message.toolCallId);
            const isError = Boolean(resultEvent.data.message.isError);
            const events = await session.readEvents(SessionLogOffset(0));
            let toolName = '';
            let callArgs = {};
            for (let i = events.length - 1; i >= 0; i -= 1) {
                const ev = events[i];
                if (ev.type !== 'assistant/message')
                    continue;
                for (const block of ev.data.message.content) {
                    if (block.type === 'tool-call' && String(block.id) === callId) {
                        toolName = block.name;
                        callArgs = parseToolCallArgs(block.arguments);
                        break;
                    }
                }
                if (toolName)
                    break;
            }
            if (!toolName || toolName === 'penro_context')
                return;
            const obs = extractReadObservation({
                preset: state.controller.estimators.getPreset(),
                toolName,
                args: callArgs,
                isError,
                knownSpillLocators: state.knownSpillLocators,
            });
            let updated = false;
            for (const p of obs.filePaths) {
                state.controller.estimators.recordFileRead(p);
                updated = true;
            }
            if (obs.archiveRecalled) {
                state.controller.estimators.recordArchiveMiss();
                updated = true;
            }
            for (const ref of obs.offloadRefs) {
                if (state.controller.estimators.recordOffloadReread(ref))
                    updated = true;
            }
            if (updated) {
                await this.getStore().persistPolicySnapshot(session.id, state.controller.toSnapshot());
            }
        }
        catch {
            // Non-fatal telemetry observation
        }
    }
    async _tryToolResultPruner(session) {
        const pruner = this.ctx.get('toolResultPruner');
        if (!pruner)
            return;
        try {
            if (typeof pruner.pruneSession === 'function') {
                await pruner.pruneSession(session);
            }
            else if (typeof pruner.prune === 'function') {
                await pruner.prune(session);
            }
        }
        catch {
            // Optional pruner failure is non-fatal
        }
    }
    // ── CompactionEngine Implementation (`/compact` + Overflow Fallback) ─────
    async compactIfNeeded(agent, trigger, signal, internal) {
        const session = agent.session;
        const route = await this.resolveRouteInfo(session, internal?.routeOverride ?? agent.options);
        const measurement = this.ctx.tokenMeter.measure(session);
        const effectiveTokens = internal?.effectiveTokensOverride ?? measurement.totalTokens;
        if (trigger === 'pressure' && effectiveTokens < route.usableWindow * 0.85) {
            return null;
        }
        const retainTokens = trigger === 'context-overflow'
            ? 0
            : Math.max(0, Math.round(route.usableWindow * 0.25));
        const latestGenuineUserIdx = await findLatestGenuineUserSurfaceIndex(session);
        const range = selectBalancedFallbackRange(session, measurement.nodes, retainTokens, trigger === 'context-overflow', latestGenuineUserIdx);
        if (!range)
            return null;
        return this._runCompactionTransaction({
            session,
            start: range.start,
            end: range.end,
            agent,
            owner: 'current-turn',
            signal,
        });
    }
    async compactNow(agent, signal, sourceCommandId) {
        signal.throwIfAborted();
        const sid = String(agent.session.id);
        if (this.activeCompactions.has(sid)) {
            throw new ManualCompactionError('busy', 'A compaction is already running for this session.');
        }
        let maintenanceEntered = false;
        try {
            return await agent.runMaintenance(async (maintenanceSignal) => {
                maintenanceEntered = true;
                const combinedSignal = AbortSignal.any([signal, maintenanceSignal]);
                combinedSignal.throwIfAborted();
                const session = agent.session;
                const measurement = this.ctx.tokenMeter.measure(session);
                // Forced manual compaction retains the latest genuine user request & final balanced unit
                const latestGenuineUserIdx = await findLatestGenuineUserSurfaceIndex(session);
                const range = selectBalancedFallbackRange(session, measurement.nodes, 0, true, latestGenuineUserIdx);
                if (!range)
                    return null;
                let result = null;
                let txErr;
                try {
                    result = await this._runCompactionTransaction({
                        session,
                        start: range.start,
                        end: range.end,
                        agent,
                        owner: null,
                        sourceCommandId,
                        signal: combinedSignal,
                    });
                }
                catch (err) {
                    txErr = err;
                }
                // Explicitly flush DSH session durability checkpoint on BOTH success AND failed attempts
                // (preserving any compaction/start + compaction/end error markers durably!)
                try {
                    await this.ctx.sessions.flush(session);
                }
                catch (flushErr) {
                    if (!txErr) {
                        throw new ManualCompactionError('persistence', flushErr instanceof Error ? flushErr.message : String(flushErr), { cause: flushErr });
                    }
                }
                if (txErr !== undefined)
                    throw txErr;
                return result;
            });
        }
        catch (err) {
            if (signal.aborted) {
                throw signal.reason ?? new ManualCompactionError('cancelled', 'Compaction cancelled.');
            }
            if (err instanceof ManualCompactionError)
                throw err;
            if (!maintenanceEntered) {
                throw new ManualCompactionError('busy', err instanceof Error ? err.message : String(err), { cause: err });
            }
            throw new ManualCompactionError('commit', err instanceof Error ? err.message : String(err), { cause: err });
        }
    }
    async compactRegion(start, end, agent, signal) {
        return this._runCompactionTransaction({
            session: agent.session,
            start,
            end,
            agent,
            owner: 'current-turn',
            signal,
        });
    }
    async _runCompactionTransaction(params) {
        const { session, start, end, agent, owner, sourceCommandId, signal } = params;
        const sid = String(session.id);
        // Reserve exclusion lock SYNCHRONOUSLY before the first `await`!
        if (this.activeCompactions.has(sid)) {
            throw new ManualCompactionError('busy', 'Compaction already active for this session.');
        }
        this.activeCompactions.add(sid);
        try {
            signal?.throwIfAborted();
            // Validate surface span, protected system head, & latest genuine user request UP FRONT!
            const initialSurface = session.surface.nodes;
            const initialStartIdx = initialSurface.indexOf(start);
            const initialEndIdx = initialSurface.indexOf(end);
            if (initialStartIdx < 0 || initialEndIdx < 0 || initialStartIdx > initialEndIdx) {
                throw new Error(`Invalid compaction range ${start}..${end}.`);
            }
            if (initialStartIdx === 0 && session.surface.systemNodes[0]?.seq === start) {
                throw new Error('Cannot compact the protected initial system prompt head.');
            }
            if (!toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
                throw new Error(`Unbalanced compaction range ${start}..${end}.`);
            }
            const latestGenuineUserIdx = await findLatestGenuineUserSurfaceIndex(session);
            if (latestGenuineUserIdx >= initialStartIdx && latestGenuineUserIdx <= initialEndIdx) {
                throw new ManualCompactionError('changed', 'Cannot compact the latest genuine user request.');
            }
            const store = this.getStore();
            const projection = await projectSessionSurface({
                session,
                tokenMeter: this.ctx.tokenMeter,
                archiveStore: store,
            });
            // Check durable unmatched `compaction/start` (respecting `session/end-seed`)
            if (projection.unmatchedCompactionStart) {
                throw new ManualCompactionError('busy', `Durable compaction ${projection.unmatchedCompactionStart.data.compactionId} is still open.`);
            }
            // Check initial turn ownership before calling the summarizer LLM
            signal?.throwIfAborted();
            const freshEvents = await session.readEvents(SessionLogOffset(0));
            const freshLifecycle = inspectLogLifecycle(freshEvents);
            if (freshLifecycle.unmatchedCompactionStart) {
                throw new ManualCompactionError('busy', `Durable compaction ${freshLifecycle.unmatchedCompactionStart.data.compactionId} is still open.`);
            }
            const turnOwner = owner === null ? null : freshLifecycle.openTurn;
            if (owner === 'current-turn' && turnOwner === null) {
                throw new ManualCompactionError('busy', 'compactRegion: no open turn available for automatic compaction.');
            }
            if (owner === null && freshLifecycle.openTurn !== null) {
                throw new ManualCompactionError('busy', 'Session already has an open turn.');
            }
            const preStartSurface = session.surface.nodes;
            const startIdx = preStartSurface.indexOf(start);
            const endIdx = preStartSurface.indexOf(end);
            if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) {
                throw new ManualCompactionError('changed', `Compaction range ${start}..${end} changed before start.`);
            }
            const shadowedSeqs = preStartSurface.slice(startIdx, endIdx + 1);
            const compactionId = brandString(`penro_${randomUUID().slice(0, 12)}`);
            const route = await this.resolveRouteInfo(session, agent.options);
            const provider = this.config.summarizationProvider || route.provider;
            const model = this.config.summarizationModel || route.model;
            if (!provider || !model) {
                throw new ManualCompactionError('summary', 'No provider/model available for compaction summarization.');
            }
            // Helper to bill EVERY summarizer LLM attempt that returned usage (even truncated/empty/non-shrinking!)
            const billCompactionAttemptUsage = async (u) => {
                if (!u)
                    return;
                const uncached = Math.max(0, u.inputTokens ?? 0);
                const cached = Math.max(0, u.cacheReadTokens ?? 0);
                const cacheWrite = Math.max(0, u.cacheWriteTokens ?? 0);
                const output = Math.max(0, u.outputTokens ?? 0);
                const sample = {
                    inputTokens: uncached + cached + cacheWrite,
                    uncachedInputTokens: uncached,
                    cacheReadTokens: cached,
                    cacheWriteTokens: cacheWrite,
                    outputTokens: output,
                };
                const sumPricing = resolvePricingRatios(provider, model, this.config.pricing);
                const callCost = computeCallCostUsd(sample, sumPricing);
                try {
                    await store.mutateMeta(session.id, meta => ({
                        meta: {
                            ...meta,
                            ledger: {
                                ...meta.ledger,
                                calls: meta.ledger.calls + 1,
                                totalUncachedInputTokens: meta.ledger.totalUncachedInputTokens + uncached,
                                totalCacheReadTokens: meta.ledger.totalCacheReadTokens + cached,
                                totalCacheWriteTokens: meta.ledger.totalCacheWriteTokens + cacheWrite,
                                totalOutputTokens: meta.ledger.totalOutputTokens + output,
                                estimatedCostUsd: meta.ledger.estimatedCostUsd + callCost,
                            },
                        },
                        result: undefined,
                    }));
                }
                catch {
                    // Non-fatal billing log hiccup
                }
            };
            // Build and execute summarization with `compaction/summary-error` recovery support
            // NOTE: `compaction/start` is committed ATOMICALLY with `compaction/summary`, `user/message`,
            // and `compaction/end` in one single `session.append([...])` batch below — guaranteeing
            // zero async window where a concurrent `turn/end` can ever cross an open compaction!
            let summaryText = '';
            let rawOutput = [];
            let summaryUsage;
            for (let attempt = 0; attempt < 8; attempt += 1) {
                signal?.throwIfAborted();
                const curEvents = await session.readEvents(SessionLogOffset(0));
                const curBySeq = new Map(curEvents.map(e => [Number(e.seq), e]));
                const replayMessages = [];
                const firstSeq = session.surface.nodes[0];
                if (firstSeq !== undefined && session.surface.systemNodes[0]?.seq === firstSeq) {
                    const headEv = curBySeq.get(Number(firstSeq));
                    if (headEv) {
                        const headMsg = session.deriveEventMessage(headEv);
                        if (headMsg)
                            replayMessages.push(headMsg);
                    }
                }
                for (const seq of shadowedSeqs) {
                    const ev = curBySeq.get(Number(seq));
                    if (!ev)
                        continue;
                    // Projection-aware derivation (e.g. applies image-offload!)
                    const m = session.deriveEventMessage(ev);
                    if (m)
                        replayMessages.push(m);
                }
                replayMessages.push({
                    role: 'user',
                    content: [{ type: 'text', text: COMPACTION_INSTRUCTION }],
                });
                try {
                    const assembler = new BlockAssembler();
                    const headerTools = session.requestHeader()?.tools;
                    for await (const chunk of this.ctx.llm.stream({
                        provider,
                        model,
                        messages: replayMessages,
                        ...(headerTools ? { tools: [...headerTools] } : {}),
                        maxTokens: this.config.maxSummaryTokens,
                        sessionId: session.id,
                        purpose: 'compaction',
                        ...(signal ? { signal } : {}),
                    })) {
                        assembler.push(chunk);
                    }
                    // Bill usage IMMEDIATELY regardless of whether finish is truncated, tool-call, or empty!
                    if (assembler.usage) {
                        await billCompactionAttemptUsage(assembler.usage);
                        summaryUsage = assembler.usage;
                    }
                    if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
                        throw LlmError.fromFailure(assembler.finish.failure);
                    }
                    // Reject truncated (`max-tokens`) or non-text (`tool-calls`) summaries!
                    if (assembler.finish.kind !== 'stop') {
                        throw new ManualCompactionError('summary', `Summarizer did not finish cleanly (finish.kind=${assembler.finish.kind}).`);
                    }
                    rawOutput = assembler.blocks();
                    if (rawOutput.some(b => b.type === 'tool-call')) {
                        throw new ManualCompactionError('summary', 'Summarizer attempted tool calls instead of text summary.');
                    }
                    summaryText = rawOutput
                        .filter(b => b.type === 'text')
                        .map(b => b.text)
                        .join('\n')
                        .trim();
                    if (!summaryText) {
                        throw new ManualCompactionError('summary', 'Summarizer returned empty summary.');
                    }
                    break;
                }
                catch (sumErr) {
                    if (signal?.aborted) {
                        throw signal.reason ?? new ManualCompactionError('cancelled', 'Compaction cancelled.');
                    }
                    // Check selection stability before invoking synchronous `compaction/summary-error` waterfall
                    const surfNow = session.surface.nodes;
                    const sIdx = surfNow.indexOf(start);
                    const eIdx = surfNow.indexOf(end);
                    const selectionStable = sIdx >= 0 &&
                        eIdx >= sIdx &&
                        eIdx - sIdx + 1 === shadowedSeqs.length &&
                        shadowedSeqs.every((seq, idx) => surfNow[sIdx + idx] === seq);
                    const recovered = attempt < 7 &&
                        selectionStable &&
                        this.ctx.waterfall('compaction/summary-error', {
                            session,
                            sourceEventSeqs: [...shadowedSeqs],
                            error: sumErr,
                            ...(signal ? { signal } : {}),
                        }, () => false);
                    if (recovered)
                        continue;
                    if (sumErr instanceof ManualCompactionError)
                        throw sumErr;
                    throw new ManualCompactionError('summary', sumErr instanceof Error ? sumErr.message : String(sumErr), { cause: sumErr });
                }
            }
            signal?.throwIfAborted();
            // Re-measure & verify exact surface span stability right before commit
            const finalMeasurement = this.ctx.tokenMeter.measure(session);
            const finalHeurBySeq = new Map(finalMeasurement.nodes.map(n => [Number(n.seq), n.heuristicTokens]));
            const finalRouteBySeq = new Map(finalMeasurement.nodes.map(n => [Number(n.seq), n.tokens]));
            const currentSurface = session.surface.nodes;
            const curStart = currentSurface.indexOf(start);
            const curEnd = currentSurface.indexOf(end);
            if (curStart < 0 ||
                curEnd < 0 ||
                curEnd - curStart + 1 !== shadowedSeqs.length ||
                shadowedSeqs.some((s, i) => currentSurface[curStart + i] !== s)) {
                throw new ManualCompactionError('changed', 'Selected compaction span changed during summarization.');
            }
            let shadowedTokenCount = 0;
            let shadowedRouteTokenCount = 0;
            for (const seq of shadowedSeqs) {
                shadowedTokenCount += finalHeurBySeq.get(Number(seq)) ?? 0;
                shadowedRouteTokenCount += finalRouteBySeq.get(Number(seq)) ?? 0;
            }
            const shadowedSet = new Set(shadowedSeqs.map(s => Number(s)));
            const shadowedPolicyNodes = projection.nodes.filter(n => n.surfaceSeqs.some(seq => shadowedSet.has(seq)));
            // Dry-run directory & shrink check BEFORE publishing ANY archive chunks/catalogs (fixes P1-I & P1-E!)
            const dryCheck = await store.withSessionLock(session.id, async () => {
                let dryMeta = store.getOrCreateMeta(session.id);
                const alloc = store.allocateNodeId(dryMeta, 'x');
                dryMeta = alloc.meta;
                const dryDir = await store.buildDirectoryAndCatalog({
                    meta: dryMeta,
                    summaryNodeId: alloc.id,
                    replacedNodes: shadowedPolicyNodes,
                    rawJsonByNodeId: projection.rawJsonByNodeId,
                    dryRun: true,
                });
                return { summaryNodeId: alloc.id, dir: dryDir };
            });
            const dryFromId = shadowedPolicyNodes[0]?.id ?? dryCheck.summaryNodeId;
            const dryToId = shadowedPolicyNodes.at(-1)?.id ?? dryCheck.summaryNodeId;
            const dryFormattedSummary = formatSummaryMessage({
                nodeId: dryCheck.summaryNodeId,
                fromId: dryFromId,
                toId: dryToId,
                summaryText,
                directoryBlock: dryCheck.dir.inlineDirectoryBlock || undefined,
            });
            const dryCheckpointMsg = createUserMessage({
                content: [{ type: 'text', text: dryFormattedSummary }],
                source: compactCheckpointSource(compactionId, sourceCommandId),
            });
            const dryCheckpointTokens = this.ctx.tokenMeter.estimateMessage(dryCheckpointMsg);
            // Reject non-shrinking summaries unconditionally (including 0-token tombstone spans!)
            if (dryCheckpointTokens >= shadowedRouteTokenCount) {
                throw new ManualCompactionError('summary', `Compaction summary did not shrink context (~${dryCheckpointTokens} >= ~${shadowedRouteTokenCount} tokens).`);
            }
            const nowIso = new Date().toISOString();
            // Hold the per-session metadata lock continuously across pre-commit lifecycle check,
            // WAL staging, synchronous final validation, atomic 4-event `session.append`, and
            // post-commit metadata promotion so no concurrent projection or mutation can interleave.
            return await store.withSessionLock(session.id, async () => {
                // Check turn ownership & lifecycle BEFORE publishing archive chunks & durable commit intent
                const preCommitEvents = await session.readEvents(SessionLogOffset(0));
                const preCommitLen = preCommitEvents.length;
                const preCommitLifecycle = inspectLogLifecycle(preCommitEvents);
                if (preCommitLifecycle.unmatchedCompactionStart ||
                    preCommitLifecycle.openTurn !== turnOwner) {
                    throw new ManualCompactionError('changed', 'Session turn or compaction lifecycle changed before commit.');
                }
                const preCompactionCursorSeq = Math.max(0, preCommitLen - 1);
                const baseMeta = store.getOrCreateMeta(session.id);
                let summaryNodeId;
                let dir;
                let fromId;
                let toId;
                let formattedSummary;
                let checkpointTokens;
                let stagedArchiveRecords;
                let stagedNextHistoryLine;
                let stagedNextNodeId;
                try {
                    let meta = baseMeta;
                    const alloc = store.allocateNodeId(meta, 'x');
                    meta = alloc.meta;
                    summaryNodeId = alloc.id;
                    dir = await store.buildDirectoryAndCatalog({
                        meta,
                        summaryNodeId,
                        replacedNodes: shadowedPolicyNodes,
                        rawJsonByNodeId: projection.rawJsonByNodeId,
                    });
                    fromId = shadowedPolicyNodes[0]?.id ?? summaryNodeId;
                    toId = shadowedPolicyNodes.at(-1)?.id ?? summaryNodeId;
                    formattedSummary = formatSummaryMessage({
                        nodeId: summaryNodeId,
                        fromId,
                        toId,
                        summaryText,
                        directoryBlock: dir.inlineDirectoryBlock || undefined,
                    });
                    const msgCheck = createUserMessage({
                        content: [{ type: 'text', text: formattedSummary }],
                        source: compactCheckpointSource(compactionId, sourceCommandId),
                    });
                    checkpointTokens = this.ctx.tokenMeter.estimateMessage(msgCheck);
                    const plannedCpId = `v${String(dir.meta.nextCheckpointSeq).padStart(6, '0')}`;
                    stagedArchiveRecords = {};
                    for (const [k, rec] of Object.entries(dir.meta.archiveRecords)) {
                        if (baseMeta.archiveRecords[k] !== rec) {
                            stagedArchiveRecords[k] = rec;
                        }
                    }
                    stagedNextHistoryLine = dir.meta.nextHistoryLine;
                    stagedNextNodeId = dir.meta.nextNodeId;
                    const pendingCommitIntent = {
                        intentId: compactionId,
                        kind: 'compaction',
                        createdAt: nowIso,
                        provenanceEntries: [
                            {
                                nodeId: summaryNodeId,
                                kind: 'compaction',
                                sources: shadowedPolicyNodes.map(n => n.id),
                                startId: fromId,
                                endId: toId,
                                // In 4-event atomic batch [start, summary, user/message, end], user/message is at preCommitLen + 2
                                surfaceSeq: preCommitLen + 2,
                                ...(dir.catalogId ? { catalogId: dir.catalogId } : {}),
                                directoryEntries: [...dir.entries],
                                createdAt: nowIso,
                            },
                        ],
                        checkpoint: {
                            checkpointId: plannedCpId,
                            cursorSeq: preCompactionCursorSeq,
                            kind: 'compaction',
                            label: `Compaction ${summaryNodeId} (${fromId}-${toId})`,
                            summaryNodeId,
                            activeTokensBefore: finalMeasurement.totalTokens,
                            activeTokensAfter: Math.max(0, finalMeasurement.totalTokens - shadowedRouteTokenCount + checkpointTokens),
                            createdAt: nowIso,
                        },
                        stagedArchiveRecords,
                        stagedNextHistoryLine,
                        stagedNextNodeId,
                        editsDelta: 1,
                        summariesDelta: 1,
                        foldsDelta: 0,
                        deletionsDelta: 0,
                    };
                    // Stage intent onto UNMODIFIED `baseMeta` so an abort before `session.append`
                    // leaves ZERO newly indexed archive records readable!
                    await store.saveMeta({
                        ...baseMeta,
                        pendingCommitIntent,
                    });
                }
                catch (storageErr) {
                    throw new ManualCompactionError('persistence', storageErr instanceof Error ? storageErr.message : String(storageErr), { cause: storageErr });
                }
                const summaryBlocks = [{ type: 'text', text: formattedSummary }];
                // CRITICAL P0-01 FIX: pass `sourceCommandId` into `compactCheckpointSource`!
                const checkpointMsg = createUserMessage({
                    content: summaryBlocks,
                    source: compactCheckpointSource(compactionId, sourceCommandId),
                });
                // CRITICAL P0-A FIX: ZERO async gap between verifying log contiguity + turn ownership +
                // surface stability and committing ALL FOUR compaction events atomically in ONE batch!
                let appended;
                try {
                    signal?.throwIfAborted();
                    if (Number(session.seq) !== preCommitLen) {
                        throw new ManualCompactionError('changed', 'Session log advanced immediately before atomic compaction commit.');
                    }
                    const commitSurface = session.surface.nodes;
                    const commitStart = commitSurface.indexOf(start);
                    const commitEnd = commitSurface.indexOf(end);
                    if (commitStart < 0 ||
                        commitEnd < 0 ||
                        commitEnd - commitStart + 1 !== shadowedSeqs.length ||
                        shadowedSeqs.some((s, i) => commitSurface[commitStart + i] !== s)) {
                        throw new ManualCompactionError('changed', 'Selected compaction span changed immediately before commit.');
                    }
                    // Single atomic 4-event DSH compaction commit: start -> summary -> user/message -> end
                    appended = session.append([
                        [
                            'compaction/start',
                            {
                                compactionId,
                                turn: turnOwner,
                                ...(sourceCommandId ? { sourceCommandId } : {}),
                            },
                        ],
                        [
                            'compaction/summary',
                            {
                                compactionId,
                                ...(sourceCommandId ? { sourceCommandId } : {}),
                                summary: summaryBlocks,
                                shadowedRange: { start, end },
                                shadowedSeqs: [...shadowedSeqs],
                                shadowedTokenCount,
                                provider,
                                model,
                                maxTokens: this.config.maxSummaryTokens,
                                ...(summaryUsage ? { usage: summaryUsage } : {}),
                                rawOutput,
                                llmStreamCall: true,
                            },
                        ],
                        [
                            'user/message',
                            checkpointMsg,
                            {
                                surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
                                sourceEventSeqs: [...shadowedSeqs],
                            },
                        ],
                        [
                            'compaction/end',
                            {
                                compactionId,
                                ...(sourceCommandId ? { sourceCommandId } : {}),
                                turn: turnOwner,
                            },
                        ],
                    ]);
                }
                catch (preCommitErr) {
                    // Clear uncommitted intent cleanly; `baseMeta.archiveRecords` was never mutated!
                    try {
                        await store.saveMeta({ ...baseMeta, pendingCommitIntent: undefined });
                    }
                    catch {
                        // Cold reconciliation will also discard uncommitted `pendingCommitIntent` cleanly
                    }
                    throw preCommitErr;
                }
                const startEvent = appended[0];
                const summaryEvent = appended[1];
                const replacementUserEvent = appended[2];
                const endEvent = appended[3];
                // Post-commit metadata: promote staged archive records, provenance, checkpoint & clear `pendingCommitIntent`
                // (if this save fails, `pendingCommitIntent` automatically promotes everything on next projection/resume!)
                try {
                    const state = this.getOrCreateSessionState(session);
                    state.controller.onCompacted({
                        clearedDone: true,
                        clearedActive: true,
                        clearedFold: true,
                        usedIntraTurnSplit: true,
                    });
                    state.pendingNotice = undefined;
                    const policySnap = state.controller.toSnapshot();
                    const promoted = {
                        ...baseMeta,
                        nextHistoryLine: Math.max(baseMeta.nextHistoryLine, stagedNextHistoryLine),
                        nextNodeId: Math.max(baseMeta.nextNodeId, stagedNextNodeId),
                        archiveRecords: {
                            ...baseMeta.archiveRecords,
                            ...stagedArchiveRecords,
                        },
                    };
                    const withProv = store.recordProvenance(promoted, {
                        nodeId: summaryNodeId,
                        kind: 'compaction',
                        sources: shadowedPolicyNodes.map(n => n.id),
                        startId: fromId,
                        endId: toId,
                        surfaceSeq: Number(replacementUserEvent.seq),
                        catalogId: dir.catalogId,
                        directoryEntries: [...dir.entries],
                        createdAt: nowIso,
                    }, {
                        cursorSeq: preCompactionCursorSeq,
                        kind: 'compaction',
                        label: `Compaction ${summaryNodeId} (${fromId}-${toId})`,
                        summaryNodeId,
                        activeTokensBefore: finalMeasurement.totalTokens,
                        activeTokensAfter: Math.max(0, finalMeasurement.totalTokens - shadowedRouteTokenCount + checkpointTokens),
                        createdAt: nowIso,
                    });
                    await store.saveMeta({
                        ...withProv,
                        pendingCommitIntent: undefined,
                        ledger: {
                            ...withProv.ledger,
                            editsCompleted: withProv.ledger.editsCompleted + 1,
                            summariesCreated: withProv.ledger.summariesCreated + 1,
                        },
                        policy: policySnap,
                    });
                }
                catch (metaErr) {
                    // Never re-open or double-close the already committed DSH compaction transaction!
                    this.ctx.logger.warn(`penro-loop: post-commit compaction metadata save failed (pendingCommitIntent will auto-reconcile on resume): ${String(metaErr)}`);
                }
                return {
                    compactionId,
                    ...(sourceCommandId ? { sourceCommandId } : {}),
                    startSeq: startEvent.seq,
                    summarySeq: summaryEvent.seq,
                    endSeq: endEvent.seq,
                    summary: summaryBlocks,
                    shadowedRange: { start, end },
                    shadowedSeqs: [...shadowedSeqs],
                    shadowedTokenCount,
                };
            });
        }
        finally {
            this.activeCompactions.delete(sid);
        }
    }
}
async function findLatestGenuineUserSurfaceIndex(session) {
    const surfaceNodes = session.surface.nodes;
    if (surfaceNodes.length === 0)
        return -1;
    const events = await session.readEvents(SessionLogOffset(0));
    const bySeq = new Map(events.map(e => [Number(e.seq), e]));
    for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
        const ev = bySeq.get(Number(surfaceNodes[i]));
        if (!ev || ev.type !== 'user/message')
            continue;
        const src = ev.data.source;
        const kind = typeof src === 'object' && src !== null && 'kind' in src
            ? String(src.kind)
            : undefined;
        if (kind === 'user')
            return i;
    }
    return -1;
}
/**
 * Select a balanced compaction range starting at the first non-system surface node.
 * When `forceKeepFinalUnit` is true (manual `/compact` and context-overflow),
 * retains only the final balanced tail unit rather than refusing useful history under a large floor.
 * When `protectedUserIdx` is provided (automatic fallback), never compacts away the latest
 * genuine `source.kind === 'user'` request.
 */
function selectBalancedFallbackRange(session, pricedNodes, retainTokens, forceKeepFinalUnit, protectedUserIdx = -1) {
    const surfaceNodes = session.surface.nodes;
    if (surfaceNodes.length === 0 || pricedNodes.length !== surfaceNodes.length)
        return null;
    const firstSeq = surfaceNodes[0];
    let firstIdx = 0;
    if (session.surface.systemNodes[0]?.seq === firstSeq) {
        firstIdx = 1;
    }
    if (firstIdx >= surfaceNodes.length - 1)
        return null;
    let keepFromIdx = surfaceNodes.length - 1;
    if (!forceKeepFinalUnit && retainTokens > 0) {
        let accumulated = 0;
        keepFromIdx = pricedNodes.length;
        for (let i = pricedNodes.length - 1; i >= firstIdx; i -= 1) {
            accumulated += pricedNodes[i].tokens;
            keepFromIdx = i;
            if (accumulated >= retainTokens)
                break;
        }
    }
    // Respect latest genuine user request boundary when compacting automatically
    if (protectedUserIdx >= firstIdx) {
        if (protectedUserIdx > firstIdx) {
            keepFromIdx = Math.min(keepFromIdx, protectedUserIdx);
        }
        else if (surfaceNodes.length > firstIdx + 2) {
            // Single-turn overflow: keep the initial genuine user request at `firstIdx`,
            // compacting earlier work nodes starting at `firstIdx + 1`.
            firstIdx += 1;
        }
        else {
            return null;
        }
    }
    while (keepFromIdx > firstIdx) {
        if (toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx]))
            break;
        keepFromIdx -= 1;
    }
    if (keepFromIdx <= firstIdx)
        return null;
    return {
        start: surfaceNodes[firstIdx],
        end: surfaceNodes[keepFromIdx - 1],
    };
}
//# sourceMappingURL=engine.js.map