export function takeCatalogSnapshot(
  repoRoot?: string,
  options?: { exportStatus?: string | null; remoteCatalog?: {
    courses: Array<Record<string, unknown>>; source: string; exported_at: string;
  } },
): {
  generated_at: string;
  export_metadata: {
    exported_at: string | null;
    source: string;
    export_status?: string;
  } | null;
  warnings: string[];
  courses: Array<Record<string, unknown>>;
};
