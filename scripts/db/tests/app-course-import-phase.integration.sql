BEGIN;

DO $$
DECLARE
  actor_id uuid := gen_random_uuid();
  source_uuid uuid := gen_random_uuid();
  first_import uuid := gen_random_uuid();
  next_import uuid := gen_random_uuid();
  payload jsonb;
  changed jsonb;
  preview jsonb;
  committed jsonb;
  legacy boolean;
  token text;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (actor_id, 'phase-import@corelia.local');
  UPDATE public.profiles SET role = 'admin' WHERE id = actor_id;
  INSERT INTO public.app_course_imports (id, actor, digest, bytes) VALUES
    (first_import, actor_id, repeat('a',64), 1), (next_import, actor_id, repeat('b',64), 1);
  payload := jsonb_build_object('source_id', source_uuid, 'slug', 'phase-import-test',
    'primary_locale', 'en', 'course', '{"title":"Draft"}'::jsonb,
    'stuck_lessons', '[]'::jsonb, 'course_locales', '[]'::jsonb,
    'section_locales', '[]'::jsonb, 'lesson_locales', '[]'::jsonb,
    'phases', jsonb_build_array(jsonb_build_object('id','p1','digest',repeat('c',64),
      'sections','[{"id":"s1","sort_order":0,"data":{"title":"Section"}}]'::jsonb,
      'lessons','[{"id":"L2","section_id":"s1","sort_order":0,"published":true,"data":{"title":"Lesson"}}]'::jsonb,
      'questions','[]'::jsonb)));
  preview := public.app_course_import(first_import, actor_id, payload);
  committed := public.app_course_import(first_import, actor_id, payload, preview->>'preview_token');
  IF public.app_course_import(first_import, actor_id, payload, preview->>'preview_token') IS DISTINCT FROM committed
    THEN RAISE EXCEPTION 'Retry failed'; END IF;

  changed := jsonb_set(jsonb_set(payload, '{phases,0,lessons,0,published}', 'false'), '{stuck_lessons}', '["L2"]');
  BEGIN
    PERFORM public.app_course_import(next_import, actor_id, jsonb_set(payload, '{stuck_lessons}', '["L2"]'));
    RAISE EXCEPTION 'Preview reported a published lesson as stuck';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'INVALID_STUCK_LESSONS' THEN RAISE; END IF;
  END;
  FOREACH legacy IN ARRAY ARRAY[false,true] LOOP
    IF legacy THEN
      -- Representation persisted by the original migration.
      UPDATE public.app_course_import_sources SET phases = jsonb_build_object('p1',repeat('c',64))
        WHERE source_id = source_uuid;
    END IF;
    preview := public.app_course_import(next_import, actor_id, payload);
    FOREACH token IN ARRAY ARRAY[NULL::text, preview->>'preview_token'] LOOP
      BEGIN
        PERFORM public.app_course_import(next_import, actor_id, changed, token);
        RAISE EXCEPTION 'Changed lesson publication accepted (legacy=%)', legacy;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'IMPORTED_PHASE_CONFLICT' THEN RAISE; END IF;
      END;
    END LOOP;
    IF NOT legacy THEN
      BEGIN
        PERFORM public.app_course_import(next_import, actor_id,
          jsonb_set(payload, '{phases,0,lessons,0,data,title}', '"Changed"'));
        RAISE EXCEPTION 'Changed lesson content accepted';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'IMPORTED_PHASE_CONFLICT' THEN RAISE; END IF;
      END;
    END IF;
  END LOOP;

  IF (SELECT result IS NOT NULL FROM public.app_course_imports WHERE id = next_import)
    OR NOT (SELECT published FROM public.course_lessons WHERE course_lessons.course_id = source_uuid::text AND id = 'L2')
    THEN RAISE EXCEPTION 'Rejected import changed stored state'; END IF;
  payload := jsonb_set(payload, '{course_locales}', '[{"locale":"vi","data":{"title":"Bản nháp"}}]');
  payload := jsonb_set(payload, '{phases}', (payload->'phases') || jsonb_build_object(
    'id','p2','digest',repeat('d',64),
    'sections','[{"id":"s2","sort_order":1,"data":{"title":"Part 2"}}]'::jsonb,
    'lessons','[{"id":"L3","section_id":"s2","sort_order":1,"published":true,"data":{"title":"Next"}}]'::jsonb,
    'questions','[]'::jsonb));
  preview := public.app_course_import(next_import, actor_id, payload);
  committed := public.app_course_import(next_import, actor_id, payload, preview->>'preview_token');
  IF committed->'phases' IS DISTINCT FROM '["p2"]'::jsonb OR
     committed->'locales' IS DISTINCT FROM '["en","vi"]'::jsonb OR
     (SELECT jsonb_typeof(phases->'p1') FROM public.app_course_import_sources WHERE source_id = source_uuid) <> 'object'
    THEN RAISE EXCEPTION 'Compatible legacy import failed'; END IF;
END;
$$;

ROLLBACK;

BEGIN;

DO $$
DECLARE
  actor_id uuid := gen_random_uuid();
  other_admin uuid := gen_random_uuid();
  source_uuid uuid := gen_random_uuid();
  initial_import uuid := gen_random_uuid();
  noop_import uuid := gen_random_uuid();
  pending_import uuid := gen_random_uuid();
  stale_import uuid := gen_random_uuid();
  lesson_import uuid := gen_random_uuid();
  locale_import uuid := gen_random_uuid();
  payload jsonb;
  replay jsonb;
  added_section jsonb;
  added_lesson jsonb;
  preview jsonb;
  committed jsonb;
  pending_token text;
  stale_token text;
  saved_updated_at timestamptz;
  saved_revision integer;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (actor_id, 'noop-import@corelia.local'), (other_admin, 'pending-import@corelia.local');
  UPDATE public.profiles SET role = 'admin' WHERE id IN (actor_id, other_admin);
  INSERT INTO public.app_course_imports (id, actor, digest, bytes) VALUES
    (initial_import, actor_id, repeat('a',64), 1), (noop_import, actor_id, repeat('b',64), 1),
    (pending_import, other_admin, repeat('c',64), 1), (stale_import, actor_id, repeat('d',64), 1),
    (lesson_import, actor_id, repeat('e',64), 1), (locale_import, actor_id, repeat('f',64), 1);
  payload := jsonb_build_object('source_id', source_uuid, 'slug', 'noop-import-test',
    'primary_locale', 'en', 'course', '{"title":"Draft"}'::jsonb,
    'stuck_lessons', '[]'::jsonb, 'course_locales', '[{"locale":"vi","data":{"title":"Bản nháp"}}]'::jsonb,
    'section_locales', '[]'::jsonb, 'lesson_locales', '[]'::jsonb,
    'phases', jsonb_build_array(jsonb_build_object('id','p1','digest',repeat('f',64),
      'sections','[{"id":"s1","sort_order":0,"data":{"title":"Section"}}]'::jsonb,
      'lessons','[{"id":"L2","section_id":"s1","sort_order":0,"published":true,"data":{"title":"Lesson","lesson_format":"article","description_markdown":"Read an example."}}]'::jsonb,
      'questions','[]'::jsonb)));
  preview := public.app_course_import(initial_import, actor_id, payload);
  PERFORM public.app_course_import(initial_import, actor_id, payload, preview->>'preview_token');

  -- Exercise an otherwise valid pending preview taken before a legacy fingerprint upgrade.
  UPDATE public.app_course_import_sources SET phases = jsonb_build_object('p1',repeat('f',64))
    WHERE source_id = source_uuid;
  SELECT updated_at INTO saved_updated_at FROM public.courses WHERE id = source_uuid::text;
  SELECT revision INTO saved_revision FROM public.app_course_import_sources WHERE source_id = source_uuid;
  added_section := jsonb_set(payload, '{section_locales}', '[{"section_id":"s1","locale":"vi","data":{"title":"Phần 1"}}]');
  added_lesson := jsonb_set(added_section, '{lesson_locales}',
    '[{"lesson_id":"L2","locale":"vi","data":{"title":"Bài học","description_markdown":"Đọc ví dụ."}}]');
  pending_token := public.app_course_import(pending_import, other_admin, added_section)->>'preview_token';
  stale_token := public.app_course_import(stale_import, actor_id, added_lesson)->>'preview_token';

  replay := jsonb_set(payload, '{course_locales,0,data,title}', '"Đổi tên trong bundle"');
  preview := public.app_course_import(noop_import, actor_id, replay);
  committed := public.app_course_import(noop_import, actor_id, replay, preview->>'preview_token');
  IF committed->>'state' IS DISTINCT FROM 'imported' OR committed->'phases' IS DISTINCT FROM '[]'::jsonb OR
     (SELECT result FROM public.app_course_imports WHERE id = noop_import) IS DISTINCT FROM committed OR
     public.app_course_import(noop_import, actor_id, replay, preview->>'preview_token') IS DISTINCT FROM committed OR
     (SELECT updated_at FROM public.courses WHERE id = source_uuid::text) IS DISTINCT FROM saved_updated_at OR
     (SELECT revision FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM saved_revision OR
     (SELECT jsonb_typeof(phases->'p1') FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM 'object' OR
     (SELECT data->>'title' FROM public.course_locales WHERE course_id = source_uuid::text AND locale = 'vi') IS DISTINCT FROM 'Bản nháp'
    THEN RAISE EXCEPTION 'No-op changed effective data/revision or lost its result'; END IF;
  -- The other admin can use the original preview to append a missing section translation.
  committed := public.app_course_import(pending_import, other_admin, added_section, pending_token);
  IF committed->>'state' IS DISTINCT FROM 'imported' THEN RAISE EXCEPTION 'Pending import did not commit'; END IF;
  IF (SELECT updated_at FROM public.courses WHERE id = source_uuid::text) <= saved_updated_at OR
     (SELECT revision FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM saved_revision + 1 OR
     NOT EXISTS (SELECT FROM public.course_section_locales WHERE course_id = source_uuid::text AND section_id = 's1' AND locale = 'vi')
    THEN RAISE EXCEPTION 'Missing section translation was treated as a no-op'; END IF;
  BEGIN
    PERFORM public.app_course_import(stale_import, actor_id, added_lesson, stale_token);
    RAISE EXCEPTION 'A real append left the previous preview usable';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'IMPORT_PREVIEW_STALE' THEN RAISE; END IF;
  END;

  SELECT updated_at INTO saved_updated_at FROM public.courses WHERE id = source_uuid::text;
  preview := public.app_course_import(lesson_import, actor_id, added_lesson);
  PERFORM public.app_course_import(lesson_import, actor_id, added_lesson, preview->>'preview_token');
  IF (SELECT updated_at FROM public.courses WHERE id = source_uuid::text) <= saved_updated_at OR
     (SELECT revision FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM saved_revision + 2 OR
     NOT EXISTS (SELECT FROM public.course_lesson_locales WHERE course_id = source_uuid::text AND lesson_id = 'L2' AND locale = 'vi')
    THEN RAISE EXCEPTION 'Missing lesson translation was treated as a no-op'; END IF;

  SELECT updated_at INTO saved_updated_at FROM public.courses WHERE id = source_uuid::text;
  preview := public.app_course_import(stale_import, actor_id, added_lesson);
  PERFORM public.app_course_import(stale_import, actor_id, added_lesson, preview->>'preview_token');
  IF (SELECT updated_at FROM public.courses WHERE id = source_uuid::text) IS DISTINCT FROM saved_updated_at OR
     (SELECT revision FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM saved_revision + 2
    THEN RAISE EXCEPTION 'Replay of populated locales touched the draft'; END IF;

  replay := jsonb_set(added_lesson, '{course_locales}',
    (added_lesson->'course_locales') || '[{"locale":"es","data":{"title":"Borrador"}}]'::jsonb);
  preview := public.app_course_import(locale_import, actor_id, replay);
  committed := public.app_course_import(locale_import, actor_id, replay, preview->>'preview_token');
  IF committed->'locales' IS DISTINCT FROM '["en","es","vi"]'::jsonb OR
     (SELECT updated_at FROM public.courses WHERE id = source_uuid::text) <= saved_updated_at OR
     (SELECT revision FROM public.app_course_import_sources WHERE source_id = source_uuid) IS DISTINCT FROM saved_revision + 3 OR
     NOT EXISTS (SELECT FROM public.course_locales WHERE course_id = source_uuid::text AND locale = 'es')
    THEN RAISE EXCEPTION 'Locale-only append failed'; END IF;
END;
$$;

SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;

BEGIN;
DO $$
DECLARE
  admin_id uuid := gen_random_uuid();
  ordinary_id uuid := gen_random_uuid();
  source_uuid uuid := gen_random_uuid();
  preview jsonb;
  committed jsonb;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (admin_id, 'release-admin@corelia.local'), (ordinary_id, 'release-learner@corelia.local');
  UPDATE public.profiles SET role = 'admin' WHERE id = admin_id;
  INSERT INTO public.courses (id,instructor_id,slug,published,data)
  VALUES (source_uuid::text, admin_id, 'app-course-release-test', false,
     '{"title":"Release test","is_updating":true,"i18n":{"primary_content_locale":"en","supported_locales":["en"]}}');
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{}');
    RAISE EXCEPTION 'unmanaged draft accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_TARGET_NOT_MANAGED' THEN RAISE; END IF;
  END;
  INSERT INTO public.app_course_import_sources(source_id, course_id) VALUES (source_uuid, source_uuid::text);
  INSERT INTO public.course_sections (id,course_id) VALUES ('S1',source_uuid::text);
  INSERT INTO public.course_lessons (id,section_id,course_id,published) VALUES ('L1','S1',source_uuid::text,true);
  BEGIN
    PERFORM public.app_course_release(ordinary_id, source_uuid, '{}');
    RAISE EXCEPTION 'non-admin accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    IF SQLERRM <> 'ADMIN_REQUIRED' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{}');
    RAISE EXCEPTION 'incomplete course accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_COURSE_INCOMPLETE' THEN RAISE; END IF;
  END;
  UPDATE public.courses SET data=jsonb_set(data,'{is_updating}','false') WHERE id=source_uuid::text;
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{}');
    RAISE EXCEPTION 'draft without a final assignment passed release preview';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_FINAL_ASSIGNMENT_REQUIRED' THEN RAISE; END IF;
  END;
  UPDATE public.courses SET data = data || '{
    "final_assignment_title":"Build a working project",
    "final_assignment_description":"Apply the course concepts.",
    "final_assignment_instructions":"Submit the project repository.",
    "final_assignment_fields":["github_url"]
  }'::jsonb WHERE id = source_uuid::text;
  preview := public.app_course_release(admin_id, source_uuid, '{}');
  UPDATE public.courses SET data = jsonb_set(data, '{final_assignment_title}', '"\t  "')
    WHERE id = source_uuid::text;
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{}', preview->>'preview_token');
    RAISE EXCEPTION 'draft with a blank final assignment title passed release commit';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_FINAL_ASSIGNMENT_REQUIRED' THEN RAISE; END IF;
  END;
  IF (SELECT published FROM public.courses WHERE id = source_uuid::text)
    THEN RAISE EXCEPTION 'rejected release published the draft'; END IF;
  UPDATE public.courses SET data = jsonb_set(data, '{final_assignment_title}', '"Build a working project"')
    WHERE id = source_uuid::text;
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{vi}');
    RAISE EXCEPTION 'missing translation accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_LOCALES_INCOMPLETE' THEN RAISE; END IF;
  END;
  preview := public.app_course_release(admin_id, source_uuid, '{}');
  IF preview->>'state' <> 'preview' OR (SELECT published FROM public.courses WHERE id=source_uuid::text)
    THEN RAISE EXCEPTION 'release preview changed course'; END IF;
  UPDATE public.app_course_import_sources SET revision = revision + 1 WHERE source_id=source_uuid;
  BEGIN
    PERFORM public.app_course_release(admin_id, source_uuid, '{}', preview->>'preview_token');
    RAISE EXCEPTION 'stale release preview accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_PREVIEW_STALE' THEN RAISE; END IF;
  END;
  preview := public.app_course_release(admin_id, source_uuid, '{}');
  committed := public.app_course_release(admin_id, source_uuid, '{}', preview->>'preview_token');
  IF committed->>'state' <> 'released' OR
     (SELECT published FROM public.courses WHERE id = source_uuid::text) IS DISTINCT FROM true OR
     (public.app_course_release(admin_id, source_uuid, '{}', preview->>'preview_token')->>'state') <> 'already_released'
    THEN RAISE EXCEPTION 'release or retry failed'; END IF;
END;
$$;
ROLLBACK;

BEGIN;
DO $$
DECLARE
  actor uuid := gen_random_uuid();
  source uuid := gen_random_uuid();
  first_id uuid := gen_random_uuid();
  update_id uuid := gen_random_uuid();
  conflict_id uuid := gen_random_uuid();
  wrong_id uuid := gen_random_uuid();
  baseline_id uuid := gen_random_uuid();
  body jsonb;
  patch jsonb;
  preview jsonb;
  committed jsonb;
BEGIN
  INSERT INTO auth.users(id,email) VALUES (actor,'draft-revision@corelia.local');
  UPDATE public.profiles SET role='admin' WHERE id=actor;
  INSERT INTO public.app_course_imports(id,actor,digest,bytes,update_draft_id) VALUES
    (first_id,actor,repeat('a',64),1,NULL),(update_id,actor,repeat('b',64),1,source),
    (conflict_id,actor,repeat('c',64),1,source),(wrong_id,actor,repeat('d',64),1,gen_random_uuid()),
    (baseline_id,actor,repeat('f',64),1,NULL);
  body := jsonb_build_object('source_id',source,'slug','managed-draft-revision',
    'primary_locale','en','course','{"title":"Draft","is_updating":false}'::jsonb,
    'stuck_lessons','[]'::jsonb,'course_locales','[{"locale":"vi","data":{"title":"Khóa"}}]'::jsonb,
    'section_locales','[]'::jsonb,
    'lesson_locales','[{"locale":"vi","lesson_id":"l1","data":{"title":"Bản cũ"}}]'::jsonb,
    'phases',jsonb_build_array(jsonb_build_object('id','phase1','digest',repeat('e',64),
      'sections','[{"id":"s1","sort_order":0,"data":{"title":"Section"}}]'::jsonb,
      'lessons','[{"id":"l1","section_id":"s1","sort_order":0,"published":true,"data":{"title":"Old"}},{"id":"l2","section_id":"s1","sort_order":1,"published":true,"data":{"title":"Other"}}]'::jsonb,
      'questions','[]'::jsonb)));
  preview := public.app_course_import(first_id,actor,body);
  PERFORM public.app_course_import(first_id,actor,body,preview->>'preview_token');
  patch := jsonb_set(jsonb_set(body,'{phases,0,lessons,0,data,title}','"New"'),
    '{lesson_locales,0,data,title}','"Bản mới"');
  -- Older drafts establish the baseline by re-importing the original matching bundle.
  UPDATE public.app_course_import_sources SET draft_baseline='{}' WHERE source_id=source;
  BEGIN
    PERFORM public.app_course_import(update_id,actor,patch);
    RAISE EXCEPTION 'Draft without a baseline accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRAFT_UPDATE_BASELINE_REQUIRED' THEN RAISE; END IF;
  END;
  preview := public.app_course_import(baseline_id,actor,body);
  PERFORM public.app_course_import(baseline_id,actor,body,preview->>'preview_token');
  BEGIN
    PERFORM public.app_course_import(wrong_id,actor,patch);
    RAISE EXCEPTION 'Different target accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRAFT_UPDATE_TARGET_MISMATCH' THEN RAISE; END IF;
  END;
  UPDATE public.course_lessons SET data=jsonb_set(data,'{title}','"Edited independently"')
    WHERE course_id=source::text AND id='l2';
  preview := public.app_course_import(update_id,actor,patch);
  IF NOT (preview->'changes' @> '["lesson:l1","lesson_locale:l1:vi"]'::jsonb) OR
    jsonb_array_length(preview->'changes') <> 2 OR
    (SELECT data->>'title' FROM public.course_lessons WHERE course_id=source::text AND id='l1') <> 'Old'
    THEN RAISE EXCEPTION 'Draft preview wrote content or reported the wrong changes'; END IF;

  committed := public.app_course_import(update_id,actor,patch,preview->>'preview_token');
  IF public.app_course_import(update_id,actor,patch,preview->>'preview_token') IS DISTINCT FROM committed OR
    (SELECT data->>'title' FROM public.course_lessons WHERE course_id=source::text AND id='l1') IS DISTINCT FROM 'New' OR
    (SELECT data->>'title' FROM public.course_lessons WHERE course_id=source::text AND id='l2') IS DISTINCT FROM 'Edited independently' OR
    (SELECT data->>'title' FROM public.course_lesson_locales WHERE course_id=source::text AND lesson_id='l1' AND locale='vi') IS DISTINCT FROM 'Bản mới' OR
    (SELECT published FROM public.courses WHERE id=source::text) IS DISTINCT FROM false
    THEN RAISE EXCEPTION 'Draft update changed the wrong rows or retry failed'; END IF;

  patch := jsonb_set(patch,'{phases,0,lessons,0,data,title}','"Next"');
  preview := public.app_course_import(conflict_id,actor,patch);
  UPDATE public.course_lessons SET data=jsonb_set(data,'{title}','"Editor new title"')
    WHERE course_id=source::text AND id='l1';
  BEGIN
    PERFORM public.app_course_import(conflict_id,actor,patch,preview->>'preview_token');
    RAISE EXCEPTION 'Editor conflict accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRAFT_UPDATE_EDITOR_CONFLICT' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.app_course_import(conflict_id,actor,patch #- '{phases,0,lessons,1}');
    RAISE EXCEPTION 'Structural deletion accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRAFT_UPDATE_STRUCTURE_CHANGED' THEN RAISE; END IF;
  END;
END;
$$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;

BEGIN;
DO $$
DECLARE
  actor uuid := gen_random_uuid();
  source uuid := gen_random_uuid();
  p1_id uuid := gen_random_uuid();
  p2_id uuid := gen_random_uuid();
  fa_id uuid := gen_random_uuid();
  fa_conflict_id uuid := gen_random_uuid();
  body jsonb;
  patch jsonb;
  preview jsonb;
  committed jsonb;
  rel_preview jsonb;
BEGIN
  INSERT INTO auth.users(id,email) VALUES (actor,'multiphase-fa-release@corelia.local');
  UPDATE public.profiles SET role='admin' WHERE id=actor;
  INSERT INTO public.app_course_imports(id,actor,digest,bytes,update_draft_id) VALUES
    (p1_id,actor,repeat('a',64),1,NULL),
    (p2_id,actor,repeat('b',64),1,NULL),
    (fa_id,actor,repeat('c',64),1,source),
    (fa_conflict_id,actor,repeat('d',64),1,source);
  body := jsonb_build_object('source_id',source,'slug','multiphase-fa-release',
    'primary_locale','en','course','{"title":"Draft","is_updating":true}'::jsonb,
    'stuck_lessons','[]'::jsonb,'course_locales','[]'::jsonb,
    'section_locales','[]'::jsonb,'lesson_locales','[]'::jsonb,
    'phases',jsonb_build_array(jsonb_build_object('id','phase1','digest',repeat('e',64),
      'sections','[{"id":"s1","sort_order":0,"data":{"title":"Section 1"}}]'::jsonb,
      'lessons','[{"id":"l1","section_id":"s1","sort_order":0,"published":true,"data":{"title":"L1"}},{"id":"l2","section_id":"s1","sort_order":1,"published":true,"data":{"title":"L2"}}]'::jsonb,
      'questions','[]'::jsonb)));
  preview := public.app_course_import(p1_id,actor,body);
  PERFORM public.app_course_import(p1_id,actor,body,preview->>'preview_token');

  -- App Editor edits title and l2 after p1 -> ordinary import adds p2 + final_assignment -> update-draft on lesson & final_assignment still succeeds.
  UPDATE public.courses SET data=jsonb_set(data,'{title}','"Editor Title"') WHERE id=source::text;
  UPDATE public.course_lessons SET data=jsonb_set(data,'{title}','"Editor L2"') WHERE course_id=source::text AND id='l2';

  patch := jsonb_set(body,'{course,is_updating}','false');
  patch := jsonb_set(patch,'{course,final_assignment_title}','"Capstone"');
  patch := jsonb_set(patch,'{course,learning_outcomes}','["Outcome 1"]');
  patch := jsonb_set(patch,'{phases}',(patch->'phases') || jsonb_build_object(
    'id','phase2','digest',repeat('f',64),
    'sections','[{"id":"s2","sort_order":1,"data":{"title":"Section 2"}}]'::jsonb,
    'lessons','[{"id":"l3","section_id":"s2","sort_order":0,"published":true,"data":{"title":"L3"}}]'::jsonb,
    'questions','[]'::jsonb));
  preview := public.app_course_import(p2_id,actor,patch);
  PERFORM public.app_course_import(p2_id,actor,patch,preview->>'preview_token');

  patch := jsonb_set(patch,'{phases,0,lessons,0,data,title}','"Updated after editor title"');
  patch := jsonb_set(patch,'{course,final_assignment_description}','"Build and submit"');
  preview := public.app_course_import(fa_id,actor,patch);
  IF NOT (preview->'changes' @> '["course:final_assignment","lesson:l1"]'::jsonb) OR
     NOT (preview->'editor_changes' @> '["course:metadata","lesson:l2"]'::jsonb)
    THEN RAISE EXCEPTION 'Expected editor_changes and final_assignment diff missing: %', preview; END IF;
  committed := public.app_course_import(fa_id,actor,patch,preview->>'preview_token');
  IF (SELECT data->>'final_assignment_description' FROM public.courses WHERE id=source::text) IS DISTINCT FROM 'Build and submit' OR
     (SELECT data->>'title' FROM public.courses WHERE id=source::text) IS DISTINCT FROM 'Editor Title'
    THEN RAISE EXCEPTION 'Final assignment update or editor title preservation failed'; END IF;

  UPDATE public.courses SET data=jsonb_set(data,'{final_assignment_title}','"Editor Capstone"') WHERE id=source::text;
  patch := jsonb_set(patch,'{course,final_assignment_title}','"Local Capstone"');
  BEGIN
    PERFORM public.app_course_import(fa_conflict_id,actor,patch);
    RAISE EXCEPTION 'Final assignment editor conflict accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRAFT_UPDATE_EDITOR_CONFLICT' THEN RAISE; END IF;
  END;

  -- Release preview surfaces live editor_changes and invalidates token if editor modifies another lesson afterwards.
  rel_preview := public.app_course_release(actor,source,'{}');
  IF rel_preview->>'baseline_missing' <> 'false' OR
     NOT (rel_preview->'editor_changes' @> '["course:final_assignment","course:metadata","lesson:l2"]'::jsonb)
    THEN RAISE EXCEPTION 'Release preview missed live editor_changes: %', rel_preview; END IF;
  UPDATE public.course_lessons SET data=jsonb_set(data,'{title}','"Changed right before release"')
    WHERE course_id=source::text AND id='l2';
  BEGIN
    PERFORM public.app_course_release(actor,source,'{}',rel_preview->>'preview_token');
    RAISE EXCEPTION 'Release accepted stale editor snapshot';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RELEASE_PREVIEW_STALE' THEN RAISE; END IF;
  END;
END;
$$;
SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
