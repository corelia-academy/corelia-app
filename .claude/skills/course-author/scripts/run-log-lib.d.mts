export const RUN_LOG_RESULTS: readonly ["ok", "needs_fix", "needs_coordinator", "error"];

export type RunLogEndResult = "ok" | "needs_fix" | "needs_coordinator" | "error";

export const RUN_LOG_ERROR_KINDS: readonly [
  "quota",
  "rate_limit",
  "timeout",
  "permission",
  "transient_startup",
  "schema",
  "other",
];

export type RunLogErrorKind = (typeof RUN_LOG_ERROR_KINDS)[number];

export function normalizeRunLogResult(raw: unknown): string | null;
export function isRetryRunLogResult(raw: unknown): boolean;
export function normalizeRunLogRole(raw: unknown): string;

export function appendRunLogEntry(
  courseDir: string,
  rawEntry: {
    timestamp?: string;
    step: number | string;
    lesson_id?: string | null;
    role: string;
    model: string;
    action?: "start" | "end";
    event?: "start" | "end";
    result?: string | null;
    tokens?: number | null;
    tool_uses?: number | null;
    duration_ms?: number | null;
    permission_denials?: readonly string[];
    error_kind?: RunLogErrorKind | null;
  },
): Record<string, unknown>;

export interface RunLogCostRow {
  step: string;
  role: string;
  normalized_role: string;
  raw_role: string;
  model: string;
  calls: number;
  measured_calls: number;
  tokens: number;
  tool_uses: number;
  duration_ms: number;
  retries: number;
}

export interface RunLogTotals {
  calls: number;
  measured_calls: number;
  tokens: number;
  tool_uses: number;
  duration_ms: number;
  retries: number;
}

export interface RunLogOpenCall {
  step: string;
  lesson_id: string | null;
  raw_role: string;
  normalized_role: string;
  model: string;
  started_at: string;
  elapsed_ms: number;
  likely_orphan: boolean;
}

export function summarizeRunLog(
  courseDir: string,
  options?: { nowMs?: number },
): {
  rows: RunLogCostRow[];
  totals: RunLogTotals;
  open_calls: number;
  openCalls: RunLogOpenCall[];
};
