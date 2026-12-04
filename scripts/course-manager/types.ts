import type { ProvenanceCheck } from "../../.claude/skills/course-author/scripts/provenance-lib.mjs";

export type { ProvenanceCheck };

export type CourseStepKind =
  | "brief"
  | "research"
  | "curriculum"
  | "curriculum-review"
  | "course-review";

export type ContextMode = "write" | "review" | "patch";

export interface AgentTarget {
  provider: string;
  model: string;
  effort?: string;
}

export interface StepOverride {
  provider?: string;
  model?: string;
  effort?: string;
}

export interface FallbackTarget {
  enabled: boolean;
  provider: string;
  model: string;
  effort?: string;
  on_rate_limit: boolean;
}

export interface AgentProfile {
  coordinator: AgentTarget;
  default_child: AgentTarget;
  steps: Record<string, AgentTarget | StepOverride>;
  fallback?: FallbackTarget;
  litellm_url: string;
}

export interface LessonSummary {
  lesson_id: string;
  module_id: string;
  title: string;
  lesson_type: string;
  status: string;
  cycles: number;
  capped: boolean;
  blocking_issues: number;
  minor_issues: number;
  lint_problems: string[];
  review_problems: string[];
  /** Review ghi ngoài cm / thiếu bản vòng `.r<N>.json`; chỉ cảnh báo, không đổi `status`. */
  review_history_warning: string | null;
  next_step: string;
}

export interface GateSummary {
  has_handoff: boolean;
  has_metadata: boolean;
  has_brief: boolean;
  has_research: boolean;
  has_curriculum: boolean;
  has_frame: boolean;
  has_labels: boolean;
  has_final_assignment: boolean;
  curriculum_review: string;
  course_review: string;
}

export interface StatusCounts {
  total: number;
  chưa_viết: number;
  chờ_kiểm_chứng: number;
  chờ_review: number;
  cần_sửa: number;
  đạt: number;
  quá_trần: number;
}

export interface CostRow {
  step: string;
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

export interface CostTotals {
  calls: number;
  measured_calls: number;
  tokens: number;
  tool_uses: number;
  duration_ms: number;
  retries: number;
}

export interface OpenCall {
  step: string;
  lesson_id: string | null;
  raw_role: string;
  normalized_role: string;
  model: string;
  started_at: string;
  elapsed_ms: number;
  likely_orphan: boolean;
}

export interface PhaseGateStatus {
  curriculum_review: "đạt" | "cần_sửa" | "chưa_chạy";
  curriculum_review_detail: string;
  lessons: "đạt" | "chưa_đạt";
  lessons_detail: string;
  course_review: "đạt" | "cần_sửa" | "chưa_chạy";
  course_review_detail: string;
  /** Mọi file output trong phạm vi kiểm khớp hash do cm (hoặc human qua accept-manual) ghi gần nhất. */
  provenance: "đạt" | "chưa_đạt";
  provenance_detail: string;
}

export interface PhaseStatusInfo {
  current_phase: { id: string; title: string } | null;
  phases_done: number;
  phases_total: number;
  all_done: boolean;
  proposal_error: string | null;
  gates: PhaseGateStatus | null;
}

export interface CourseStatusReport {
  slug: string;
  title: string | null;
  course_dir: string;
  overall_status: string;
  gates: GateSummary;
  summary: StatusCounts;
  lessons: LessonSummary[];
  cost_rows: CostRow[];
  cost_totals: CostTotals;
  open_calls: OpenCall[];
  lint_checked: boolean;
  lint_error: string | null;
  /** Kết quả kiểm nguồn gốc file output (`provenance.jsonl`); null khi chưa có thư mục khóa. */
  provenance: ProvenanceCheck | null;
  phase?: PhaseStatusInfo;
}

export interface CliProviderStatus {
  id: string;
  display_name: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  auth_status: string;
  logged_in: boolean | null;
  models: string[];
  note: string | null;
}

export interface LiteLlmStatus {
  binary_installed: boolean;
  binary_path: string | null;
  binary_version: string | null;
  server_url: string;
  server_reachable: boolean;
  models: string[];
  error: string | null;
}

export interface ApiKeyEnvStatus {
  env_var: string;
  provider_hint: string;
  is_set: boolean;
}

export interface ProvidersReport {
  cli_providers: CliProviderStatus[];
  litellm: LiteLlmStatus;
  api_key_envs: ApiKeyEnvStatus[];
}

export interface VerifyCheck {
  id: string;
  status: "pass" | "fail" | "not_run";
  detail: string;
  kind?: "static" | "tier2";
  language?: string;
}

export interface VerifyReport {
  slug: string;
  lesson_id: string;
  lesson_type: string;
  passed: boolean;
  checks: VerifyCheck[];
  not_run: VerifyCheck[];
  lint_problems: string[];
  lint_error: string | null;
  diagram_problems: string[];
  verification_markdown: string;
  written_path: string | null;
}

export interface PromptBundle {
  slug: string;
  lesson_id: string;
  lesson_type: string;
  mode: string;
  bundle_path: string;
  chars: number;
  prompt: string;
}

export interface PatchDiffEntry {
  path: string;
  kind: "added" | "modified" | "removed";
}

export interface JsonPatchOperation {
  op: "add" | "remove" | "replace";
  path: string;
  value?: unknown;
}

export interface PatchRecord {
  round: number;
  changed_fields: PatchDiffEntry[];
  before_lesson: Record<string, unknown>;
  patch?: JsonPatchOperation[] | Record<string, unknown>;
  guard_errors?: string[];
}

export interface RunOptions {
  dry_run: boolean;
  max_cycles: number;
  timeout_secs: number;
  force: boolean;
  notes_file?: string;
  execute?: (
    profile: AgentProfile,
    stepKey: string,
    cwd: string,
    prompt: string,
    timeoutMs: number,
    hooks?: {
      lessonType?: string;
      hasHandoff?: boolean;
      schemaKey?: string;
      onAttemptStart?: (target: AgentTarget) => void;
      onAttemptError?: (
        target: AgentTarget,
        error: {
          message: string;
          is_rate_limit: boolean;
          error_kind?: string;
          permission_denials?: string[];
        },
      ) => void;
    },
  ) => Promise<{
    provider: string;
    model: string;
    raw_output: string;
    parsed_json: unknown;
    tokens: number | null;
    duration_ms: number;
    num_turns?: number | null;
    permission_denials?: string[];
  }>;
}

export interface StepTrace {
  phase: string;
  provider: string;
  model: string;
  result: string;
  detail: string;
  permission_denials?: string[];
}

export interface LessonRunOutcome {
  lesson_id: string;
  final_status: string;
  dry_run: boolean;
  cycles_used: number;
  needs_coordinator: boolean;
  coordinator_reason: string | null;
  traces: StepTrace[];
  permission_denials?: string[];
}

export interface CourseRunOutcome {
  slug: string;
  dry_run: boolean;
  processed: LessonRunOutcome[];
  halted_reason: string | null;
}

export interface CourseStepOutcome {
  slug: string;
  step: string;
  dry_run: boolean;
  provider: string;
  model: string;
  result: string;
  written_files: string[];
  lint_problems: string[];
  permission_denials?: string[];
  needs_coordinator?: boolean;
  coordinator_reason?: string | null;
  patched_lessons?: string[];
  next_action?: string | null;
}

export interface RankedProposal {
  rank: number | null;
  slug: string;
  title: string;
  map_slug: string;
  kind: string;
  status: string;
  phases_done: number;
  phases_total: number;
  next_phase: { id: string; title: string } | null;
  priority: number | null;
  eligible: boolean;
  missing_tools: string[];
  warnings: string[];
  ineligible_reasons: string[];
  course_run_status: string | null;
}

export interface PlanReport {
  total: number;
  eligible_count: number;
  env_warnings: string[];
  rows: RankedProposal[];
  decision_file: string | null;
  decision_pick: string | null;
  decision_queue: string[];
}

export interface CourseQueueItem {
  slug: string;
  title: string;
  source: string;
  enabled: boolean;
}

export interface CourseQueueFile {
  items: CourseQueueItem[];
}

export interface QueueCourseResult {
  slug: string;
  outcome: string;
  detail: string;
}

export interface QueueRunSummary {
  results: QueueCourseResult[];
  halted_reason: string | null;
}

export type PlannerMapStatus =
  | "missing"
  | "legacy"
  | "draft"
  | "invalid"
  | "approved";

export type PlannerNextAction =
  | "start"
  | "blueprint"
  | "build_map"
  | "fix_map"
  | "propose"
  | "choose"
  | "evaluate"
  | "continue_phase"
  | "localize"
  | "done";

export interface CourseOrder {
  slug: string;
  map: string;
  kind: string | null;
  entry: string | null;
  language: string;
  target_locales: string[] | null;
  scope_note: string | null;
  related_prod_courses: PlannerRelatedDbCourse[];
  created_on: string;
}

export interface StartCourseOutcome {
  slug: string;
  map_slug: string;
  course_dir: string;
  order_path: string;
  phase_state_path: string;
  map_path: string | null;
  map_reused: boolean;
  order: CourseOrder;
  next_step: string;
}

export interface BuildHandoffOutcome {
  slug: string;
  map_slug: string;
  handoff_path: string;
  phase_state_path: string;
  phases_total: number;
  language: string | null;
  target_locales: string[] | null;
}

export interface PlannerRelatedDbCourse {
  slug: string;
  published: number;
  total: number;
}

export interface PlannerRelatedLocalCourse {
  slug: string;
  total: number;
}

export interface PlannerMapStateRow {
  map_slug: string;
  kind: string | null;
  entry: string | null;
  map_status: PlannerMapStatus;
  map_problems: string[];
  phases_total: number;
  proposal_slug: string | null;
  proposal_status: string | null;
  phases_done: number;
  next_phase: { id: string; title: string } | null;
  primary_locale: string | null;
  target_locales: string[] | null;
  localized_locales: string[];
  course_run_status: string | null;
  related_db_courses: PlannerRelatedDbCourse[];
  related_local_courses: PlannerRelatedLocalCourse[];
  next_action: PlannerNextAction;
}

export interface PlannerStateReport {
  focus_count: number;
  catalog_export_status: "fresh" | "stale" | "missing";
  catalog_exported_at: string | null;
  rows: PlannerMapStateRow[];
  warnings: string[];
}
