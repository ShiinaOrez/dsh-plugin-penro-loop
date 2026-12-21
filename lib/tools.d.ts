/**
 * LLM-facing DSH tools for Penro Loop:
 * 1. `penro_context` (exclusive, host-independent): `find`, `replace`, `read`
 * 2. `penro_time_travel` (concurrent-safe read-only, host-independent): `list`, `consult`
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { Session } from '@deepseek-ai/dsh-session';
import type { PenroPreset } from './types.js';
import type { ReplaceChangeInput } from './surface/commit.js';
import type { ReadArchiveResult } from './archive/store.js';
export interface PenroToolHandlers {
    getPreset(session: Session): PenroPreset;
    executeFind(session: Session, queries: readonly string[]): Promise<{
        readonly selfId: string | null;
        readonly matches: readonly {
            readonly id: string;
            readonly tokens: number;
            readonly head: string;
            readonly tail: string;
        }[];
        readonly totalMatches: number;
        readonly truncated: boolean;
    }>;
    executeReplace(session: Session, changes: readonly ReplaceChangeInput[], callId: string, options: {
        readonly isNestedPtcCall: boolean;
        readonly signal: AbortSignal;
    }): Promise<{
        readonly editId: string;
        readonly receipt: string;
        readonly createdNodeIds: readonly string[];
    }>;
    executeRead(session: Session, params: {
        readonly target: string;
        readonly startLine?: number;
        readonly endLine?: number;
        readonly maxLines?: number;
        readonly charOffset?: number;
    }): Promise<ReadArchiveResult>;
    executeTimeTravelList(session: Session, targetSessionId?: string): Promise<{
        readonly sessionId: string;
        readonly latestSeq: number;
        readonly checkpoints: readonly {
            readonly checkpointId: string;
            readonly cursorSeq: number;
            readonly kind: string;
            readonly label: string;
            readonly activeTokensBefore: number;
            readonly activeTokensAfter: number;
            readonly createdAt: string;
        }[];
    }>;
    executeTimeTravelConsult(session: Session, params: {
        readonly targetSessionId?: string;
        readonly checkpointId?: string;
        readonly cursorSeq?: number;
        readonly question: string;
    }, signal: AbortSignal): Promise<{
        readonly sessionId: string;
        readonly cursorSeq: number;
        readonly checkpointId?: string;
        readonly answer: string;
        readonly cacheHitRatio?: number;
        readonly inputTokens?: number;
        readonly outputTokens?: number;
    }>;
}
/**
 * Create the `penro_context` ToolDefinition.
 */
export declare function createPenroContextTool(handlers: PenroToolHandlers): ToolDefinition;
/**
 * Create the `penro_time_travel` read-only ToolDefinition.
 */
export declare function createPenroTimeTravelTool(handlers: PenroToolHandlers): ToolDefinition;
//# sourceMappingURL=tools.d.ts.map