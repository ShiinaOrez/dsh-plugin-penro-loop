/**
 * Penro Loop Context Economics & Three-Tier Policy Controller
 * (arXiv:2612.27532, Sections 2–3 and Appendix C).
 */
import { SessionEstimators } from './estimators.js';
const SUFFIX_TEXT_TOKENS = 600;
const RECALL_OUTPUT_TOKENS = 350;
const RECALL_RECOMPUTE_TOKENS = 400;
const RECALL_ITEM_CAP = 12_000;
const MAX_SUMMARY_OUT_CAP = 4500;
/**
 * Layer 1 pure topology partition:
 * splits complete active nodes into completed-turn work, active-turn work,
 * and existing summaries, while retaining receipt tokens in suffix accounting.
 */
export function inventoryContext(nodes) {
    const allComplete = nodes.filter(n => n.complete);
    const completeNodes = allComplete.filter(n => n.kind !== 'receipt');
    let activeUserIdx = -1;
    for (let i = completeNodes.length - 1; i >= 0; i -= 1) {
        if (completeNodes[i].kind === 'user') {
            activeUserIdx = i;
            break;
        }
    }
    const completedNodes = [];
    const activeWorkNodes = [];
    const summaryNodes = [];
    let firstSummaryPos = -1;
    let firstDonePos = -1;
    let activeUserPos = -1;
    for (let i = allComplete.length - 1; i >= 0; i -= 1) {
        if (allComplete[i].kind === 'user') {
            activeUserPos = i;
            break;
        }
    }
    for (let i = 0; i < allComplete.length; i += 1) {
        const node = allComplete[i];
        if (node.kind === 'summary') {
            summaryNodes.push(node);
            if (firstSummaryPos === -1)
                firstSummaryPos = i;
        }
        else if (node.kind === 'work') {
            if (activeUserPos >= 0 && i < activeUserPos) {
                completedNodes.push(node);
                if (firstDonePos === -1)
                    firstDonePos = i;
            }
            else {
                activeWorkNodes.push(node);
            }
        }
    }
    // Suffix lengths include retained receipt tokens after the first rewritten span
    let postSummarySuffixTokens = 0;
    if (firstSummaryPos >= 0) {
        for (let i = firstSummaryPos + 1; i < allComplete.length; i += 1) {
            const node = allComplete[i];
            if (node.kind !== 'summary')
                postSummarySuffixTokens += node.tokens;
        }
    }
    let postDoneNonWorkTokens = 0;
    const doneAnchor = firstDonePos >= 0 ? firstDonePos : Math.max(0, activeUserPos);
    for (let i = doneAnchor; i < allComplete.length; i += 1) {
        const node = allComplete[i];
        if (node.kind === 'user' || node.kind === 'receipt' || (firstDonePos >= 0 && node.kind === 'summary')) {
            postDoneNonWorkTokens += node.tokens;
        }
    }
    return {
        completeNodes,
        activeUserIdx,
        completedNodes,
        activeWorkNodes,
        summaryNodes,
        completedTokens: sumTokens(completedNodes),
        activeTotalTokens: sumTokens(activeWorkNodes),
        summaryTokens: sumTokens(summaryNodes),
        postSummarySuffixTokens,
        postDoneNonWorkTokens,
    };
}
/** Capped expected summary output tokens for `rawTokens` (matching frozen `v1.0-paper` 4500 cap). */
export function expectedSummaryOut(rawTokens, summaryRatio) {
    if (rawTokens <= 0)
        return 0;
    return Math.min(MAX_SUMMARY_OUT_CAP, Math.round(rawTokens * summaryRatio));
}
/** Capped expected fold output tokens for `summaryTokens`. */
export function expectedFoldOut(summaryTokens, foldRatio) {
    if (summaryTokens <= 0)
        return 0;
    return Math.min(MAX_SUMMARY_OUT_CAP, Math.round(summaryTokens * foldRatio));
}
/**
 * Equation (5): Fixed editing + KV-cache rebuild cost in equivalent cached-read tokens.
 */
export function computeFixedCompactionCost(currentInputTokens, expectedOutputTokens, suffixRewriteTokens, pricing) {
    const L = Math.max(0, currentInputTokens);
    const O = Math.max(0, expectedOutputTokens);
    const S = Math.max(0, suffixRewriteTokens);
    return Math.max(1, Math.round(L + pricing.kOut * O + pricing.kRewrite * S));
}
/**
 * Equation (7): Round-trip cost of recalling `itemTokens` archived tokens.
 */
export function computeReworkCost(contextTokens, itemTokens, pricing) {
    const L = Math.max(0, contextTokens);
    const x = Math.max(0, itemTokens);
    return Math.max(1, Math.round(L +
        RECALL_OUTPUT_TOKENS * pricing.kOut +
        RECALL_RECOMPUTE_TOKENS * pricing.kRewrite +
        pricing.kIn * x));
}
/**
 * Equation (6) & (8): Single forward pass selecting the optimal intra-turn
 * candidate prefix `1..k*` while protecting at least the newest active span.
 */
export function selectActivePrefix(activeWorkNodes, currentInputTokens, tau, summaryRatio, pricing) {
    const n = activeWorkNodes.length;
    if (n < 2) {
        return {
            kStar: 0,
            olderNodes: [],
            protectedNodes: activeWorkNodes,
            expectedRework: 0,
            candidateTokens: 0,
        };
    }
    let bestK = 0;
    let bestValue = 0;
    let bestRework = 0;
    let bestCandidateTokens = 0;
    let D = 0;
    let Q = 0;
    let R = 0;
    const safeTau = Math.max(1, tau);
    for (let k = 1; k < n; k += 1) {
        const node = activeWorkNodes[k - 1];
        const weight = Math.exp(-(n - k) / safeTau);
        D += node.tokens;
        Q += weight;
        R += weight * Math.min(node.tokens, RECALL_ITEM_CAP);
        const reducedContext = Math.max(0, currentInputTokens - D);
        const expectedRework = Math.min(1, Q) * computeReworkCost(reducedContext, 0, pricing) +
            (pricing.kIn + safeTau) * R;
        const value = safeTau * (1 - summaryRatio) * D - expectedRework;
        if (value > bestValue) {
            bestValue = value;
            bestK = k;
            bestRework = expectedRework;
            bestCandidateTokens = D;
        }
    }
    return {
        kStar: bestK,
        olderNodes: activeWorkNodes.slice(0, bestK),
        protectedNodes: activeWorkNodes.slice(bestK),
        expectedRework: bestRework,
        candidateTokens: bestCandidateTokens,
    };
}
/**
 * Tool-output ingress offloading economic check (Section 3.4 & Appendix C).
 */
export function evaluateIngressOffload(params) {
    const { fullTokens, previewTokens, previewBodyTokens, currentInputTokens, pricing, estimators, isError, isReadTool, rawChars, } = params;
    const carryCalls = Math.max(0, estimators.getCarryCalls());
    const carryFactor = pricing.kIn + carryCalls;
    const q = estimators.getOffloadRereadProb();
    // Host safety ceiling for giant raw outputs (> 200K chars) whenever preview shrinks them.
    if (rawChars > 200_000 && previewTokens < fullTokens) {
        const savings = (fullTokens - previewTokens) * carryFactor;
        const recallCost = q * computeReworkCost(currentInputTokens, Math.min(fullTokens, RECALL_ITEM_CAP), pricing);
        return {
            shouldOffload: true,
            reason: 'oversized-raw-output',
            fullTokens,
            previewTokens,
            estimatedCarrySavings: Math.round(savings),
            estimatedRecallCost: Math.round(recallCost),
        };
    }
    const economicFloor = Math.round(650 + (q * computeReworkCost(currentInputTokens, 1000, pricing)) / Math.max(1e-6, carryFactor));
    let fastThreshold = Math.min(RECALL_ITEM_CAP, Math.max(1300, economicFloor));
    if (isReadTool)
        fastThreshold = RECALL_ITEM_CAP;
    if (isError)
        fastThreshold = Math.max(8000, fastThreshold);
    if (fullTokens < fastThreshold) {
        return {
            shouldOffload: false,
            reason: 'below-fast-threshold',
            fullTokens,
            previewTokens,
            estimatedCarrySavings: 0,
            estimatedRecallCost: 0,
        };
    }
    const netSaved = fullTokens - previewTokens;
    const minRequiredFull = previewBodyTokens !== undefined
        ? 2 * Math.max(previewTokens, previewBodyTokens + 90)
        : 2 * previewTokens;
    if (netSaved <= 0 || fullTokens < minRequiredFull) {
        return {
            shouldOffload: false,
            reason: 'insufficient-compression',
            fullTokens,
            previewTokens,
            estimatedCarrySavings: 0,
            estimatedRecallCost: 0,
        };
    }
    const estimatedCarrySavings = netSaved * carryFactor;
    const estimatedRecallCost = q * computeReworkCost(currentInputTokens, Math.min(fullTokens, RECALL_ITEM_CAP), pricing);
    return {
        shouldOffload: estimatedCarrySavings > estimatedRecallCost,
        reason: estimatedCarrySavings > estimatedRecallCost ? 'economic-payoff' : 'recall-too-costly',
        fullTokens,
        previewTokens,
        estimatedCarrySavings: Math.round(estimatedCarrySavings),
        estimatedRecallCost: Math.round(estimatedRecallCost),
    };
}
export class PolicyController {
    estimators;
    lambda;
    activeWorkHysteresis;
    rentDone = 0;
    rentActive = 0;
    rentSummary = 0;
    rentMixed = 0;
    activeSplitUnlocked = false;
    justCompacted = false;
    lastUrgentHeadroom;
    lastCliffHeadroom;
    lastPromptTokens;
    constructor(estimators, lambda = 1, activeWorkHysteresis = 2.0) {
        this.estimators = estimators;
        this.lambda = lambda;
        this.activeWorkHysteresis = activeWorkHysteresis;
    }
    setTuning(lambda, activeWorkHysteresis) {
        const isPaperV1 = this.estimators.getPreset() === 'paper-v1';
        this.lambda = isPaperV1 ? 1 : Math.max(1, lambda);
        this.activeWorkHysteresis = isPaperV1 ? 2.0 : Math.max(1, activeWorkHysteresis);
    }
    getLambda() {
        return this.lambda;
    }
    getActiveWorkHysteresis() {
        return this.activeWorkHysteresis;
    }
    onUserTurn() {
        this.rentActive = 0;
        this.activeSplitUnlocked = false;
        this.lastCliffHeadroom = undefined;
        this.estimators.onUserTurn();
    }
    onModelResponseTokens(promptTokens) {
        // Step growth is observed directly inside `decide()` (matching frozen `observeStep(latestTokens)`),
        // so only seed `lastPromptTokens` here if `decide()` has not run yet.
        if (this.lastPromptTokens === undefined && Number.isFinite(promptTokens) && promptTokens > 0) {
            this.lastPromptTokens = promptTokens;
        }
    }
    onCompacted(pools) {
        this.justCompacted = true;
        this.lastUrgentHeadroom = undefined;
        this.lastCliffHeadroom = undefined;
        if (pools.clearedDone)
            this.rentDone = 0;
        if (pools.clearedActive) {
            this.rentActive = 0;
            if (pools.usedIntraTurnSplit) {
                this.activeSplitUnlocked = false;
            }
        }
        if (pools.clearedFold) {
            this.rentSummary = 0;
            this.rentMixed = 0;
        }
    }
    /**
     * Pure, side-effect-free decision preview (used by `/penro map` and inspection).
     * Clones controller and estimator state so live policy state is never mutated.
     */
    preview(params) {
        const snap = this.toSnapshot();
        const clonedEst = SessionEstimators.fromSnapshot(snap.estimators);
        const clonedCtrl = PolicyController.fromSnapshot(snap, clonedEst, this.lambda, this.activeWorkHysteresis);
        return clonedCtrl.decide({ ...params, advanceStep: false });
    }
    /**
     * Evaluate whether the runtime should emit a transient `<penro_notice>` advisory
     * before the next LLM call, spending the corresponding rent pools upon delivery.
     */
    decide(params) {
        const { nodes, latestTokens, usableWindow, pricing, advanceStep = true } = params;
        if (advanceStep) {
            this.estimators.onStep();
            if (this.lastPromptTokens !== undefined && latestTokens > this.lastPromptTokens) {
                this.estimators.recordTokenGrowth(latestTokens - this.lastPromptTokens);
            }
            this.lastPromptTokens = latestTokens;
        }
        const inv = inventoryContext(nodes);
        const { gMean, gP90, gMax } = this.estimators.getStepGrowthStats();
        const brakingMargin = this.estimators.getBrakingMargin(usableWindow);
        const tau = this.estimators.tau;
        const baseTau = this.estimators.baseTau;
        const sumRatio = this.estimators.ewmaSummaryRatio;
        const foldRatio = this.estimators.ewmaFoldRatio;
        const isPaperV1 = this.estimators.getPreset() === 'paper-v1';
        const mixedRatio = isPaperV1 ? foldRatio : this.estimators.ewmaMixedRatio;
        const activeSelection = selectActivePrefix(inv.activeWorkNodes, latestTokens, tau, sumRatio, pricing);
        // Capped expected summary & fold outputs (exact parity with frozen v1.0-paper)
        const netDone = Math.max(0, inv.completedTokens - expectedSummaryOut(inv.completedTokens, sumRatio));
        const netActiveOnly = Math.max(0, activeSelection.candidateTokens - expectedSummaryOut(activeSelection.candidateTokens, sumRatio));
        const combinedRawTokens = inv.completedTokens + activeSelection.candidateTokens;
        const netDoneAndOlder = Math.max(0, combinedRawTokens - expectedSummaryOut(combinedRawTokens, sumRatio));
        const summaryCount = inv.summaryNodes.length;
        const foldOutCapped = expectedFoldOut(inv.summaryTokens, foldRatio);
        const netFold = summaryCount >= 2 ? Math.max(0, inv.summaryTokens - foldOutCapped) : 0;
        const mixedOutCapped = isPaperV1
            ? foldOutCapped
            : Math.min(MAX_SUMMARY_OUT_CAP, Math.round(inv.summaryTokens * mixedRatio));
        const mixedNet = summaryCount >= 2 ? Math.max(0, inv.summaryTokens - mixedOutCapped) : 0;
        const protectedTokens = sumTokens(activeSelection.protectedNodes);
        const protectedTailStartId = activeSelection.protectedNodes[0]?.id;
        if (advanceStep) {
            this.rentDone += netDone;
            this.rentActive += netActiveOnly;
            if (summaryCount >= 2) {
                this.rentSummary += netFold;
                this.rentMixed += mixedNet;
            }
            else {
                this.rentSummary = 0;
                this.rentMixed = 0;
            }
        }
        const sDone = SUFFIX_TEXT_TOKENS + inv.postDoneNonWorkTokens + inv.activeTotalTokens;
        const sActive = SUFFIX_TEXT_TOKENS + protectedTokens;
        const sFold = SUFFIX_TEXT_TOKENS + inv.postSummarySuffixTokens;
        const expectedOut = this.estimators.ewmaCompactOut;
        const cFixDone = computeFixedCompactionCost(latestTokens, expectedOut, sDone, pricing);
        const cFixActiveAll = computeFixedCompactionCost(latestTokens, expectedOut, sActive, pricing);
        const foldOutForCost = Math.max(300, Math.min(MAX_SUMMARY_OUT_CAP, foldOutCapped));
        const cFixFold = computeFixedCompactionCost(latestTokens, foldOutForCost, sFold, pricing);
        const hardHeadroom = usableWindow - latestTokens;
        const cliff = pricing.pricingCliffTokens;
        const cliffMult = pricing.pricingCliffMultiplier;
        const cliffHeadroom = cliff !== undefined && cliff < usableWindow && cliffMult > 1
            ? cliff - latestTokens
            : undefined;
        const canPiggyback = (baseSuffix, removedWorkTokens) => {
            if (summaryCount < 2 || mixedNet <= 0)
                return false;
            // paper-v1: Delta O = max(0, O_fold - O_compact); latest: learned mixed-ratio prediction
            const incrementalOut = isPaperV1
                ? Math.max(0, foldOutCapped - expectedOut)
                : mixedOutCapped;
            // Subtract work already being removed from the effective rewritten suffix
            const effectiveFoldSuffix = Math.max(0, sFold - removedWorkTokens);
            const extraRewrite = Math.max(0, effectiveFoldSuffix - baseSuffix);
            const marginalCost = this.lambda *
                Math.max(1, Math.round(pricing.kOut * incrementalOut + pricing.kRewrite * extraRewrite));
            return this.rentMixed >= marginalCost;
        };
        const spendRent = (pools) => {
            if (pools.done)
                this.rentDone = 0;
            if (pools.active)
                this.rentActive = 0;
            if (pools.fold) {
                this.rentSummary = 0;
                this.rentMixed = 0;
            }
        };
        // ── Priority 1: Physical Hard-Window Braking Valve ──────────────────────
        const urgentReTrigger = this.lastUrgentHeadroom === undefined ||
            this.lastUrgentHeadroom - hardHeadroom >= Math.max(400, Math.round(gP90)) ||
            hardHeadroom <= gMax + 400;
        if (hardHeadroom <= brakingMargin && urgentReTrigger) {
            const neededRelief = Math.max(gP90, latestTokens - (usableWindow - brakingMargin) + 400);
            if (netDone >= neededRelief && inv.completedNodes.length > 0) {
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ done: true });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: false,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netDone,
                    fixedCost: cFixDone,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: inv.completedNodes.map(n => n.id),
                    protectedTailStartId: activeSelection.olderNodes[0]?.id ?? protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: false,
                    latestTokens,
                    usableWindow,
                };
            }
            if (netDoneAndOlder >= neededRelief && (inv.completedNodes.length > 0 || activeSelection.olderNodes.length > 0)) {
                this.activeSplitUnlocked = true;
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ done: true, active: true });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: false,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netDoneAndOlder,
                    fixedCost: cFixActiveAll,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: [...inv.completedNodes, ...activeSelection.olderNodes].map(n => n.id),
                    protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: false,
                    latestTokens,
                    usableWindow,
                };
            }
            if (netDoneAndOlder > 0 && summaryCount >= 2 && netDoneAndOlder + mixedNet >= neededRelief) {
                if (activeSelection.candidateTokens > 0)
                    this.activeSplitUnlocked = true;
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ done: true, active: true, fold: true });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: false,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netDoneAndOlder + mixedNet,
                    fixedCost: cFixActiveAll,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: [...inv.completedNodes, ...activeSelection.olderNodes].map(n => n.id),
                    protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: true,
                    latestTokens,
                    usableWindow,
                };
            }
            let emergencyPool;
            let emergencyTailStart;
            let emergencyNet = 0;
            if (activeSelection.protectedNodes.length > 1) {
                const pool = [...inv.completedNodes, ...activeSelection.olderNodes];
                let gross = combinedRawTokens;
                let peel = 0;
                while (peel < activeSelection.protectedNodes.length - 1 &&
                    gross - expectedSummaryOut(gross, sumRatio) < neededRelief) {
                    const node = activeSelection.protectedNodes[peel];
                    pool.push(node);
                    gross += node.tokens;
                    peel += 1;
                }
                const net = Math.max(0, gross - expectedSummaryOut(gross, sumRatio));
                if (net > 0) {
                    emergencyPool = pool;
                    emergencyTailStart = activeSelection.protectedNodes[peel]?.id;
                    emergencyNet = net;
                }
            }
            if (summaryCount >= 2 &&
                netFold >= neededRelief &&
                netFold > Math.max(emergencyNet, netDoneAndOlder)) {
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ fold: true });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: true,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netFold,
                    fixedCost: cFixFold,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: inv.summaryNodes.map(n => n.id),
                    protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: false,
                    latestTokens,
                    usableWindow,
                };
            }
            if (emergencyPool && emergencyNet > netDoneAndOlder) {
                const piggyback = emergencyNet < neededRelief && summaryCount >= 2 && mixedNet > 0;
                this.activeSplitUnlocked = true;
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ done: true, active: true, fold: piggyback });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: false,
                    reason: 'hard-urgent',
                    estimatedNetSavings: emergencyNet,
                    fixedCost: cFixActiveAll,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: emergencyPool.map(n => n.id),
                    protectedTailStartId: emergencyTailStart ?? protectedTailStartId,
                    emergencyTailRelaxed: true,
                    piggybackFold: piggyback,
                    latestTokens,
                    usableWindow,
                };
            }
            if (netDoneAndOlder > 0) {
                const piggyback = netDoneAndOlder < neededRelief && summaryCount >= 2 && mixedNet > 0;
                if (activeSelection.candidateTokens > 0)
                    this.activeSplitUnlocked = true;
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ done: true, active: true, fold: piggyback });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: false,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netDoneAndOlder,
                    fixedCost: cFixActiveAll,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: [...inv.completedNodes, ...activeSelection.olderNodes].map(n => n.id),
                    protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: piggyback,
                    latestTokens,
                    usableWindow,
                };
            }
            if (summaryCount >= 2 && netFold > 0) {
                this.lastUrgentHeadroom = hardHeadroom;
                spendRent({ fold: true });
                return {
                    shouldNotify: true,
                    urgent: true,
                    foldOnly: true,
                    reason: 'hard-urgent',
                    estimatedNetSavings: netFold,
                    fixedCost: cFixFold,
                    headroomTokens: hardHeadroom,
                    cliffHeadroomTokens: cliffHeadroom,
                    candidateIds: inv.summaryNodes.map(n => n.id),
                    protectedTailStartId,
                    emergencyTailRelaxed: false,
                    piggybackFold: false,
                    latestTokens,
                    usableWindow,
                };
            }
        }
        // ── Priority 2: Economic Pricing-Cliff Valve ────────────────────────────
        if (cliff !== undefined && cliffHeadroom !== undefined && cliffHeadroom <= brakingMargin) {
            const cliffReTrigger = this.lastCliffHeadroom === undefined ||
                this.lastCliffHeadroom - cliffHeadroom >= Math.max(400, Math.round(gP90));
            if (cliffReTrigger) {
                const tryCliff = (net, cost) => {
                    if (net <= 0)
                        return false;
                    const subCliffSaved = Math.max(0, Math.min(net, cliff - (latestTokens - net)));
                    const cliffGain = (subCliffSaved / Math.max(1, gMean)) * latestTokens * (cliffMult - 1);
                    return cliffGain >= cost;
                };
                if (inv.completedNodes.length > 0 && tryCliff(netDone, this.lambda * cFixDone)) {
                    const piggyback = canPiggyback(sDone, inv.completedTokens);
                    this.lastCliffHeadroom = cliffHeadroom;
                    spendRent({ done: true, fold: piggyback });
                    return {
                        shouldNotify: true,
                        urgent: true,
                        foldOnly: false,
                        reason: 'pricing-cliff',
                        estimatedNetSavings: netDone,
                        fixedCost: cFixDone,
                        headroomTokens: hardHeadroom,
                        cliffHeadroomTokens: cliffHeadroom,
                        candidateIds: inv.completedNodes.map(n => n.id),
                        protectedTailStartId,
                        emergencyTailRelaxed: false,
                        piggybackFold: piggyback,
                        latestTokens,
                        usableWindow,
                    };
                }
                const activeTotalCost = this.lambda * (cFixActiveAll + Math.round(activeSelection.expectedRework));
                if ((inv.completedNodes.length > 0 || activeSelection.olderNodes.length > 0) &&
                    tryCliff(netDoneAndOlder, activeTotalCost)) {
                    const piggyback = canPiggyback(sActive, combinedRawTokens);
                    this.activeSplitUnlocked = true;
                    this.lastCliffHeadroom = cliffHeadroom;
                    spendRent({ done: true, active: true, fold: piggyback });
                    return {
                        shouldNotify: true,
                        urgent: true,
                        foldOnly: false,
                        reason: 'pricing-cliff',
                        estimatedNetSavings: netDoneAndOlder,
                        fixedCost: cFixActiveAll,
                        headroomTokens: hardHeadroom,
                        cliffHeadroomTokens: cliffHeadroom,
                        candidateIds: [...inv.completedNodes, ...activeSelection.olderNodes].map(n => n.id),
                        protectedTailStartId,
                        emergencyTailRelaxed: false,
                        piggybackFold: piggyback,
                        latestTokens,
                        usableWindow,
                    };
                }
                if (summaryCount >= 2 && tryCliff(netFold, this.lambda * cFixFold)) {
                    this.lastCliffHeadroom = cliffHeadroom;
                    spendRent({ fold: true });
                    return {
                        shouldNotify: true,
                        urgent: true,
                        foldOnly: true,
                        reason: 'pricing-cliff',
                        estimatedNetSavings: netFold,
                        fixedCost: cFixFold,
                        headroomTokens: hardHeadroom,
                        cliffHeadroomTokens: cliffHeadroom,
                        candidateIds: inv.summaryNodes.map(n => n.id),
                        protectedTailStartId,
                        emergencyTailRelaxed: false,
                        piggybackFold: false,
                        latestTokens,
                        usableWindow,
                    };
                }
            }
        }
        // ── Priority 3: Routine Expected-Value Economic Triggers (Rent-or-Buy) ──
        if (this.justCompacted) {
            this.justCompacted = false;
            return this.noNotify(hardHeadroom, cliffHeadroom, protectedTailStartId, latestTokens, usableWindow);
        }
        const maxPaybackCalls = Math.max(20, Math.round(3 * tau));
        const donePaybackCalls = Math.max(20, Math.round(3 * baseTau));
        const doneMissPenalty = Math.round(this.estimators.getDoneMissRate() *
            computeReworkCost(Math.max(0, latestTokens - inv.completedTokens), 1000, pricing));
        const doneTotalCost = this.lambda * (cFixDone + doneMissPenalty);
        const activeTotalCost = this.lambda * (cFixActiveAll + Math.round(activeSelection.expectedRework));
        const scaledFoldCost = this.lambda * cFixFold;
        // 3a. Completed turns
        if (inv.completedNodes.length > 0 &&
            netDone > 0 &&
            this.rentDone >= doneTotalCost &&
            netDone * donePaybackCalls >= doneTotalCost) {
            const piggyback = canPiggyback(sDone, inv.completedTokens);
            spendRent({ done: true, fold: piggyback });
            return {
                shouldNotify: true,
                urgent: false,
                foldOnly: false,
                reason: 'done-economic',
                estimatedNetSavings: netDone,
                fixedCost: cFixDone,
                headroomTokens: hardHeadroom,
                cliffHeadroomTokens: cliffHeadroom,
                candidateIds: inv.completedNodes.map(n => n.id),
                protectedTailStartId,
                emergencyTailRelaxed: false,
                piggybackFold: piggyback,
                latestTokens,
                usableWindow,
            };
        }
        // 3b. Active intra-turn older work (with initial 2.0x hysteresis unlock)
        const activeRentThreshold = this.activeSplitUnlocked
            ? activeTotalCost
            : this.activeWorkHysteresis * activeTotalCost;
        if (activeSelection.olderNodes.length > 0 &&
            netDoneAndOlder > 0 &&
            this.rentActive >= activeRentThreshold &&
            netDoneAndOlder * maxPaybackCalls >= activeTotalCost) {
            const piggyback = canPiggyback(sActive, combinedRawTokens);
            this.activeSplitUnlocked = true;
            spendRent({ done: true, active: true, fold: piggyback });
            return {
                shouldNotify: true,
                urgent: false,
                foldOnly: false,
                reason: 'active-economic',
                estimatedNetSavings: netDoneAndOlder,
                fixedCost: cFixActiveAll,
                headroomTokens: hardHeadroom,
                cliffHeadroomTokens: cliffHeadroom,
                candidateIds: [...inv.completedNodes, ...activeSelection.olderNodes].map(n => n.id),
                protectedTailStartId,
                emergencyTailRelaxed: false,
                piggybackFold: piggyback,
                latestTokens,
                usableWindow,
            };
        }
        // 3c. Summary folding
        if (summaryCount >= 2 &&
            netFold > 0 &&
            this.rentSummary >= scaledFoldCost &&
            netFold * maxPaybackCalls >= scaledFoldCost) {
            spendRent({ fold: true });
            return {
                shouldNotify: true,
                urgent: false,
                foldOnly: true,
                reason: 'fold-economic',
                estimatedNetSavings: netFold,
                fixedCost: cFixFold,
                headroomTokens: hardHeadroom,
                cliffHeadroomTokens: cliffHeadroom,
                candidateIds: inv.summaryNodes.map(n => n.id),
                protectedTailStartId,
                emergencyTailRelaxed: false,
                piggybackFold: false,
                latestTokens,
                usableWindow,
            };
        }
        return this.noNotify(hardHeadroom, cliffHeadroom, protectedTailStartId, latestTokens, usableWindow);
    }
    toSnapshot() {
        return {
            rentDone: this.rentDone,
            rentActive: this.rentActive,
            rentSummary: this.rentSummary,
            rentMixed: this.rentMixed,
            activeSplitUnlocked: this.activeSplitUnlocked,
            justCompacted: this.justCompacted,
            lastUrgentHeadroom: this.lastUrgentHeadroom,
            lastCliffHeadroom: this.lastCliffHeadroom,
            lastPromptTokens: this.lastPromptTokens,
            estimators: this.estimators.toSnapshot(),
        };
    }
    static fromSnapshot(snapshot, estimators, lambda = 1, activeWorkHysteresis = 2.0) {
        const ctrl = new PolicyController(estimators, lambda, activeWorkHysteresis);
        ctrl.rentDone = snapshot.rentDone;
        ctrl.rentActive = snapshot.rentActive;
        ctrl.rentSummary = snapshot.rentSummary;
        ctrl.rentMixed = snapshot.rentMixed;
        ctrl.activeSplitUnlocked = snapshot.activeSplitUnlocked;
        ctrl.justCompacted = snapshot.justCompacted;
        ctrl.lastUrgentHeadroom = snapshot.lastUrgentHeadroom;
        ctrl.lastCliffHeadroom = snapshot.lastCliffHeadroom;
        ctrl.lastPromptTokens = snapshot.lastPromptTokens;
        return ctrl;
    }
    noNotify(headroomTokens, cliffHeadroomTokens, protectedTailStartId, latestTokens, usableWindow) {
        return {
            shouldNotify: false,
            urgent: false,
            foldOnly: false,
            reason: 'none',
            estimatedNetSavings: 0,
            fixedCost: 0,
            headroomTokens,
            cliffHeadroomTokens,
            candidateIds: [],
            protectedTailStartId,
            emergencyTailRelaxed: false,
            piggybackFold: false,
            latestTokens,
            usableWindow,
        };
    }
}
function sumTokens(nodes) {
    let total = 0;
    for (const node of nodes)
        total += node.tokens;
    return total;
}
//# sourceMappingURL=controller.js.map