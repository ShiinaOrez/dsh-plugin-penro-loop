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
import { brandString } from '@deepseek-ai/dsh-brand';
const HELP_TEXT = [
    'Penro Loop commands:',
    '  /penro status                       Show active context economics, estimators, and cost ledger',
    '  /penro map                          Render the current context phase map',
    '  /penro preset <paper-v1|latest|experimental>  Switch policy preset for this session',
    '  /penro lambda <number>              Set advisory conservatism multiplier (e.g. 2 for lightweight models)',
    '  /penro history                      List sealed version checkpoints for Contextual Time Travel',
    '  /penro timetravel <v000001|seq> <question>    Run a read-only consultation against a prior version',
].join('\n');
export function registerPenroCommand(ctx, controller) {
    const commands = ctx.get('commands');
    if (!commands)
        return () => { };
    return commands.register({
        definitionId: brandString('dsh-plugin-penro-loop:penro'),
        name: 'penro',
        description: 'Inspect and configure Penro Loop context self-management',
        input: {
            hint: 'status | map | preset <name> | lambda <n> | history | timetravel <ref> <question>',
        },
        async handler(invocation) {
            const raw = invocation.rawInput.trim();
            const session = invocation.agent.session;
            try {
                if (!raw || raw === 'status') {
                    return { kind: 'success', text: await controller.formatStatus(session) };
                }
                const [sub, ...rest] = raw.split(/\s+/);
                const subCmd = (sub ?? '').toLowerCase();
                if (subCmd === 'help' || subCmd === '-h' || subCmd === '--help') {
                    return { kind: 'success', text: HELP_TEXT };
                }
                if (subCmd === 'map') {
                    return { kind: 'success', text: await controller.formatContextMap(session) };
                }
                if (subCmd === 'history' || subCmd === 'versions') {
                    return { kind: 'success', text: await controller.formatHistory(session) };
                }
                if (subCmd === 'preset') {
                    const target = rest[0]?.trim();
                    if (target !== 'paper-v1' && target !== 'latest' && target !== 'experimental') {
                        return {
                            kind: 'error',
                            text: 'Usage: /penro preset <paper-v1|latest|experimental>',
                        };
                    }
                    return {
                        kind: 'success',
                        text: await controller.setSessionPreset(session, target),
                    };
                }
                if (subCmd === 'lambda') {
                    const val = Number(rest[0]);
                    if (!Number.isFinite(val) || val < 1 || val > 32) {
                        return {
                            kind: 'error',
                            text: 'Usage: /penro lambda <number between 1 and 32>',
                        };
                    }
                    return {
                        kind: 'success',
                        text: await controller.setSessionLambda(session, val),
                    };
                }
                if (subCmd === 'timetravel' || subCmd === 'tt') {
                    const ref = rest[0]?.trim();
                    const question = rest.slice(1).join(' ').trim();
                    if (!ref || !question) {
                        return {
                            kind: 'error',
                            text: 'Usage: /penro timetravel <v000001|cursor_seq> <question>',
                        };
                    }
                    const answer = await controller.runCommandTimeTravel(session, ref, question, invocation.signal);
                    return { kind: 'success', text: answer };
                }
                return { kind: 'error', text: `Unknown subcommand "${subCmd}".\n\n${HELP_TEXT}` };
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return { kind: 'error', text: `Penro Loop error: ${message}` };
            }
        },
    });
}
//# sourceMappingURL=commands.js.map