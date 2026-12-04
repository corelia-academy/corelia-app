export const MAP_KINDS: ReadonlySet<string>;

export const DEFAULT_FOCUS_PATHS: ReadonlyArray<{
  path: string;
  kind: string;
  entry: string;
}>;

export function findDefaultFocusEntry(slug: string): {
  path: string;
  kind: string;
  entry: string;
} | null;

export function getFocusEntries(focusObj: unknown): Array<{
  path: string;
  kind?: string;
  entry?: string;
}> | null;

export function getFocusPaths(focusObj: unknown): string[] | null;

export function isLegacyProposal(prop: unknown): boolean;

export function isOccupyingMapProposal(prop: unknown, mapSlug?: string | null): boolean;

export const RELATED_DB_TOKEN_ALIASES: Readonly<Record<string, readonly string[]>>;

export function matchRelatedCatalogCourses(
  catalogCourses: readonly Record<string, unknown>[],
  mapSlug: string,
  options?: { entry?: string | null; excludeSlug?: string | null },
): {
  db: Array<{ slug: string; published: number; total: number }>;
  local: Array<{ slug: string; total: number }>;
};

export const COVER_LABEL_MAX_LENGTH: number;
export function validateCoverLabel(value: unknown): string | null;
