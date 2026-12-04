export const PROVENANCE_FILE: "provenance.jsonl";
export const PROVENANCE_SOURCES: readonly ["cm", "manual"];

export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

export interface ProvenanceRecord {
  timestamp: string;
  path: string;
  sha256: string;
  source: ProvenanceSource;
  step: string;
  reason?: string;
}

export interface ProvenanceCheck {
  ok: boolean;
  ledger_present: boolean;
  checked: number;
  untracked: string[];
  modified: string[];
  manual: { path: string; reason: string }[];
}

export function isGatedArtifact(rel: string): boolean;
export function sha256File(absPath: string): string;
export function listGatedArtifacts(courseDir: string): string[];
export function readProvenance(courseDir: string): Map<string, ProvenanceRecord> | null;
export function recordArtifacts(
  courseDir: string,
  files: readonly string[],
  meta: { source: ProvenanceSource; step: string; reason?: string },
): string[];
export function checkProvenance(courseDir: string): ProvenanceCheck;
export function formatProvenanceProblems(result: ProvenanceCheck, slug: string): string[];
export function acceptManualArtifacts(
  courseDir: string,
  files: readonly string[] | "all",
  reason: string,
): string[];
