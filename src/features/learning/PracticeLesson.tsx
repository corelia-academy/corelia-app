import { Link } from "react-router";
import { PracticeProjectLink } from "./PracticeProject";
import { PracticeHackathonLink } from "./PracticeHackathon";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLearningTranslation } from "@/features/learning/useLearningTranslation";
import { Markdown } from "@/components/markdown/Markdown";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { CheckboxCard } from "@/components/ui/selection";
import { useAuth } from "@/stores/authStore";
import { validArtifact } from "./validation";
import { readPracticeDraft } from "./practiceDraft";
import { readArtifactDraft } from "./artifactDraft";
import type { ArtifactField, LessonRendererProps } from "./types";

export function PracticeLesson(props: LessonRendererProps) {
  const { user, profile } = useAuth();
  const profileHandle = profile?.username?.trim() || profile?.ocid?.trim() || profile?.id || user?.id;
  const profilePath = profileHandle ? `/@${encodeURIComponent(profileHandle)}` : "/account/settings";
  return <Practice key={`${props.courseId}:${props.lesson.id}:${props.lesson.practice_config?.revision}:${props.mode}:${user?.id}:${props.draftEpoch ?? 0}`} {...props} userId={user?.id} profilePath={profilePath} />;
}
function Practice({ lesson, mode, courseId, userId, profilePath, onAction, onComplete, contentLocale, draftEpoch = 0 }: LessonRendererProps & { userId?: string; profilePath: string }) {
  const { t } = useLearningTranslation();
  const config = useMemo(() => lesson.practice_config ?? { mode: "instruction" as const }, [lesson.practice_config]);
  const key = mode === "learner" && userId ? `corelia:practice:${userId}:${courseId}:${lesson.id}:${config.revision ?? 1}${draftEpoch ? `:${draftEpoch}` : ""}` : null;
  useEffect(() => {
    if (!key || !draftEpoch) return;
    const previous = `corelia:practice:${userId}:${courseId}:${lesson.id}:${config.revision ?? 1}${draftEpoch > 1 ? `:${draftEpoch - 1}` : ""}`;
    try { localStorage.removeItem(previous); } catch { /* A blocked store cannot prevent a fresh draft. */ }
  }, [key, draftEpoch, userId, courseId, lesson.id, config.revision]);
  const [initial] = useState(() => readPracticeDraft(key));
  const [checked, setChecked] = useState<Record<string, boolean>>(initial.checked ?? {});
  const [artifacts, setArtifacts] = useState<Partial<Record<ArtifactField,string>>>(initial.artifacts ?? {});
  const [saved, setSaved] = useState(true);
  const [artifactSaved, setArtifactSaved] = useState(true);
  const steps = useMemo(() => config.mode === "checklist" ? (config.checklist_items ?? []).map(i => ({ id: i.id, title: i.label, instructions_markdown: "" })) : config.mode === "guided_project" ? [...config.project_steps ?? []].sort((a,b) => a.order-b.order) : [], [config]);
  const fields = useMemo(() => config.submission_fields ?? [], [config.submission_fields]);
  const ready = steps.every(s => checked[s.id] === true) && fields.every(f => validArtifact(f, artifacts[f] ?? ""));
  const complete = useCallback(async () => {
    if (!ready) return;
    if (key && fields.length) {
      const artifactKey = `corelia:final-artifacts:${userId}:${courseId}`;
      const patch = Object.fromEntries(fields.map(field => [field, artifacts[field] ?? ""]));
      try { localStorage.setItem(artifactKey, JSON.stringify({ ...readArtifactDraft(artifactKey), ...patch })); setArtifactSaved(true); }
      catch { setArtifactSaved(false); }
      // Keep the live handoff available even when browser storage is denied.
      // Other lessons' persisted fields must not overwrite edits in the final form.
      window.dispatchEvent(new CustomEvent("learning:final-artifacts", { detail: { userId, courseId, artifacts: patch } }));
    }
    if (mode === "learner") await onComplete();
  }, [ready, key, fields, userId, courseId, artifacts, mode, onComplete]);
  useEffect(() => { onAction({ label: t("learning.completeContinue"), disabled: !ready, run: complete }); return () => onAction(null); }, [onAction, ready, complete, t]);
  useEffect(() => {
    if (!key) return;
    const persist = () => { try { localStorage.setItem(key, JSON.stringify({ checked, artifacts })); return true; } catch { return false; } };
    const timer = setTimeout(() => setSaved(persist()), 350);
    window.addEventListener("pagehide", persist);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pagehide", persist);
      // Flush the latest draft when navigating before the debounce expires.
      persist();
    };
  }, [key, checked, artifacts]);
  return <div className="space-y-5">
    <Markdown content={lesson.description_markdown ?? ""} variant="lesson" />
    {config.related_project_id && <PracticeProjectLink id={config.related_project_id} locale={contentLocale} />}
    {config.related_hackathon_id && <PracticeHackathonLink id={config.related_hackathon_id} locale={contentLocale} />}
    {steps.map(step => (
      <div key={step.id} className="flex flex-col gap-md">
        <CheckboxCard size="large" checked={checked[step.id] === true} onCheckedChange={value => setChecked(c => ({ ...c, [step.id]: value }))} label={step.title} />
        {step.instructions_markdown && <Markdown content={step.instructions_markdown} variant="lesson" />}
      </div>
    ))}
    {fields.map(field => (
      <Field key={field} label={t(`learning.artifacts.${field}`)} required>
        <Input value={artifacts[field] ?? ""} onChange={e => setArtifacts(a => ({ ...a, [field]: e.target.value }))} />
      </Field>
    ))}
    {mode === "learner" && (fields.length > 0 || config.mode === "submission") && <Link to={`/study/${courseId}/final-assignment`} className="text-primary underline">{t("learning.finalAssignmentLink")}</Link>}
    {mode === "learner" && config.mode === "guided_project" && <div className="space-y-2 text-sm"><p>{t("learning.portfolioOptional")}</p><Link to={profilePath} className="text-primary underline">{t("learning.openProfile")}</Link></div>}
    {(!saved || !artifactSaved) && <p role="status" className="text-sm text-foreground-muted">{t("learning.draftUnavailable")}</p>}
  </div>;
}
