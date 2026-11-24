export function proposeMap(
  repoRoot: string,
  mapSlug: string,
  options?: { slug?: string | null; title?: string | null; date?: string | null },
): Record<string, unknown>;

export function setProposalStatus(
  repoRoot: string,
  slug: string,
  status: string,
  options?: { reason?: string | null; date?: string | null },
): Record<string, unknown>;

export function markPhaseDone(
  repoRoot: string,
  slug: string,
  phaseId: string,
  options?: { date?: string | null },
): Record<string, unknown>;
