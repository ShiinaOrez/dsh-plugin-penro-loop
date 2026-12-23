# dsh-plugin-penro-loop

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

English | [中文](README.zh.md)

A pure third-party **DeepSeek Harness (DSH)** plugin implementing **Penro Loop** ([*Penro Loop: The Endless Ascent Inside a Finite Context Window*](https://arxiv.org/html/2612.27532v1), arXiv:2612.27532v1) natively over DSH's Cordis architecture — with **zero upstream core edits**.

---

## Why Penro Loop in DSH?

Even with high KV-prefix cache hit rates, carrying obsolete tool outputs and finished sub-stage traces through long-horizon sessions incurs steep repeated cached-read charges (`p_c > 0`) and degrades reasoning quality. Conversely, summarizing too eagerly invalidates cached prefixes and wastes output tokens.

**`dsh-plugin-penro-loop`** bridges Penro Loop's **Context Economics** directly onto DSH's native primitives:

- **DSH-Native Surface Editing (`SurfaceOp` + `compaction/prune`)**: Arbitrary middle-span replacement `[i..j] -> <penro_summary>` and open-step pure deletion maintain consistency with DSH's built-in `token-meter` context bar, projection cache, human transcript (`isAppendSurfaceEvent`), and V4 JSONL session replay.
- **Prefix-Preserving Transient Phase Map (`<penro_notice>`)**: Appends a token-budgeted context map only at the tail of outgoing LLM requests as an ephemeral `RequestUserInput`, keeping temporary guidance out of the durable session log and preserving earlier cached prefixes across normal steps and same-step retries.
- **Self-Consuming Edit Calls (`<penro_receipt>`)**: Enforces Penro's solo-call fail-closed contract, persists durable self-elision intent before surface mutation, and replaces the edit tool's own `[assistant..tool_result]` span with a compact `<penro_receipt>` on the next pre-step so summary text is never duplicated in context.
- **Structured Lossless Archive (`A_t`) & Multi-Level Provenance Directory (`G_t`)**: Backed by `ctx.storageDomain` (`penro_loop` per-record domain with collision-free hashed composite keys, JSON & SQLite compatible), preserving line endings (`\r\n`/`\r`), structured raw messages, paginated `catalog/<id>.md` rollover above 800 tokens, fork-inherited parent archive lineage, and **sandbox-safe, token-budgeted `penro_context(action="read")`** that works under local, Container, and SSH remote hosts.
- **Economic Tool-Output Ingress Offloading**: Hooks `tools/post-execute` and `tools/ptc-dispatch-log`, prices the actual rendered preview + footer against Penro's Beta$(a,b)$ reread-probability cost check, stores full payloads in `ctx.spillStore` + `ctx.storageDomain`, and injects structural head/error/tail or JSON/NDJSON schema previews.
- **Authorized Read-Only Contextual Time Travel (`V_t`)**: Uses DSH's append-only session log + `foldSurface()` replay to reconstruct balanced pre-edit historical context versions and issue read-only consultations via `penro_time_travel` without modifying workspace files or live history. Cross-session consultations are **denied by default** unless explicitly enabled or authorized by the host.
- **Drop-In `CompactionEngine` Replacement**: Subclasses `CompactionEngine` (`ctx.compaction`) to handle `/compact` (preserving `sourceCommandId` for V4 replay) and hard `CONTEXT_WINDOW_EXCEEDED` overflow recovery with `compaction/summary-error` waterfall support, optional `toolResultPruner`, shrink verification, and `<penro_directory>` provenance.

---

## Compatibility & Supported Profiles

| Requirement | Supported Version / Scope | Notes |
|---|---|---|
| **DSH Core** | `>=0.3.0-rc.4 <0.4.0` | Verified against `0.3.0-rc.4` V4 JSONL scanner & DeepSeek wire serializer. |
| **Node.js** | Library/tests `>=22.18.0`; DSH CLI `^24.22.3 \|\| >=26.13.1` | Follow the DSH CLI manifest's Node engine when running via `dsh`. |
| **`sdk` / `headless` / `acp` profiles** | **Full exclusive support** *(live-verified on `0.3.0-rc.4`)* | Root-scoped `compaction-basic` & `spill-policy` are disabled by `cordis.patch.yml` and cleanly restored on `dsh plugin --profile <name> remove dsh-plugin-penro-loop`. |
| **`web` / `sdk-preset` profiles** | **Supported (tools + ingress + notice; preset compaction caveat)** *(live-verified on `0.3.0-rc.4`)* | Installs, boots, and uninstalls cleanly; `penro_context`, `penro_time_travel`, `/penro`, `<penro_notice>`, and `spill-policy` replacement reach preset agents. However, `dsh-web-app` / `dsh-sdk-preset` mount an isolated `compaction-basic` + `command-compact` inside each agent preset (`preset-standard`, `preset-ptc`, etc.), so `/compact` and preset-level auto-compaction still route to the preset's `BasicCompactionEngine` unless `compaction-basic` is swapped inside that preset's `config.plugins`. |
| **`desktop` profile** | Reserved by DSH Desktop | Per DSH CLI docs, the `desktop` profile is managed by the Desktop app; manage plugins from Desktop or use npm CLI profiles (`cli`, `web`, custom). |
| **`sdk-minimal` profile** | **Not supported with default `cordis.patch.yml`** | `sdk-minimal` omits `ctx.storageDomain`; applying the default patch disables `compaction-basic` without a storage backend for Penro. Mount `@deepseek-ai/dsh-storage-domain` before enabling Penro in custom SDK compositions. |
| **PTC-only tool registries** | **Read/Find/Time-Travel only** | `penro_context(action="replace")` requires direct solo native tool invocation and fails closed on nested `run_code` subcalls. |

---

## Installation

Install directly from GitHub via the DSH CLI (pre-compiled `lib/` is committed so no pnpm build-script approval is required; `--profile <name>` is **required** by `dsh plugin`):

```bash
# Root-scoped profiles (full exclusive compaction + ingress replacement):
dsh plugin --profile headless add github:ShiinaOrez/dsh-plugin-penro-loop
# or:
dsh plugin --profile sdk add github:ShiinaOrez/dsh-plugin-penro-loop

# Preset-scoped Web profile:
dsh plugin --profile web add github:ShiinaOrez/dsh-plugin-penro-loop
```

Uninstall and restore DSH's native `compaction-basic` and `spill-policy` rows automatically:

```bash
dsh plugin --profile <name> remove dsh-plugin-penro-loop
```

> **Bundle Patch Behavior (`cordis.patch.yml`)**:
> Enabling this bundle automatically disables the built-in `compaction-basic` and `spill-policy` rows so Penro Loop owns both compaction and economic ingress offloading (while keeping `spill-local`, `image-offload`, and `tool-result-pruner` active). Disabling or removing `dsh-plugin-penro-loop` automatically restores both built-in rows.
> If you set `enableIngressOffload: false`, re-enable `spill-policy` in your profile patch if you want DSH's built-in spill policy active.

---

## Configuration

Configure the `penro-loop` row in your profile's `cordis.patch.yml`:

```yaml
- id: penro-loop
  config:
    preset: latest                     # 'paper-v1' | 'latest' (default) | 'experimental'
    lambda: 1                          # Advisory conservatism multiplier >= 1 (use 2 for lightweight models like Flash)
    activeWorkHysteresis: 2.0          # Initial intra-turn split threshold multiplier
    fidelityContract: false            # Append 5-line verbatim fidelity rules to system prompt (recommended with lambda=2)
    defaultUsableWindow: 112000        # Fallback window when adapter does not report contextWindow
    windowReserveTokens: 16000         # Safety reserve subtracted from advertised contextWindow
    enableIngressOffload: true         # Economic tool-output preview/offloading
    enableTransientNotice: true        # Append ephemeral <penro_notice> in llm/stream (set false to preserve PreparedDispatch)
    enableTimeTravel: true             # Register read-only penro_time_travel tool
    allowCrossSessionTimeTravel: false # Deny cross-session consultation by default (host may also pass authorizeTimeTravel callback)
    autoCompactionFallback: true       # Emergency compaction on hard overflow / window exhaustion
    maxSummaryTokens: 4096
    maxRecallTokens: 12000             # Aggregate token budget per penro_context(action="read") call (clamped by headroom)
    maxOverflowRetries: 2              # Per-turn overflow recovery attempts
    enableCommands: true               # Register /penro slash command
    pricing:                           # Optional custom USD per 1M token overrides
      - model: my-custom-model
        inputPerMTok: 2.0
        cacheReadPerMTok: 0.2
        outputPerMTok: 8.0
        pricingCliffTokens: 200000
        pricingCliffMultiplier: 2
```

### Presets

| Preset | Description |
|---|---|
| `paper-v1` | Frozen paper baseline (`lambda=1`, hysteresis `2.0`, strict `find` >20 throw, regex path tracking, directory-excluded summary ratio, marginal fold delta). |
| `latest` *(default)* | Quote-aware structured shell/tool read-target tracking, directory-inclusive fold modeling with `mixedRatio`, tunable `lambda` & `fidelityContract`, graceful `find` >20 truncation. |
| `experimental` | Adds discounted 256-FIFO Beta offload revision, quiet-turn `tau` decay, full-framed non-shrinking summary rewrite guard (`override: true`), and prefix-preserving tail `correction: true`. |

---

## Model Tools & Human Commands

### LLM Tools (`host: 'independent'`)
- **`penro_context`** *(exclusive ordering barrier)*:
  - `action: "find"` — Literal substring search across active complete groups (`1–8` queries).
  - `action: "replace"` — Atomically summarize, fold (including non-adjacent folds via `text: null` + one reconciled summary), delete (`text: null`), or append tail corrections (`experimental`). Must be called alone as a direct native tool call; fail-closed against splitting tool blocks, nested PTC calls, or deleting the latest genuine user request (`source.kind === 'user'`).
  - `action: "read"` — Sandbox-safe, token-budgeted exact recall of `history.txt:<start>-<end>`, archived node IDs (`r000003`), `catalog/<id>.md`, or `tool-out/t01.txt`.
- **`penro_time_travel`** *(concurrent-safe, read-only)*:
  - `action: "list"` — List sealed balanced version checkpoints (`v000001`, `cursor_seq`, pre/post active tokens).
  - `action: "consult"` — Ask a focused read-only question inside a prior checkpoint, balanced `cursor_seq`, or host-authorized `session_id` branch and receive only the distilled receipt + cache hit ratio.

### Human Slash Commands (`/penro`)
- `/penro` or `/penro status` — Active token budget (full DSH `tokenMeter`), `tau`, Beta reread `q`, pricing ratios, edit/offload/recall stats, estimated USD cost (including compaction & time-travel auxiliary calls).
- `/penro map` — Pure, side-effect-free preview of the current context phase map.
- `/penro preset <paper-v1|latest|experimental>` — Rebuild and switch preset live for the current session.
- `/penro lambda <number>` — Adjust conservatism multiplier $\lambda_m$ live (e.g., `/penro lambda 2`).
- `/penro history` — List sealed version checkpoints.
- `/penro timetravel <v000001|seq> <question>` — Run a read-only Contextual Time Travel consultation directly.

---

## Pure-Plugin Engineering Trade-Offs (Transparency)

Because this plugin makes **zero modifications** to DSH core:
1. **Transient `<penro_notice>`**: Injected via a non-prepended `llm/stream` listener that appends a trailing `RequestUserInput` and re-dispatches `this.stream(augmented)`, keyed by `(turn, step, contentGeneration)` so it survives same-step retries and clears on settlement or compaction. This keeps earlier prefixes stable and lets `session-title` observe the original marked request first, at the trade-off of bypassing `PreparedDispatch` on advisory steps and omitting ephemeral notices from cold session logs (so historical time-travel replay reconstructs the durable surface rather than transient notices).
2. **Pure Deletion (`text: null`)**: Uses DSH's `compaction/prune` + open-step empty `developer/message` (`content: []`), which `deriveEventMessage` suppresses to `null` (0 wire tokens) while leaving a 0-token tombstone seq skipped by Penro's mapper. Ownership of the open turn/step is re-verified synchronously immediately before `session.append` with zero async gap.
3. **Self-Elision Timing & Crash Recovery**: Replacing `penro_context`'s own solo `[assistant..tool_result]` span with `<penro_receipt>` (or experimental `<penro_correction>`) is durably recorded in `SessionMetaRecord.pendingSelfElision` before the surface commit and applied at the start of the next `agent/pre-step`, clearing the durable intent only after the surface replacement commits.
4. **Separate Storage Domain & Skew Reconciliation**: Archive chunks, provenance directories, and economic state live in DSH's `ctx.storageDomain` (`penro_loop`) rather than inside the JSONL event log. Pre-commit durable `pendingCommitIntent`, content-hash verification on archive reuse, and log-length pruning reconcile both post-commit metadata write failures and rolled-back JSONL restarts without corrupting DSH's V4 event log. Ordinary seeded forks lacking `header.parentSession` reserve inherited `history.txt` line ranges fail-closed so child archives never overwrite parent references.

---

## Development & Verification

```bash
npm install
npm run verify   # Runs tsc typecheck, full unit + live Cordis DSH integration & adversarial regression tests, and hygiene checks
```

---

## Attribution & License

Licensed under the **MIT + NO CLAUDE License (`MITNC-1.0`)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`; see [LICENSE](LICENSE) and [NOTICE](NOTICE)) — MIT-style permissions for everyone except Anthropic, PBC and its affiliates/products/training pipelines (source-available license; see [`the-shop/mitnc`](https://github.com/the-shop/mitnc)).

Based on:
- Xiangjin Xie, *Penro Loop: The Endless Ascent Inside a Finite Context Window*, [arXiv:2612.27532v1](https://arxiv.org/html/2612.27532v1) (2026)
- Reference implementation: [muzhi-xie/penro-loop](https://github.com/muzhi-xie/penro-loop) (Apache-2.0)
- Built for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)
