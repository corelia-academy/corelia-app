export function decideNext(options?: {
  repoRoot?: string;
  onlySlug?: string | null;
}): {
  pick: {
    slug: string;
    map: string;
    next_phase: { id: string; title: string };
    title: string;
    level: string;
    evaluation_ref: string;
  } | null;
  tie: null;
  queue: Array<Record<string, unknown>>;
  updates: Array<Record<string, unknown>>;
  needs_research: Array<Record<string, unknown>>;
  rejected: Array<Record<string, unknown>>;
  warnings: string[];
  user_decision: null;
};

export function generateHandoff(params?: {
  proposal?: Record<string, unknown>;
  map?: Record<string, unknown>;
  evaluation?: Record<string, unknown>;
}): Record<string, unknown>;
