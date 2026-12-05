CREATE FUNCTION private.app_course_release(
  p_actor uuid, p_source uuid, p_locales text[], p_expected text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  source_row public.app_course_import_sources%ROWTYPE;
  course_row public.courses%ROWTYPE;
  release_token text;
  release_result jsonb;
  primary_locale text;
  requested_locale text;
BEGIN
  IF NOT EXISTS (SELECT FROM public.profiles WHERE id = p_actor AND role = 'admin')
    THEN RAISE EXCEPTION 'ADMIN_REQUIRED' USING ERRCODE = '42501'; END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_source::text, 0));
  SELECT * INTO source_row FROM public.app_course_import_sources WHERE source_id = p_source FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RELEASE_TARGET_NOT_MANAGED'; END IF;
  SELECT * INTO STRICT course_row FROM public.courses WHERE id = source_row.course_id FOR UPDATE;
  IF course_row.archived_at IS NOT NULL THEN RAISE EXCEPTION 'RELEASE_TARGET_ARCHIVED'; END IF;

  release_result := jsonb_build_object('course_id', course_row.id, 'slug', course_row.slug,
    'locales', to_jsonb(p_locales), 'editor_path', '/learn/instructor/courses/' || course_row.id || '/edit');
  IF course_row.published THEN
    RETURN release_result || jsonb_build_object('state', 'already_released', 'published', true);
  END IF;
  IF course_row.data->'is_updating' IS DISTINCT FROM 'false'::jsonb OR
     NOT EXISTS (SELECT FROM public.course_lessons WHERE course_id = course_row.id) OR
     EXISTS (SELECT FROM public.course_lessons
       WHERE course_id = course_row.id AND (published IS DISTINCT FROM true OR archived_at IS NOT NULL))
    THEN RAISE EXCEPTION 'RELEASE_COURSE_INCOMPLETE'; END IF;

  -- Course Manager uses a non-blank title to identify a final assignment.
  IF jsonb_typeof(course_row.data->'final_assignment_title') IS DISTINCT FROM 'string' OR
     (course_row.data->>'final_assignment_title') !~ '[^[:space:]]'
    THEN RAISE EXCEPTION 'RELEASE_FINAL_ASSIGNMENT_REQUIRED'; END IF;

  primary_locale := course_row.data #>> '{i18n,primary_content_locale}';
  IF primary_locale IS NULL OR p_locales IS NULL OR
     ((course_row.data #> '{i18n,supported_locales}') <@ to_jsonb(p_locales || primary_locale)) IS DISTINCT FROM true
    THEN RAISE EXCEPTION 'RELEASE_LOCALES_INCOMPLETE'; END IF;

  FOREACH requested_locale IN ARRAY p_locales LOOP
    CONTINUE WHEN requested_locale = primary_locale;
    IF NOT EXISTS (SELECT FROM public.course_locales WHERE course_id = course_row.id AND locale = requested_locale) OR
       EXISTS (SELECT FROM public.course_sections s WHERE s.course_id = course_row.id AND NOT EXISTS
         (SELECT FROM public.course_section_locales t
          WHERE t.course_id = s.course_id AND t.section_id = s.id AND t.locale = requested_locale)) OR
       EXISTS (SELECT FROM public.course_lessons l WHERE l.course_id = course_row.id AND NOT EXISTS
         (SELECT FROM public.course_lesson_locales t
          WHERE t.course_id = l.course_id AND t.lesson_id = l.id AND t.locale = requested_locale))
      THEN RAISE EXCEPTION 'RELEASE_LOCALES_INCOMPLETE' USING DETAIL = requested_locale; END IF;
  END LOOP;

  release_token := md5(jsonb_build_array(p_actor, p_source, source_row.revision, course_row.updated_at, p_locales)::text);
  IF p_expected IS NULL THEN
    RETURN release_result || jsonb_build_object('state', 'preview', 'published', false, 'preview_token', release_token);
  END IF;
  IF p_expected <> release_token THEN RAISE EXCEPTION 'RELEASE_PREVIEW_STALE'; END IF;
  UPDATE public.courses SET published = true, updated_at = clock_timestamp() WHERE id = course_row.id;
  RETURN release_result || jsonb_build_object('state', 'released', 'published', true);
END;
$$;

CREATE FUNCTION public.app_course_release(p_actor uuid, p_source uuid, p_locales text[], p_expected text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$ SELECT private.app_course_release(p_actor, p_source, p_locales, p_expected); $$;

REVOKE ALL ON FUNCTION private.app_course_release(uuid, uuid, text[], text),
  public.app_course_release(uuid, uuid, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.app_course_release(uuid, uuid, text[], text),
  public.app_course_release(uuid, uuid, text[], text) TO service_role;
