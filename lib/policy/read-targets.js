/**
 * Structured read-target & archive-recall extraction for online estimator updates.
 *
 * Supports:
 * - `paper-v1`: regex path matching (faithful to frozen paper baseline)
 * - `latest` / `experimental`: quote-aware shell lexer that tokenizes BEFORE
 *   splitting operators, handles read-bearing flags (`grep -f`), ignores
 *   output redirects and failed calls, and distinguishes real Penro archive/spill
 *   references from ordinary workspace files named `history.txt`.
 */
const FILE_REF_RE = /(?:^|[\s"'`(,=])([.~/]?(?:[\w.-]+\/)+[\w.-]+(?:\.[\w.-]+)?|[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cpp|h|hpp|json|jsonl|ndjson|yaml|yml|toml|md|txt|csv|sql|sh|css|html|xml))/g;
const SHELL_READ_CMDS = new Set(['cat', 'head', 'tail', 'sed', 'awk', 'nl', 'grep', 'rg', 'less', 'more', 'jq', 'python', 'python3', 'node', 'wc']);
const FILE_READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'grep', 'ripgrep', 'search_files', 'fs_read']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'pwsh', 'run_command', 'exec', 'terminal']);
/**
 * Extract read file paths, archive recall events, and offloaded-output rereads
 * from a single tool call invocation.
 */
export function extractReadObservation(params) {
    const { preset, toolName, args, isError, knownSpillLocators } = params;
    const normTool = toolName.trim().toLowerCase();
    if (normTool === 'penro_context' && args.action === 'read') {
        if (isError && preset !== 'paper-v1') {
            return { filePaths: [], archiveRecalled: false, offloadRefs: [] };
        }
        const target = typeof args.target === 'string' ? args.target.trim() : '';
        if (target.startsWith('tool-out/') || /^t\d+\./.test(target)) {
            return { filePaths: [], archiveRecalled: false, offloadRefs: [target] };
        }
        return { filePaths: [], archiveRecalled: true, offloadRefs: [] };
    }
    if (preset !== 'paper-v1' && isError) {
        return { filePaths: [], archiveRecalled: false, offloadRefs: [] };
    }
    const filePaths = new Set();
    const offloadRefs = new Set();
    let archiveRecalled = false;
    const inspectCandidate = (rawPath) => {
        const cleaned = rawPath.replace(/^['"`(]+|['"`),;]+$/g, '').trim();
        if (!cleaned)
            return;
        if (preset === 'paper-v1') {
            if (cleaned.includes('.penro/') || cleaned.includes('history.txt') || cleaned.includes('/catalog/')) {
                archiveRecalled = true;
            }
            if (cleaned.includes('tool-out/') || (knownSpillLocators?.has(cleaned) ?? false)) {
                offloadRefs.add(cleaned);
            }
        }
        else {
            // Structured mode: distinguish real Penro archive/spill paths from unrelated workspace files
            if (cleaned.includes('.penro/history.txt') || cleaned.includes('.penro/catalog/')) {
                archiveRecalled = true;
            }
            if (cleaned.includes('.penro/tool-out/') ||
                (knownSpillLocators !== undefined && knownSpillLocators.has(cleaned))) {
                offloadRefs.add(cleaned);
            }
        }
        filePaths.add(cleaned);
    };
    if (preset === 'paper-v1') {
        const serialized = JSON.stringify(args);
        for (const match of serialized.matchAll(FILE_REF_RE)) {
            if (match[1])
                inspectCandidate(match[1]);
        }
        return {
            filePaths: [...filePaths],
            archiveRecalled,
            offloadRefs: [...offloadRefs],
        };
    }
    if (FILE_READ_TOOLS.has(normTool)) {
        for (const key of ['path', 'file_path', 'filePath', 'file', 'target', 'Path']) {
            const val = args[key];
            if (typeof val === 'string')
                inspectCandidate(val);
        }
        if (Array.isArray(args.paths)) {
            for (const item of args.paths) {
                if (typeof item === 'string')
                    inspectCandidate(item);
            }
        }
    }
    else if (SHELL_TOOLS.has(normTool)) {
        const cmd = typeof args.command === 'string'
            ? args.command
            : typeof args.cmd === 'string'
                ? args.cmd
                : typeof args.CommandLine === 'string'
                    ? args.CommandLine
                    : '';
        for (const candidate of extractPathsFromShellCommand(cmd)) {
            inspectCandidate(candidate);
        }
    }
    return {
        filePaths: [...filePaths],
        archiveRecalled,
        offloadRefs: [...offloadRefs],
    };
}
/**
 * Quote-aware shell read-path extractor:
 * tokenizes quotes and operators FIRST so pipes inside quotes (`grep "a|b" file.ts`)
 * are never split, handles read-bearing flags (`-f patterns.txt`), and skips redirects (`>`).
 */
export function extractPathsFromShellCommand(command) {
    if (!command.trim())
        return [];
    const allTokens = lexShell(command);
    const segments = [];
    let current = [];
    for (const tok of allTokens) {
        if (tok.operator && (tok.value === '&&' || tok.value === '||' || tok.value === ';' || tok.value === '|')) {
            if (current.length > 0) {
                segments.push(current);
                current = [];
            }
        }
        else {
            current.push(tok.value);
        }
    }
    if (current.length > 0)
        segments.push(current);
    const paths = [];
    for (const tokens of segments) {
        if (tokens.length === 0)
            continue;
        let idx = 0;
        while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
            idx += 1;
        }
        const cmdToken = tokens[idx]?.toLowerCase();
        if (!cmdToken)
            continue;
        const baseCmd = cmdToken.includes('/') ? cmdToken.slice(cmdToken.lastIndexOf('/') + 1) : cmdToken;
        if (!SHELL_READ_CMDS.has(baseCmd))
            continue;
        let skipNext = false;
        let nextIsReadFile = false;
        let patternConsumed = baseCmd !== 'grep' && baseCmd !== 'rg' && baseCmd !== 'sed' && baseCmd !== 'awk';
        for (let i = idx + 1; i < tokens.length; i += 1) {
            const tok = tokens[i];
            if (nextIsReadFile) {
                nextIsReadFile = false;
                if (looksLikePath(tok))
                    paths.push(tok);
                continue;
            }
            if (skipNext) {
                skipNext = false;
                continue;
            }
            if (tok === '>' || tok === '>>' || tok === '2>' || tok === '2>>' || tok === '&>' || tok === '&>>' || tok === '1>' || tok === '1>>') {
                skipNext = true;
                continue;
            }
            if (tok === '<') {
                nextIsReadFile = true;
                continue;
            }
            if (/^(?:[0-9]+|&)?>>?/.test(tok)) {
                continue;
            }
            if (tok.startsWith('-')) {
                // Read-bearing file flags (`grep -f patterns.txt`, `grep --file=patterns.txt`, `sed -f script.sed`, `awk -f prog.awk`)
                if (baseCmd === 'grep' || baseCmd === 'rg' || baseCmd === 'sed' || baseCmd === 'awk') {
                    if (tok === '-f' || tok === '--file') {
                        patternConsumed = true;
                        nextIsReadFile = true;
                        continue;
                    }
                    if (tok.startsWith('--file=')) {
                        patternConsumed = true;
                        const inlinePath = tok.slice('--file='.length);
                        if (looksLikePath(inlinePath))
                            paths.push(inlinePath);
                        continue;
                    }
                }
                const takesArg = baseCmd === 'head' || baseCmd === 'tail'
                    ? ['-n', '-c'].includes(tok)
                    : baseCmd === 'grep' || baseCmd === 'rg'
                        ? ['-e', '-m', '-A', '-B', '-C', '-g', '--glob', '-t'].includes(tok)
                        : baseCmd === 'sed' || baseCmd === 'awk'
                            ? ['-e', '-F'].includes(tok)
                            : false;
                if (takesArg) {
                    if (tok === '-e')
                        patternConsumed = true;
                    skipNext = true;
                }
                continue;
            }
            if (!patternConsumed) {
                patternConsumed = true;
                continue;
            }
            if (looksLikePath(tok)) {
                paths.push(tok);
            }
        }
    }
    return paths;
}
function lexShell(input) {
    const tokens = [];
    let current = '';
    let quote = null;
    let escaped = false;
    const flush = () => {
        if (current.length > 0) {
            tokens.push({ value: current, operator: false });
            current = '';
        }
    };
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\' && quote !== "'") {
            escaped = true;
            continue;
        }
        if (quote !== null) {
            if (ch === quote)
                quote = null;
            else
                current += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (/\s/.test(ch)) {
            flush();
            continue;
        }
        const three = input.slice(i, i + 3);
        if (three === '2>>' || three === '1>>' || three === '&>>') {
            flush();
            tokens.push({ value: three, operator: false });
            i += 2;
            continue;
        }
        const two = input.slice(i, i + 2);
        if (two === '&&' || two === '||' || two === '>>' || two === '2>' || two === '&>' || two === '1>') {
            flush();
            tokens.push({ value: two, operator: two === '&&' || two === '||' });
            i += 1;
            continue;
        }
        if (ch === '|' || ch === ';' || ch === '>' || ch === '<') {
            flush();
            tokens.push({ value: ch, operator: ch === '|' || ch === ';' });
            continue;
        }
        current += ch;
    }
    flush();
    return tokens;
}
function looksLikePath(token) {
    if (!token || token === '-' || token.startsWith('http://') || token.startsWith('https://')) {
        return false;
    }
    return token.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(token);
}
//# sourceMappingURL=read-targets.js.map