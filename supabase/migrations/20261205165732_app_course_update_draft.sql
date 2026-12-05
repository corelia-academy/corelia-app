ALTER TABLE public.app_course_imports ADD COLUMN update_draft_id uuid;
ALTER TABLE public.app_course_import_sources ADD COLUMN draft_baseline jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Keys identify rows independently of the order of JSON arrays in the bundle.
CREATE FUNCTION private.app_course_draft_rows(p_payload jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = ''
AS $$
  SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
  FROM (
    SELECT 'section:' || (r->>'id') AS key, r AS value
      FROM jsonb_array_elements(p_payload->'phases') p CROSS JOIN LATERAL jsonb_array_elements(p->'sections') r
    UNION ALL SELECT 'lesson:' || (r->>'id'), r
      FROM jsonb_array_elements(p_payload->'phases') p CROSS JOIN LATERAL jsonb_array_elements(p->'lessons') r
    UNION ALL SELECT 'question:' || (r->>'id'), r
      FROM jsonb_array_elements(p_payload->'phases') p CROSS JOIN LATERAL jsonb_array_elements(p->'questions') r
    UNION ALL SELECT 'course_locale:' || (r->>'locale'), r
      FROM jsonb_array_elements(p_payload->'course_locales') r
    UNION ALL SELECT 'section_locale:' || (r->>'section_id') || ':' || (r->>'locale'), r
      FROM jsonb_array_elements(p_payload->'section_locales') r
    UNION ALL SELECT 'lesson_locale:' || (r->>'lesson_id') || ':' || (r->>'locale'), r
      FROM jsonb_array_elements(p_payload->'lesson_locales') r
    UNION ALL SELECT 'phase:' || (p->>'id'), jsonb_build_object(
      'sections',ARRAY(SELECT r->>'id' FROM jsonb_array_elements(p->'sections') r ORDER BY r->>'id'),
      'lessons',ARRAY(SELECT r->>'id' FROM jsonb_array_elements(p->'lessons') r ORDER BY r->>'id'),
      'questions',ARRAY(SELECT r->>'id' FROM jsonb_array_elements(p->'questions') r ORDER BY r->>'id'))
      FROM jsonb_array_elements(p_payload->'phases') p
    UNION ALL SELECT 'course:metadata', (p_payload->'course') - 'is_updating' - 'has_sections'
    UNION ALL SELECT 'course:state', jsonb_build_object('is_updating', p_payload->'course'->'is_updating')
  ) rows;
$$;

-- Row locks also protect against writes from the editor, which does not take the import lock.
CREATE FUNCTION private.app_course_draft_row(p_course text, p_key text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = ''
AS $$
DECLARE
  v_id text := split_part(p_key, ':', 2);
  v_locale text := split_part(p_key, ':', 3);
  v_row jsonb;
BEGIN
  CASE split_part(p_key, ':', 1)
    WHEN 'section' THEN
      SELECT jsonb_build_object('id',id,'data',data,'sort_order',sort_order) INTO v_row FROM public.course_sections
        WHERE course_id=p_course AND id=v_id FOR UPDATE;
    WHEN 'lesson' THEN
      SELECT jsonb_build_object('id',id,'data',data,'published',published,'section_id',section_id,'sort_order',sort_order)
        INTO v_row FROM public.course_lessons WHERE course_id=p_course AND id=v_id AND archived_at IS NULL FOR UPDATE;
    WHEN 'question' THEN
      SELECT jsonb_build_object('id',id,'data',data,'lesson_id',lesson_id,'sort_order',sort_order)
        INTO v_row FROM public.course_section_questions WHERE course_id=p_course AND id=v_id FOR UPDATE;
    WHEN 'course_locale' THEN
      SELECT jsonb_build_object('locale',locale,'data',data) INTO v_row FROM public.course_locales
        WHERE course_id=p_course AND locale=v_id FOR UPDATE;
    WHEN 'section_locale' THEN
      SELECT jsonb_build_object('section_id',section_id,'locale',locale,'data',data) INTO v_row
        FROM public.course_section_locales WHERE course_id=p_course AND section_id=v_id AND locale=v_locale FOR UPDATE;
    WHEN 'lesson_locale' THEN
      SELECT jsonb_build_object('lesson_id',lesson_id,'locale',locale,'data',data) INTO v_row
        FROM public.course_lesson_locales WHERE course_id=p_course AND lesson_id=v_id AND locale=v_locale FOR UPDATE;
    WHEN 'course' THEN
      IF v_id = 'metadata' THEN
        SELECT (SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) FROM jsonb_each(data)
          WHERE key IN ('title','description','short_description','level','learning_outcomes','thumbnail_url',
            'final_assignment_title','final_assignment_description','final_assignment_instructions','final_assignment_fields'))
          INTO v_row FROM public.courses WHERE id=p_course FOR UPDATE;
      ELSE
        SELECT jsonb_build_object('is_updating',data->'is_updating') INTO v_row FROM public.courses
          WHERE id=p_course FOR UPDATE;
      END IF;
    ELSE RAISE EXCEPTION 'INVALID_DRAFT_ROW';
  END CASE;
  RETURN v_row;
END;
$$;

CREATE FUNCTION private.app_course_apply_bundle(p_id uuid, p_actor uuid, p_payload jsonb, p_expected text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_session public.app_course_imports%ROWTYPE;
  v_source public.app_course_import_sources%ROWTYPE;
  v_course public.courses%ROWTYPE;
  v_course_id text := (p_payload->>'source_id')::uuid::text;
  v_result jsonb;
  v_rows jsonb;
  v_changed jsonb := '{}'::jsonb;
  v_baseline jsonb;
  v_current jsonb;
  v_phase jsonb;
  v_phases jsonb := '{}'::jsonb;
  v_row record;
  v_token text;
BEGIN
  IF NOT EXISTS (SELECT FROM public.profiles WHERE id=p_actor AND role='admin')
    THEN RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_session FROM public.app_course_imports WHERE id=p_id AND actor=p_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'IMPORT_NOT_FOUND'; END IF;
  IF v_session.result IS NOT NULL THEN RETURN v_session.result; END IF;
  IF v_session.created_at < now() - interval '2 hours' THEN RAISE EXCEPTION 'IMPORT_EXPIRED'; END IF;

  IF v_session.update_draft_id IS NULL THEN
    v_result := private.app_course_import(p_id, p_actor, p_payload, p_expected);
    IF p_expected IS NULL OR v_result->>'state' <> 'imported' THEN RETURN v_result; END IF;
    SELECT draft_baseline INTO v_baseline FROM public.app_course_import_sources WHERE course_id=v_course_id;
    -- An ordinary import can establish a baseline only for rows it can prove match the bundle.
    FOR v_row IN SELECT * FROM jsonb_each(private.app_course_draft_rows(p_payload)) ORDER BY key LOOP
      IF v_row.key LIKE 'phase:%' THEN
        v_baseline := v_baseline || jsonb_build_object(v_row.key, v_row.value);
      ELSIF (NOT (v_baseline ? v_row.key) OR v_row.key LIKE 'course:%' OR v_row.key LIKE 'course_locale:%') AND
            private.app_course_draft_row(v_course_id, v_row.key) IS NOT DISTINCT FROM v_row.value THEN
        v_baseline := v_baseline || jsonb_build_object(v_row.key, v_row.value);
      END IF;
    END LOOP;
    UPDATE public.app_course_import_sources SET draft_baseline=v_baseline
      WHERE course_id=v_course_id AND draft_baseline IS DISTINCT FROM v_baseline;
    RETURN v_result;
  END IF;

  IF v_session.update_draft_id::text <> v_course_id THEN RAISE EXCEPTION 'DRAFT_UPDATE_TARGET_MISMATCH'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_course_id,0));
  SELECT * INTO v_source FROM public.app_course_import_sources WHERE source_id=v_session.update_draft_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'DRAFT_UPDATE_TARGET_NOT_MANAGED'; END IF;
  SELECT * INTO STRICT v_course FROM public.courses WHERE id=v_course_id FOR UPDATE;
  IF v_course.published OR v_course.archived_at IS NOT NULL OR v_course.slug IS DISTINCT FROM (p_payload->>'slug')
    THEN RAISE EXCEPTION 'IMPORT_TARGET_MUST_BE_DRAFT'; END IF;
  IF (v_course.data #>> '{i18n,primary_content_locale}') IS DISTINCT FROM (p_payload->>'primary_locale')
    THEN RAISE EXCEPTION 'PRIMARY_LOCALE_CONFLICT'; END IF;
  IF p_payload->'stuck_lessons' IS DISTINCT FROM '[]'::jsonb OR EXISTS (
    SELECT FROM jsonb_array_elements(p_payload->'phases') p CROSS JOIN LATERAL jsonb_array_elements(p->'lessons') l
    WHERE l->'published' IS DISTINCT FROM 'true'::jsonb
  ) THEN RAISE EXCEPTION 'DRAFT_UPDATE_REQUIRES_REVIEWED_LESSONS'; END IF;

  v_rows := private.app_course_draft_rows(p_payload);
  v_baseline := v_source.draft_baseline;
  IF v_baseline = '{}'::jsonb THEN RAISE EXCEPTION 'DRAFT_UPDATE_BASELINE_REQUIRED'; END IF;
  FOR v_phase IN SELECT value FROM jsonb_array_elements(p_payload->'phases') LOOP
    IF NOT (v_source.phases ? (v_phase->>'id')) THEN RAISE EXCEPTION 'DRAFT_UPDATE_STRUCTURE_CHANGED'; END IF;
    v_phases := v_phases || jsonb_build_object(v_phase->>'id',jsonb_build_object(
      'source',v_phase->>'digest',
      'content',encode(sha256(convert_to((v_phase-'id'-'digest')::text,'UTF8')),'hex')));
  END LOOP;
  IF EXISTS (SELECT FROM jsonb_object_keys(v_source.phases) phase(id) WHERE NOT (v_phases ? phase.id)) OR
     EXISTS (SELECT FROM jsonb_object_keys(v_baseline) baseline(key) WHERE NOT (v_rows ? baseline.key))
    THEN RAISE EXCEPTION 'DRAFT_UPDATE_STRUCTURE_CHANGED'; END IF;

  FOR v_row IN SELECT * FROM jsonb_each(v_rows) ORDER BY key LOOP
    IF NOT (v_baseline ? v_row.key) THEN RAISE EXCEPTION 'DRAFT_UPDATE_BASELINE_REQUIRED' USING DETAIL=v_row.key; END IF;
    IF v_row.value IS NOT DISTINCT FROM v_baseline->v_row.key THEN CONTINUE; END IF;
    IF v_row.key = 'course:metadata' THEN RAISE EXCEPTION 'DRAFT_UPDATE_COURSE_METADATA_CHANGED'; END IF;
    IF (v_row.value - 'data' - 'published' - 'is_updating') IS DISTINCT FROM
       ((v_baseline->v_row.key) - 'data' - 'published' - 'is_updating')
      THEN RAISE EXCEPTION 'DRAFT_UPDATE_STRUCTURE_CHANGED' USING DETAIL=v_row.key; END IF;
    v_current := private.app_course_draft_row(v_course_id, v_row.key);
    IF v_current IS DISTINCT FROM v_baseline->v_row.key
      THEN RAISE EXCEPTION 'DRAFT_UPDATE_EDITOR_CONFLICT' USING DETAIL=v_row.key; END IF;
    v_changed := v_changed || jsonb_build_object(v_row.key, v_row.value);
  END LOOP;

  v_token := md5(jsonb_build_array(p_id,v_session.digest,v_source.revision,v_course.updated_at,v_changed)::text);
  v_result := jsonb_build_object('course_id',v_course_id,'slug',v_course.slug,'published',false,
    'changes',(SELECT coalesce(jsonb_agg(key ORDER BY key),'[]'::jsonb) FROM jsonb_object_keys(v_changed) AS changes(key)),
    'editor_path','/learn/instructor/courses/' || v_course_id || '/edit');
  IF p_expected IS NULL THEN RETURN v_result || jsonb_build_object('state','preview','preview_token',v_token); END IF;
  IF p_expected <> v_token THEN RAISE EXCEPTION 'IMPORT_PREVIEW_STALE'; END IF;

  FOR v_row IN SELECT key,value,split_part(key,':',2) AS id,split_part(key,':',3) AS lang
    FROM jsonb_each(v_changed) ORDER BY key LOOP
    CASE split_part(v_row.key, ':', 1)
      WHEN 'course' THEN
        UPDATE public.courses SET data=jsonb_set(data,'{is_updating}',v_row.value->'is_updating') WHERE id=v_course_id;
      WHEN 'section' THEN
        UPDATE public.course_sections SET data=v_row.value->'data' WHERE course_id=v_course_id AND id=v_row.id;
      WHEN 'lesson' THEN
        UPDATE public.course_lessons SET data=v_row.value->'data', published=(v_row.value->>'published')::boolean
          WHERE course_id=v_course_id AND id=v_row.id;
      WHEN 'question' THEN
        UPDATE public.course_section_questions SET data=v_row.value->'data' WHERE course_id=v_course_id AND id=v_row.id;
      WHEN 'course_locale' THEN
        UPDATE public.course_locales SET data=v_row.value->'data' WHERE course_id=v_course_id AND locale=v_row.id;
      WHEN 'section_locale' THEN
        UPDATE public.course_section_locales SET data=v_row.value->'data'
          WHERE course_id=v_course_id AND section_id=v_row.id AND locale=v_row.lang;
      WHEN 'lesson_locale' THEN
        UPDATE public.course_lesson_locales SET data=v_row.value->'data'
          WHERE course_id=v_course_id AND lesson_id=v_row.id AND locale=v_row.lang;
    END CASE;
  END LOOP;
  IF v_changed <> '{}'::jsonb OR v_phases IS DISTINCT FROM v_source.phases THEN
    UPDATE public.app_course_import_sources SET phases=v_phases,draft_baseline=v_rows,revision=revision+1
      WHERE source_id=v_session.update_draft_id;
    UPDATE public.courses SET updated_at=clock_timestamp() WHERE id=v_course_id;
  END IF;
  v_result := v_result || jsonb_build_object('state','imported');
  UPDATE public.app_course_imports SET result=v_result WHERE id=p_id;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.app_course_import(p_id uuid, p_actor uuid, p_payload jsonb, p_expected text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$ SELECT private.app_course_apply_bundle(p_id, p_actor, p_payload, p_expected); $$;

REVOKE ALL ON FUNCTION private.app_course_draft_rows(jsonb), private.app_course_draft_row(text,text),
  private.app_course_apply_bundle(uuid,uuid,jsonb,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.app_course_apply_bundle(uuid,uuid,jsonb,text) TO service_role;
