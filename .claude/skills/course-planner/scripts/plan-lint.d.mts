export function lintMapData(
  mapData: Record<string, unknown>,
  options?: {
    proposalDocContent?: string | null;
    pathsDir?: string | null;
    allMaps?: Map<string, Record<string, unknown>> | null;
  },
): { ok: boolean; problems: string[]; warnings: string[] };

export function lintBacklogData(
  backlogData: Record<string, unknown>,
  options?: {
    catalogData?: Record<string, unknown> | null;
    proposalDocContent?: string | null;
    pathsDir?: string | null;
    mapsBySlug?: Map<string, Record<string, unknown>> | null;
  },
): { ok: boolean; problems: string[]; warnings: string[] };

export function lintEvaluationData(
  evData: Record<string, unknown>,
  options?: {
    catalogData?: Record<string, unknown> | null;
    mapData?: Record<string, unknown> | null;
    pathsDir?: string | null;
    backlogData?: Record<string, unknown> | null;
  },
): { ok: boolean; problems: string[] };
