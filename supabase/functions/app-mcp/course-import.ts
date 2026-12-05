import type { McpServer } from "npm:@modelcontextprotocol/server@^2.0.0";
import { z } from "npm:zod@^4.3.6";
import type { SupabaseClient } from "../corelia-api/lib/supabase.ts";
import { validateLesson, validateQuestion, validateResources } from "../corelia-api/studio/lesson_ports.ts";

const bucket = "app-course-imports";
const maxBytes = 12 * 1024 * 1024;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const locale = z.enum(["en", "vi", "ja", "ko", "es", "zh-CN", "zh-TW"]);
const record = z.record(z.string(), z.unknown());
const resources = z.array(z.object({ title: z.string(), url: z.string() }));
const ordered = z.object({ id, sort_order: z.number().int().min(0), data: record });
const phase = z.object({
  id, digest: digestSchema, sections: z.array(ordered).min(1), lessons: z.array(ordered.extend({
    section_id: id, published: z.boolean(),
  })).min(1),
  questions: z.array(ordered.extend({ lesson_id: id })),
});

const bundleSchema = z.object({
  version: z.literal(1),
  source_id: z.string().uuid(),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(160),
  primary_locale: locale,
  course: z.object({
    title: z.string().trim().min(1), description: z.string(), short_description: z.string(),
    level: z.string(), learning_outcomes: z.array(z.string()), is_updating: z.boolean(),
    final_assignment_title: z.string().optional(), final_assignment_description: z.string().optional(),
    final_assignment_instructions: z.string().optional(), final_assignment_fields: z.array(z.string()).optional(),
  }),
  stuck_lessons: z.array(id),
  phases: z.array(phase).min(1).max(100),
  course_locales: z.array(z.object({ locale, data: record })).max(7),
  section_locales: z.array(z.object({ locale, section_id: id, data: record })),
  lesson_locales: z.array(z.object({ locale, lesson_id: id, data: record })),
  assets: z.array(z.object({
    file: z.string().regex(/^[a-z0-9_-]{1,115}\.png$/), cover: z.boolean(), base64: z.base64(),
  })).max(600),
});

type Bundle = z.infer<typeof bundleSchema>;
type Asset = { bucket: "app" | "cdn"; path: string; bytes: Uint8Array<ArrayBuffer> };

export async function sha256(bytes: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function unique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`DUPLICATE_${label}`);
}

export async function decodeCourseBundle(bytes: ArrayBuffer, expectedDigest: string, baseUrl: string) {
  if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new Error("IMPORT_BUNDLE_SIZE_INVALID");
  if (await sha256(bytes) !== expectedDigest) throw new Error("IMPORT_BUNDLE_HASH_MISMATCH");
  const parsed = bundleSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (!parsed.success) throw new Error(`INVALID_COURSE_BUNDLE: ${parsed.error.issues[0]?.path.join(".")}`);
  const { assets: inputAssets, ...payload } = parsed.data;
  const { source_id: source, phases } = payload;
  unique(phases.map((entry) => entry.id), "PHASE_ID");
  unique(phases.flatMap((entry) => entry.sections.map((row) => row.id)), "SECTION_ID");
  unique(phases.flatMap((entry) => entry.lessons.map((row) => row.id)), "LESSON_ID");
  unique(phases.flatMap((entry) => entry.questions.map((row) => row.id)), "QUESTION_ID");
  unique(payload.course_locales.map((row) => row.locale), "COURSE_LOCALE");
  unique(payload.section_locales.map((row) => `${row.section_id}:${row.locale}`), "SECTION_LOCALE");
  unique(payload.lesson_locales.map((row) => `${row.lesson_id}:${row.locale}`), "LESSON_LOCALE");
  const sectionIds = new Set(phases.flatMap((entry) => entry.sections.map((row) => row.id)));
  const lessonIds = new Set(phases.flatMap((entry) => entry.lessons.map((row) => row.id)));
  const translatedLocales = new Set(payload.course_locales.map((row) => row.locale));
  if (translatedLocales.has(payload.primary_locale) ||
      payload.section_locales.some((row) => !sectionIds.has(row.section_id) || !translatedLocales.has(row.locale)) ||
      payload.lesson_locales.some((row) => !lessonIds.has(row.lesson_id) || !translatedLocales.has(row.locale))) {
    throw new Error("INVALID_LOCALE_REFERENCES");
  }

  for (const entry of phases) {
    const sections = new Set(entry.sections.map((row) => row.id));
    const lessons = new Set(entry.lessons.map((row) => row.id));
    for (const lesson of entry.lessons) {
      const links = resources.safeParse(lesson.data.resources ?? []);
      if (!sections.has(lesson.section_id) || !links.success || validateResources(links.data).length ||
          validateLesson(lesson.data as unknown as Parameters<typeof validateLesson>[0]).length) {
        throw new Error(`INVALID_LESSON: ${lesson.id}`);
      }
    }
    for (const question of entry.questions) {
      const expectedId = `${source}-${question.lesson_id}-q${question.sort_order + 1}`.toLowerCase();
      if (!lessons.has(question.lesson_id) || question.id !== expectedId || question.data.id !== question.id ||
          validateQuestion(question.data as unknown as Parameters<typeof validateQuestion>[0]).length) {
        throw new Error(`INVALID_QUESTION: ${question.id}`);
      }
    }
  }

  const assets: Asset[] = [];
  const filenames = new Map<string, string>();
  let thumbnailUrl = "";
  unique(inputAssets.map((asset) => asset.file), "ASSET_FILENAME");
  for (const asset of inputAssets) {
    const data = Uint8Array.from(atob(asset.base64), (char) => char.charCodeAt(0));
    if (data.length < 24 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => data[i] === byte)) {
      throw new Error(`INVALID_ASSET_PNG: ${asset.file}`);
    }
    const hash = await sha256(data);
    if (asset.cover) {
      if (thumbnailUrl || asset.file !== "cover.png") throw new Error("INVALID_COVER");
      const path = `course-thumbnails/${source}/cover-${hash}.png`;
      thumbnailUrl = `${baseUrl}/storage/v1/object/public/cdn/${path}`;
      assets.push({ bucket: "cdn", path, bytes: data });
    } else {
      const file = `${asset.file.slice(0, -4).slice(0, 31)}-${hash.slice(0, 32)}.png`;
      filenames.set(asset.file, file);
      assets.push({ bucket: "app", path: `course-thumbnails/${source}/lessons/${file}`, bytes: data });
    }
  }
  const rewriteMarkdown = (data: Record<string, unknown>) => {
    if (typeof data.description_markdown !== "string") return;
    data.description_markdown = data.description_markdown.replace(
      /(!\[[^\]]*\]\()\/lesson-image\/([^/\s]+)\/([^)\s]+)\)/g,
      (_match, prefix, courseId, file) => {
        if (courseId !== source || !filenames.has(file)) throw new Error(`MISSING_ASSET: ${file}`);
        return `${prefix}/lesson-image/${source}/${filenames.get(file)})`;
      },
    );
  };
  for (const lesson of phases.flatMap((entry) => entry.lessons)) rewriteMarkdown(lesson.data);
  for (const translated of payload.lesson_locales) rewriteMarkdown(translated.data);
  return { payload: { ...payload, course: { ...payload.course, thumbnail_url: thumbnailUrl, has_sections: true } }, assets };
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function storagePath(actor: string, importId: string): string {
  return `${actor}/${importId}.json`;
}

async function missingAssets(db: SupabaseClient, bucket: Asset["bucket"], folder: string, assets: Asset[]) {
  const pending = new Map(assets.filter((asset) => asset.bucket === bucket)
    .map((asset) => [asset.path.slice(folder.length + 1), asset]));
  const pageSize = 100;
  for (let offset = 0; pending.size > 0; offset += pageSize) {
    const { data, error } = await db.storage.from(bucket).list(folder, {
      limit: pageSize, offset, sortBy: { column: "name", order: "asc" },
    });
    if (error || !data) throw new Error(`IMPORT_ASSET_LOOKUP_FAILED: ${bucket}/${folder}: ${error?.message ?? "no result"}`);
    for (const file of data) {
      if (file.id) pending.delete(file.name);
    }
    if (data.length < pageSize) break;
  }
  return [...pending.values()];
}

export function registerCourseImport(server: McpServer, db: SupabaseClient, actor: string) {
  const storage = db.storage.from(bucket);
  const baseUrl = (Deno.env.get("APP_MCP_PUBLIC_SUPABASE_URL") ?? Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");

  const run = async (importId: string, previewToken?: string) => {
    const { data: session, error } = await db.from("app_course_imports")
      .select("digest,bytes,created_at,result,update_draft_id").eq("id", importId).eq("actor", actor).maybeSingle();
    if (error) throw new Error(error.message);
    if (!session) throw new Error("IMPORT_NOT_FOUND");
    if (session.result) return result(session.result);
    if (Date.now() - Date.parse(session.created_at) > 2 * 60 * 60 * 1000) throw new Error("IMPORT_EXPIRED");

    const staged = await storage.download(storagePath(actor, importId));
    if (staged.error || !staged.data) {
      // A concurrent commit can finish and remove the bundle after the first lookup.
      const latest = await db.from("app_course_imports").select("result").eq("id", importId).eq("actor", actor).single();
      if (latest.error) throw new Error(latest.error.message);
      if (latest.data.result) return result(latest.data.result);
      throw new Error("IMPORT_BUNDLE_NOT_UPLOADED");
    }
    if (staged.data.size !== session.bytes) throw new Error("IMPORT_BUNDLE_SIZE_MISMATCH");
    const { payload, assets } = await decodeCourseBundle(await staged.data.arrayBuffer(), session.digest, baseUrl);
    if (session.update_draft_id && (payload.stuck_lessons.length ||
        payload.phases.some((phase) => phase.lessons.some((lesson) => !lesson.published)))) {
      throw new Error("DRAFT_UPDATE_REQUIRES_REVIEWED_LESSONS");
    }
    const apply = async (expected?: string) => {
      const response = await db.rpc("app_course_import", {
        p_id: importId, p_actor: actor, p_payload: payload, p_expected: expected ?? null,
      });
      if (response.error) {
        const { message, details } = response.error;
        throw new Error(details ? `${message}: ${details}` : message);
      }
      return response.data;
    };
    const preview = await apply();
    if (!previewToken || preview.state === "imported") return result(preview);
    if (preview.preview_token !== previewToken) throw new Error("IMPORT_PREVIEW_STALE");

    const folder = `course-thumbnails/${payload.source_id}`;
    const missing = (await Promise.all([
      missingAssets(db, "cdn", folder, assets),
      missingAssets(db, "app", `${folder}/lessons`, assets),
    ])).flat();
    for (let offset = 0; offset < missing.length; offset += 4) {
      const uploads = await Promise.allSettled(missing.slice(offset, offset + 4).map(async (asset) => {
        const target = db.storage.from(asset.bucket);
        const upload = await target.upload(asset.path, asset.bytes, {
          contentType: "image/png", upsert: false,
        });
        if (!upload.error) return;
        if (/already exists|duplicate/i.test(upload.error.message)) {
          // Another commit can create the file after listing the folder.
          const { data } = await target.info(asset.path);
          if (data) return;
        }
        throw new Error(`IMPORT_ASSET_UPLOAD_FAILED: ${asset.path}: ${upload.error.message}`);
      }));
      const failure = uploads.find((upload) => upload.status === "rejected");
      if (failure) throw failure.reason;
    }
    const committed = await apply(previewToken);
    const removed = await storage.remove([storagePath(actor, importId)]);
    if (removed.error) console.warn("Could not remove committed import upload", importId, removed.error.message);
    return result(committed);
  };

  server.registerTool("app_list_course_catalog", {
    description: "Read published courses from the project this App MCP server is connected to. Follow next_cursor until null.",
    inputSchema: z.object({ cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(50) }),
    annotations: { readOnlyHint: true },
  }, async ({ cursor, limit }) => {
    let query = db.from("courses")
      .select("id,slug,title:data->>title,level:data->>level,i18n:data->i18n,goals:data->learning_outcomes,is_updating:data->is_updating,updated_at,modules:course_sections(id,title:data->>title,sort_order,lessons:course_lessons(id,title:data->>title,sort_order,published))")
      .eq("published", true).is("archived_at", null).is("modules.lessons.archived_at", null)
      .eq("modules.lessons.published", true)
      .order("id").order("sort_order", { referencedTable: "modules" })
      .order("sort_order", { referencedTable: "modules.lessons" }).limit(limit + 1);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const courses = data.slice(0, limit).map((course) => ({
      ...course,
      published_lessons: course.modules.flatMap((section) => section.lessons
        .filter((lesson) => lesson.published)
        .map((lesson) => ({
          title: lesson.title ?? lesson.id, lesson_order: lesson.sort_order,
          section_title: section.title ?? section.id, section_order: section.sort_order,
        }))),
    }));
    return result({ endpoint: baseUrl, fetched_at: new Date().toISOString(), courses,
      next_cursor: data.length > limit ? courses.at(-1)?.id : null });
  });

  const releaseInput = z.object({ course_id: z.string().uuid(), target_locales: z.array(locale).max(7) });
  const release = async (courseId: string, locales: string[], token?: string) => {
    const { data, error } = await db.rpc("app_course_release", {
      p_actor: actor, p_source: courseId, p_locales: [...new Set(locales)].sort(), p_expected: token ?? null,
    });
    if (error) throw new Error(error.details ? `${error.message}: ${error.details}` : error.message);
    return result(data);
  };
  server.registerTool("app_preview_course_release", {
    description: "Check whether an imported draft is ready to publish in this project. Pass every requested translation locale from the local course configuration, or [] for a primary-language-only release.",
    inputSchema: releaseInput,
    annotations: { readOnlyHint: true },
  }, ({ course_id, target_locales }) => release(course_id, target_locales));
  server.registerTool("app_release_course", {
    description: "Publish an import-managed draft after an explicit release request. Use the course ID, locales, and token from the release preview. Retrying an already published course reports its live state.",
    inputSchema: releaseInput.extend({ preview_token: z.string().regex(/^[a-f0-9]{32}$/) }),
    annotations: { idempotentHint: true },
  }, ({ course_id, target_locales, preview_token }) => release(course_id, target_locales, preview_token));

  server.registerTool("app_prepare_course_import", {
    description: "Reserve a private upload for a pnpm cm course bundle. Set update_draft_id only to revise the matching imported draft. Upload the JSON with PUT and Content-Type: application/json, then preview.",
    inputSchema: z.object({ sha256: digestSchema, bytes: z.number().int().min(1).max(maxBytes),
      update_draft_id: z.string().uuid().optional() }),
  }, async ({ sha256: digest, bytes, update_draft_id }) => {
    // Signed uploads and commits both expire after two hours. Leave a buffer for uploads in flight.
    const expired = await db.from("app_course_imports").select("id").eq("actor", actor)
      .is("result", null).lt("created_at", new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()).limit(20);
    if (expired.data?.length) {
      const ids = expired.data.map((entry) => entry.id);
      const removed = await storage.remove(ids.map((entry) => storagePath(actor, entry)));
      if (!removed.error) {
        await db.from("app_course_imports").delete().eq("actor", actor).is("result", null).in("id", ids);
      }
    }
    const importId = crypto.randomUUID();
    const { data, error } = await storage.createSignedUploadUrl(storagePath(actor, importId));
    if (error || !data) throw new Error(`IMPORT_UPLOAD_UNAVAILABLE: ${error?.message ?? "no URL"}`);
    const saved = await db.from("app_course_imports").insert({ id: importId, actor, digest, bytes,
      update_draft_id: update_draft_id ?? null });
    if (saved.error) throw new Error(saved.error.message);
    const url = new URL(data.signedUrl);
    const publicUrl = new URL(baseUrl);
    return result({ import_id: importId, upload_url: new URL(url.pathname + url.search, publicUrl).href });
  });

  server.registerTool("app_preview_course_import", {
    description: "Validate an uploaded pnpm cm bundle and show the proposed draft import without editing course data. Existing section and lesson translations are preserved. Edit those translations in the App editor.",
    inputSchema: z.object({ import_id: z.string().uuid() }),
    annotations: { readOnlyHint: true },
  }, ({ import_id }) => run(import_id));

  server.registerTool("app_commit_course_import", {
    description: "Apply an explicitly requested draft import using its preview token. Retrying the same import returns its saved result.",
    inputSchema: z.object({ import_id: z.string().uuid(), preview_token: z.string().regex(/^[a-f0-9]{32}$/) }),
    annotations: { idempotentHint: true, destructiveHint: false },
  }, ({ import_id, preview_token }) => run(import_id, preview_token));
}
