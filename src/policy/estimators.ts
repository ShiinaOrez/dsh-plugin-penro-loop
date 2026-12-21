/**
 * Online session estimators for Penro Loop (arXiv:2612.27532, Appendix C).
 *
 * Calibrated to match the frozen paper-v1 reference behavior:
 * - Reuse distance mapped via `d / ln(2)` and blended before final `[4, 40]` clamp
 * - Observation-level winsorization prior to EWMA smoothing
 * - `p90Idx = min(n - 1, floor(0.9 * n))` for dynamic braking margin
 * - Consistent numerator/denominator decay in `experimental`
 * - Capped `Beta(a, b)` reread probability tracking (`N_max = 20`)
 */

import type { PenroPreset } from '../types.js'

export interface PendingOffloadEntry {
  readonly offloadId: string
  readonly createdStep: number
  readonly targetPaths: string[]
  readonly discountedAtRegister?: number
  rereadRecorded: boolean
}

export interface EstimatorsSnapshot {
  readonly preset: PenroPreset
  readonly tau: number
  readonly baseTau: number
  readonly stageCalls: number
  readonly stepCounter: number
  readonly archiveMisses: number
  readonly doneCompactions: number
  readonly missLoggedThisTurn: boolean
  readonly deltas: number[]
  readonly betaA: number
  readonly betaB: number
  readonly betaDiscounts: number
  readonly carrySteps: number
  readonly lastCompactionStep: number
  readonly ewmaCompactOut: number
  readonly ewmaSummaryRatio: number
  readonly ewmaFoldRatio: number
  readonly ewmaMixedRatio: number
  readonly lastSeenFileStep: Record<string, number>
  readonly pendingOffloads: PendingOffloadEntry[]
}

const DEFAULT_DELTAS = [480, 915, 1584, 2024] as const
const MAX_DELTA_WINDOW = 20
const MAX_BETA_SAMPLES = 20
const MAX_EXPERIMENTAL_OFFLOAD_FIFO = 256
const READ_HARD_CAP = 12_000

export class SessionEstimators {
  private preset: PenroPreset
  tau = 10
  baseTau = 10
  stageCalls = 0
  stepCounter = 0
  archiveMisses = 0
  doneCompactions = 0
  private missLoggedThisTurn = false
  private deltas: number[] = [...DEFAULT_DELTAS]
  betaA = 1
  betaB = 9
  private betaDiscounts = 0
  carrySteps = 10
  private lastCompactionStep = 0
  ewmaCompactOut = 1000
  ewmaSummaryRatio = 0.08
  ewmaFoldRatio = 0.40
  ewmaMixedRatio = 0.40
  private lastSeenFileStep = new Map<string, number>()
  private pendingOffloads: PendingOffloadEntry[] = []

  constructor(preset: PenroPreset = 'latest') {
    this.preset = preset
  }

  getPreset(): PenroPreset {
    return this.preset
  }

  /** Reset learned parameters on preset switch while preserving external history. */
  resetForPreset(preset: PenroPreset): void {
    this.preset = preset
    this.tau = 10
    this.baseTau = 10
    this.stageCalls = 0
    this.archiveMisses = 0
    this.doneCompactions = 0
    this.missLoggedThisTurn = false
    this.deltas = [...DEFAULT_DELTAS]
    this.betaA = 1
    this.betaB = 9
    this.betaDiscounts = 0
    this.carrySteps = 10
    this.lastCompactionStep = this.stepCounter
    this.ewmaCompactOut = 1000
    this.ewmaSummaryRatio = 0.08
    this.ewmaFoldRatio = 0.40
    this.ewmaMixedRatio = 0.40
    this.lastSeenFileStep.clear()
    this.pendingOffloads = []
  }

  /** Advance one model call step and expire mainline pending offloads past `round(tau)`. */
  onStep(): void {
    this.stepCounter += 1
    this.stageCalls += 1
    if (this.preset !== 'experimental') {
      const horizon = Math.max(1, Math.round(this.tau))
      const remaining: PendingOffloadEntry[] = []
      for (const entry of this.pendingOffloads) {
        if (!entry.rereadRecorded && this.stepCounter - entry.createdStep >= horizon) {
          this.recordOffloadTrial(false)
        } else if (!entry.rereadRecorded) {
          remaining.push(entry)
        }
      }
      this.pendingOffloads = remaining
    }
  }

  /** Called on each new user prompt boundary. */
  onUserTurn(): void {
    if (this.preset === 'experimental') {
      if (!this.missLoggedThisTurn) {
        this.tau = clamp(this.baseTau + 0.9 * (this.tau - this.baseTau), 4, 40)
      }
      // Decay both numerator and denominator consistently
      this.archiveMisses *= 0.9
      this.doneCompactions *= 0.9
      this.missLoggedThisTurn = false
    } else {
      for (const entry of this.pendingOffloads) {
        if (!entry.rereadRecorded) {
          this.recordOffloadTrial(false)
        }
      }
      this.pendingOffloads = []
    }
    this.stageCalls = 0
    this.lastSeenFileStep.clear()
  }

  /** Record positive token growth between consecutive requests for braking-margin quantiles. */
  recordTokenGrowth(deltaTokens: number): void {
    if (!Number.isFinite(deltaTokens) || deltaTokens <= 0) return
    const winsorized = Math.min(READ_HARD_CAP, Math.round(deltaTokens))
    this.deltas.push(winsorized)
    if (this.deltas.length > MAX_DELTA_WINDOW) {
      this.deltas.shift()
    }
  }

  /** Update `tau` and `baseTau` when the same workspace file path is re-read within a turn. */
  recordFileRead(normalizedPath: string): void {
    if (!normalizedPath) return
    const prev = this.lastSeenFileStep.get(normalizedPath)
    this.lastSeenFileStep.set(normalizedPath, this.stepCounter)
    if (prev === undefined) return
    const rawGap = this.stepCounter - prev
    if (rawGap <= 0) return
    const boundedGap = Math.min(rawGap, Math.max(1, this.stageCalls), 40)
    const rawTarget = boundedGap / Math.LN2
    this.tau = blendTau(this.tau, rawTarget)
    this.baseTau = blendTau(this.baseTau, rawTarget)
  }

  /** Record an archive recall (miss on previously folded history). */
  recordArchiveMiss(): void {
    if (this.preset === 'experimental' && this.missLoggedThisTurn) {
      return
    }
    this.archiveMisses += 1
    this.missLoggedThisTurn = true
    this.tau = blendTau(this.tau, 1.35 * this.tau)
  }

  /** Register a newly offloaded tool output for Beta reread probability learning. */
  registerOffload(offloadId: string, targetPaths: readonly string[]): void {
    const paths = [...targetPaths]
    if (this.preset === 'experimental') {
      this.recordOffloadTrial(false)
      this.pendingOffloads.push({
        offloadId,
        createdStep: this.stepCounter,
        targetPaths: paths,
        discountedAtRegister: this.betaDiscounts,
        rereadRecorded: false,
      })
      if (this.pendingOffloads.length > MAX_EXPERIMENTAL_OFFLOAD_FIFO) {
        this.pendingOffloads.shift()
      }
      return
    }
    this.pendingOffloads.push({
      offloadId,
      createdStep: this.stepCounter,
      targetPaths: paths,
      rereadRecorded: false,
    })
  }

  /** Record that the model read back a previously offloaded tool output. */
  recordOffloadReread(offloadIdOrPath: string): boolean {
    const idx = this.pendingOffloads.findIndex(
      entry =>
        !entry.rereadRecorded &&
        (entry.offloadId === offloadIdOrPath ||
          entry.targetPaths.some(p => p === offloadIdOrPath || offloadIdOrPath.includes(p))),
    )
    if (idx === -1) return false
    const entry = this.pendingOffloads[idx]!
    entry.rereadRecorded = true

    if (this.preset === 'experimental') {
      const ageDiscounts = Math.max(0, this.betaDiscounts - (entry.discountedAtRegister ?? 0))
      const weight = Math.min(this.betaB, Math.pow(19 / 20, ageDiscounts))
      this.betaB = Math.max(0, this.betaB - weight)
      this.betaA += weight
    } else {
      this.recordOffloadTrial(true)
      this.pendingOffloads.splice(idx, 1)
    }
    return true
  }

  /** Record observed compaction output tokens and compression ratios with observation-level clamping. */
  recordCompactionOutcome(params: {
    readonly kind: 'summary' | 'fold' | 'mixed-fold' | 'delete'
    readonly removedRawTokens: number
    readonly removedSummaryTokens: number
    readonly summaryTokens: number
    readonly outputTokens?: number
    readonly includedCompletedTurn: boolean
  }): void {
    const intervalSteps = Math.max(1, this.stepCounter - this.lastCompactionStep)
    this.lastCompactionStep = this.stepCounter
    if (this.preset === 'experimental') {
      this.carrySteps = 0.7 * this.carrySteps + 0.3 * Math.min(128, intervalSteps)
    }

    if (params.includedCompletedTurn) {
      if (this.preset === 'experimental') {
        this.archiveMisses *= 0.9
        this.doneCompactions = this.doneCompactions * 0.9 + 1
      } else {
        this.doneCompactions += 1
      }
    }

    if (params.kind === 'delete') return

    const alpha = 0.3
    const outTok = params.outputTokens ?? params.summaryTokens
    const updateOutput =
      outTok > 0 &&
      (this.preset === 'paper-v1' || params.kind !== 'fold')
    if (updateOutput) {
      const clampedObs = clamp(outTok, 300, 4500)
      this.ewmaCompactOut = clamp(
        (1 - alpha) * this.ewmaCompactOut + alpha * clampedObs,
        300,
        4500,
      )
    }

    const totalRemoved = params.removedRawTokens + params.removedSummaryTokens
    if (totalRemoved <= 0 || params.summaryTokens <= 0) return

    if (params.kind === 'summary') {
      const clampedObs = clamp(params.summaryTokens / totalRemoved, 0.03, 0.35)
      this.ewmaSummaryRatio = clamp((1 - alpha) * this.ewmaSummaryRatio + alpha * clampedObs, 0.03, 0.35)
    } else if (params.kind === 'fold') {
      const maxFold = this.preset === 'paper-v1' ? 0.70 : 2.0
      const clampedObs = clamp(params.summaryTokens / totalRemoved, 0.15, maxFold)
      this.ewmaFoldRatio = clamp((1 - alpha) * this.ewmaFoldRatio + alpha * clampedObs, 0.15, maxFold)
    } else if (params.kind === 'mixed-fold') {
      if (this.preset === 'paper-v1') {
        const clampedObs = clamp(params.summaryTokens / totalRemoved, 0.15, 0.70)
        this.ewmaFoldRatio = clamp((1 - alpha) * this.ewmaFoldRatio + alpha * clampedObs, 0.15, 0.70)
      } else {
        const expectedRawSummary = Math.min(4500, params.removedRawTokens * this.ewmaSummaryRatio)
        const incrementalSummaryOut = Math.max(0, params.summaryTokens - expectedRawSummary)
        const rawRatio = params.removedSummaryTokens > 0
          ? incrementalSummaryOut / params.removedSummaryTokens
          : this.ewmaMixedRatio
        const clampedObs = clamp(rawRatio, 0, 2.0)
        this.ewmaMixedRatio = clamp((1 - alpha) * this.ewmaMixedRatio + alpha * clampedObs, 0, 2.0)
      }
    }
  }

  /** Effective archive miss rate per completed-turn compaction (`doneMissRate`). */
  getDoneMissRate(): number {
    if (this.preset === 'experimental') {
      return Math.min(3.0, this.archiveMisses / Math.max(1, this.doneCompactions))
    }
    return Math.min(3.0, this.archiveMisses / Math.min(4, Math.max(1, this.doneCompactions)))
  }

  /** Effective Beta reread probability `q_eff` (Appendix C). */
  getOffloadRereadProb(): number {
    const n = this.betaA + this.betaB
    if (n <= 0) return 0.10
    const floor = 1 / (Math.min(MAX_BETA_SAMPLES, n) + 2)
    return Math.min(0.85, Math.max(this.betaA / n, floor))
  }

  /** Horizon used for tool-output ingress carrying cost. */
  getCarryCalls(): number {
    return this.preset === 'experimental' ? Math.round(this.carrySteps) : Math.round(this.tau)
  }

  getStepGrowthStats(): { readonly gMean: number; readonly gP90: number; readonly gMax: number } {
    const sorted = [...this.deltas].sort((a, b) => a - b)
    const sum = sorted.reduce((acc, v) => acc + v, 0)
    const gMean = Math.max(1, Math.round(sum / sorted.length))
    // Reference percentile index: min(n - 1, floor(0.9 * n))
    const p90Idx = Math.min(sorted.length - 1, Math.floor(0.9 * sorted.length))
    const gP90 = sorted[p90Idx] ?? 2024
    const gMax = sorted[sorted.length - 1] ?? 2024
    return { gMean, gP90, gMax }
  }

  /** Dynamic braking margin `B` before physical usable window or pricing cliff. */
  getBrakingMargin(usableWindow: number, readHardCap = READ_HARD_CAP): number {
    const { gP90, gMax } = this.getStepGrowthStats()
    const upper = Math.min(Math.round(0.35 * usableWindow), 2 * readHardCap)
    const lower = Math.min(upper, readHardCap)
    const raw = Math.max(Math.round(2 * gP90), gMax) + 400
    return clamp(raw, lower, upper)
  }

  toSnapshot(): EstimatorsSnapshot {
    return {
      preset: this.preset,
      tau: this.tau,
      baseTau: this.baseTau,
      stageCalls: this.stageCalls,
      stepCounter: this.stepCounter,
      archiveMisses: this.archiveMisses,
      doneCompactions: this.doneCompactions,
      missLoggedThisTurn: this.missLoggedThisTurn,
      deltas: [...this.deltas],
      betaA: this.betaA,
      betaB: this.betaB,
      betaDiscounts: this.betaDiscounts,
      carrySteps: this.carrySteps,
      lastCompactionStep: this.lastCompactionStep,
      ewmaCompactOut: this.ewmaCompactOut,
      ewmaSummaryRatio: this.ewmaSummaryRatio,
      ewmaFoldRatio: this.ewmaFoldRatio,
      ewmaMixedRatio: this.ewmaMixedRatio,
      lastSeenFileStep: Object.fromEntries(this.lastSeenFileStep.entries()),
      pendingOffloads: this.pendingOffloads.map(e => ({ ...e, targetPaths: [...e.targetPaths] })),
    }
  }

  static fromSnapshot(snapshot: EstimatorsSnapshot): SessionEstimators {
    const est = new SessionEstimators(snapshot.preset)
    est.tau = snapshot.tau
    est.baseTau = snapshot.baseTau
    est.stageCalls = snapshot.stageCalls
    est.stepCounter = snapshot.stepCounter
    est.archiveMisses = snapshot.archiveMisses
    est.doneCompactions = snapshot.doneCompactions
    est.missLoggedThisTurn = snapshot.missLoggedThisTurn
    est.deltas = snapshot.deltas.length > 0 ? [...snapshot.deltas] : [...DEFAULT_DELTAS]
    est.betaA = snapshot.betaA
    est.betaB = snapshot.betaB
    est.betaDiscounts = snapshot.betaDiscounts
    est.carrySteps = snapshot.carrySteps
    est.lastCompactionStep = snapshot.lastCompactionStep
    est.ewmaCompactOut = snapshot.ewmaCompactOut
    est.ewmaSummaryRatio = snapshot.ewmaSummaryRatio
    est.ewmaFoldRatio = snapshot.ewmaFoldRatio
    est.ewmaMixedRatio = snapshot.ewmaMixedRatio
    est.lastSeenFileStep = new Map(Object.entries(snapshot.lastSeenFileStep))
    est.pendingOffloads = snapshot.pendingOffloads.map(e => ({
      ...e,
      targetPaths: [...e.targetPaths],
    }))
    return est
  }

  private recordOffloadTrial(reread: boolean): void {
    const total = this.betaA + this.betaB
    if (total + 1 > MAX_BETA_SAMPLES && total > 0) {
      const scale = (MAX_BETA_SAMPLES - 1) / total
      this.betaA *= scale
      this.betaB *= scale
      this.betaDiscounts += 1
    }
    if (reread) {
      this.betaA += 1
    } else {
      this.betaB += 1
    }
  }
}

/**
 * Blend `current` toward `rawTarget` with step cap ±8 BEFORE final `[4, 40]` range clamping.
 */
function blendTau(current: number, rawTarget: number): number {
  const delta = clamp(0.25 * (rawTarget - current), -8, 8)
  return clamp(current + delta, 4, 40)
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}
