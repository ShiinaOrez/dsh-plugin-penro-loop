/**
 * Human `/penro` slash command registered on `ctx.commands`.
 *
 * Subcommands:
 * - `/penro` or `/penro status`
 * - `/penro map`
 * - `/penro preset <paper-v1|latest|experimental>`
 * - `/penro lambda <number>`
 * - `/penro history`
 * - `/penro timetravel <checkpoint_id|seq> <question>`
 * - `/penro help`
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
import type { PenroPreset } from './types.js';
export interface PenroCommandController {
    formatStatus(session: Session): Promise<string>;
    formatContextMap(session: Session): Promise<string>;
    setSessionPreset(session: Session, preset: PenroPreset): Promise<string>;
    setSessionLambda(session: Session, lambda: number): Promise<string>;
    formatHistory(session: Session): Promise<string>;
    runCommandTimeTravel(session: Session, ref: string, question: string, signal: AbortSignal): Promise<string>;
}
export declare function registerPenroCommand(ctx: Context, controller: PenroCommandController): () => void;
//# sourceMappingURL=commands.d.ts.map