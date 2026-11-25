export interface LintRunnerOptions {
  timeoutMs?: number;
  cwd?: string;
}

export type RunScriptResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; error: string };

export type RunLintScriptResult =
  | { ok: true; problems: Map<string, string[]>; lines: string[] }
  | { ok: false; error: string };

export function runScript(
  scriptPath: string,
  args?: readonly string[],
  options?: LintRunnerOptions,
): RunScriptResult;

export function runLintScript(
  scriptPath: string,
  args?: readonly string[],
  options?: LintRunnerOptions,
): RunLintScriptResult;
