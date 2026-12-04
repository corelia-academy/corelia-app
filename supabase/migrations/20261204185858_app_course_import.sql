-- App MCP imports only create and extend drafts managed by this import path.
CREATE TABLE public.app_course_import_sources (
  source_id uuid PRIMARY KEY,
  course_id text NOT NULL UNIQUE REFERENCES public.courses(id) ON DELETE CASCADE,
  phases jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision integer NOT NULL DEFAULT 0
);

CREATE TABLE public.app_course_imports (
  id uuid PRIMARY KEY,
  actor uuid NOT NULL REFERENCES public.profiles(id),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 12582912),
  created_at timestamptz NOT NULL DEFAULT now(),
  result jsonb
);

ALTER TABLE public.app_course_import_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_course_imports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_course_import_sources, public.app_course_imports FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.app_course_imports TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('app-course-imports', 'app-course-imports', false, 12582912, ARRAY['application/json']);

CREATE FUNCTION private.app_course_import(
  p_id uuid, p_actor uuid, p_payload jsonb, p_expected text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_import public.app_course_imports%ROWTYPE;
  v_source public.app_course_import_sources%ROWTYPE;
  v_course public.courses%ROWTYPE;
  v_source_id uuid := (p_payload->>'source_id')::uuid;
  v_course_id text := v_source_id::text;
  v_slug text := p_payload->>'slug';
  v_owner_name text;
  v_phases jsonb := '{}'::jsonb;
  v_new_phases jsonb := '[]'::jsonb;
  v_phase jsonb;
  v_phase_id text;
  v_existing text;
  v_token text;
  v_result jsonb;
  v_sections integer := 0;
  v_lessons integer := 0;
  v_questions integer := 0;
  v_locales text[];
BEGIN
  SELECT coalesce(nullif(btrim(full_name), ''), 'Corelia') INTO v_owner_name
  FROM public.profiles WHERE id = p_actor AND role = 'admin';
  IF NOT FOUND THEN RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE = '42501'; END IF;

  SELECT * INTO v_import FROM public.app_course_imports WHERE id = p_id AND actor = p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'IMPORT_NOT_FOUND'; END IF;
  IF v_import.result IS NOT NULL THEN RETURN v_import.result; END IF;
  IF v_import.created_at < now() - interval '2 hours' THEN RAISE EXCEPTION 'IMPORT_EXPIRED'; END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_course_id, 0));
  SELECT * INTO v_source FROM public.app_course_import_sources WHERE source_id = v_source_id FOR UPDATE;
  SELECT * INTO v_course FROM public.courses WHERE id = v_course_id FOR UPDATE;
  SELECT id INTO v_existing FROM public.courses WHERE slug = v_slug AND id <> v_course_id;
  IF v_existing IS NOT NULL THEN RAISE EXCEPTION 'COURSE_SLUG_CONFLICT' USING DETAIL = v_existing; END IF;
  IF v_source.source_id IS NULL AND v_course.id IS NOT NULL THEN RAISE EXCEPTION 'COURSE_ID_CONFLICT'; END IF;
  IF v_source.source_id IS NOT NULL AND (v_course.slug <> v_slug OR v_course.published OR v_course.archived_at IS NOT NULL)
    THEN RAISE EXCEPTION 'IMPORT_TARGET_MUST_BE_DRAFT'; END IF;
  IF v_source.source_id IS NOT NULL AND
     (v_course.data #>> '{i18n,primary_content_locale}') IS DISTINCT FROM (p_payload->>'primary_locale')
    THEN RAISE EXCEPTION 'PRIMARY_LOCALE_CONFLICT'; END IF;

  v_phases := coalesce(v_source.phases, '{}'::jsonb);
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(v_phases) AS old(id)
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'phases') AS phase WHERE phase->>'id' = old.id)
  ) THEN RAISE EXCEPTION 'IMPORT_MISSING_PREVIOUS_PHASE'; END IF;

  FOR v_phase IN SELECT value FROM jsonb_array_elements(p_payload->'phases') LOOP
    v_phase_id := v_phase->>'id';
    IF v_phases ? v_phase_id THEN
      IF v_phases->>v_phase_id IS DISTINCT FROM v_phase->>'digest'
        THEN RAISE EXCEPTION 'IMPORTED_PHASE_CONFLICT' USING DETAIL = v_phase_id; END IF;
    ELSE
      v_new_phases := v_new_phases || to_jsonb(v_phase_id);
      v_phases := v_phases || jsonb_build_object(v_phase_id, v_phase->>'digest');
      v_sections := v_sections + jsonb_array_length(v_phase->'sections');
      v_lessons := v_lessons + jsonb_array_length(v_phase->'lessons');
      v_questions := v_questions + jsonb_array_length(v_phase->'questions');
    END IF;
  END LOOP;

  SELECT ARRAY(
    SELECT locale FROM (
      SELECT value AS locale FROM jsonb_array_elements_text(coalesce(v_course.data #> '{i18n,supported_locales}', '[]'::jsonb))
      UNION SELECT p_payload->>'primary_locale'
      UNION SELECT x->>'locale' FROM jsonb_array_elements(p_payload->'course_locales') x
    ) l ORDER BY locale
  ) INTO v_locales;

  v_token := md5(concat_ws('|', p_id, v_import.digest, coalesce(v_source.revision, 0), v_course.updated_at));
  v_result := jsonb_build_object(
    'course_id', v_course_id, 'slug', v_slug, 'published', false,
    'phases', v_new_phases, 'sections', v_sections, 'lessons', v_lessons, 'questions', v_questions,
    'locales', to_jsonb(v_locales), 'preview_token', v_token, 'stuck_lessons', p_payload->'stuck_lessons',
    'editor_path', '/learn/instructor/courses/' || v_course_id || '/edit'
  );
  IF p_expected IS NULL THEN RETURN v_result || jsonb_build_object('state', 'preview'); END IF;
  IF p_expected <> v_token THEN RAISE EXCEPTION 'IMPORT_PREVIEW_STALE'; END IF;

  IF v_source.source_id IS NULL THEN
    INSERT INTO public.courses (id, slug, instructor_id, published, data)
    VALUES (v_course_id, v_slug, p_actor, false,
      ((p_payload->'course') - ARRAY['instructors','co_instructor_permissions','owner_type','published','instructor_id','i18n','has_certificate'])
      || jsonb_build_object('slug', v_slug, 'owner_type', 'corelia', 'instructor_name', v_owner_name,
        'i18n', jsonb_build_object('primary_content_locale', p_payload->>'primary_locale', 'supported_locales', v_locales)));
    INSERT INTO public.app_course_import_sources (source_id, course_id) VALUES (v_source_id, v_course_id);
  ELSE
    UPDATE public.courses SET
      data = data || CASE WHEN jsonb_array_length(v_new_phases) > 0 THEN jsonb_strip_nulls(jsonb_build_object(
        'learning_outcomes', p_payload->'course'->'learning_outcomes',
        'is_updating', p_payload->'course'->'is_updating',
        'final_assignment_title', p_payload->'course'->'final_assignment_title',
        'final_assignment_description', p_payload->'course'->'final_assignment_description',
        'final_assignment_instructions', p_payload->'course'->'final_assignment_instructions',
        'final_assignment_fields', p_payload->'course'->'final_assignment_fields'
      )) ELSE '{}'::jsonb END
      || jsonb_build_object('i18n', coalesce(data->'i18n', '{}'::jsonb) || jsonb_build_object('supported_locales', v_locales)),
      updated_at = clock_timestamp()
    WHERE id = v_course_id;
  END IF;

  FOR v_phase IN SELECT value FROM jsonb_array_elements(p_payload->'phases') LOOP
    CONTINUE WHEN NOT (v_new_phases ? (v_phase->>'id'));
    INSERT INTO public.course_sections (course_id, id, sort_order, data)
      SELECT v_course_id, x.id, x.sort_order, x.data
      FROM jsonb_to_recordset(v_phase->'sections') AS x(id text, sort_order int, data jsonb);
    INSERT INTO public.course_lessons (course_id, id, section_id, sort_order, data, published)
      SELECT v_course_id, x.id, x.section_id, x.sort_order, x.data, x.published
      FROM jsonb_to_recordset(v_phase->'lessons') AS x(id text, section_id text, sort_order int, data jsonb, published bool);
    INSERT INTO public.course_section_questions (id, course_id, lesson_id, sort_order, data)
      SELECT x.id, v_course_id, x.lesson_id, x.sort_order, x.data
      FROM jsonb_to_recordset(v_phase->'questions') AS x(id text, lesson_id text, sort_order int, data jsonb);
  END LOOP;

  INSERT INTO public.course_locales (course_id, locale, data)
    SELECT v_course_id, x.locale, x.data FROM jsonb_to_recordset(p_payload->'course_locales') AS x(locale text, data jsonb)
  ON CONFLICT (course_id, locale) DO UPDATE SET data = public.course_locales.data ||
    CASE WHEN jsonb_array_length(v_new_phases) > 0 THEN
      (EXCLUDED.data - ARRAY['title','description','short_description','updated_at']) ELSE '{}'::jsonb END;
  INSERT INTO public.course_section_locales (course_id, section_id, locale, data)
    SELECT v_course_id, x.section_id, x.locale, x.data
    FROM jsonb_to_recordset(p_payload->'section_locales') AS x(section_id text, locale text, data jsonb)
    ON CONFLICT (course_id, section_id, locale) DO NOTHING;
  INSERT INTO public.course_lesson_locales (course_id, lesson_id, locale, data)
    SELECT v_course_id, x.lesson_id, x.locale, x.data
    FROM jsonb_to_recordset(p_payload->'lesson_locales') AS x(lesson_id text, locale text, data jsonb)
    ON CONFLICT (course_id, lesson_id, locale) DO NOTHING;

  UPDATE public.app_course_import_sources SET phases = v_phases, revision = revision + 1 WHERE source_id = v_source_id;
  v_result := (v_result - 'preview_token') || jsonb_build_object('state', 'imported');
  UPDATE public.app_course_imports SET result = v_result WHERE id = p_id;
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.app_course_import(p_id uuid, p_actor uuid, p_payload jsonb, p_expected text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$ SELECT private.app_course_import(p_id, p_actor, p_payload, p_expected); $$;

REVOKE ALL ON FUNCTION private.app_course_import(uuid, uuid, jsonb, text),
  public.app_course_import(uuid, uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO service_role;
GRANT EXECUTE ON FUNCTION private.app_course_import(uuid, uuid, jsonb, text),
  public.app_course_import(uuid, uuid, jsonb, text) TO service_role;
