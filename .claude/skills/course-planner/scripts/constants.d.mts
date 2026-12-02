export function getFocusEntries(focusObj: unknown): Array<{
  path: string;
  kind?: string;
  entry?: string;
}> | null;

export function getFocusPaths(focusObj: unknown): string[] | null;

export function isLegacyProposal(prop: unknown): boolean;

export function isOccupyingMapProposal(prop: unknown, mapSlug?: string | null): boolean;
