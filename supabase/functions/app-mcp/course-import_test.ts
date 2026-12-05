import assert from "node:assert/strict";
import { decodeCourseBundle, registerCourseImport, sha256 } from "./course-import.ts";

const source = "10000000-0000-4000-8000-000000000001";
const actor = "10000000-0000-4000-8000-000000000002";
const importId = "10000000-0000-4000-8000-000000000003";
const preview = { state: "preview", preview_token: "a".repeat(32) };
const imported = { state: "imported" };
const png = btoa(String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10, ...new Uint8Array(16)));

async function fixture() {
  const bundle = {
    version: 1, source_id: source, slug: "import-draft", primary_locale: "en",
    course: {
      title: "Course", description: "", short_description: "", level: "beginner",
      learning_outcomes: [], is_updating: true,
    },
    phases: [{
      id: "p1", digest: "b".repeat(64), sections: [{ id: "s1", sort_order: 0, data: {} }],
      lessons: [{
        id: "L2", section_id: "s1", sort_order: 0, published: true,
        data: { title: "Lesson", description_markdown: `![Old](/lesson-image/${source}/old.png)` },
      }],
      questions: [],
    }],
    stuck_lessons: [], course_locales: [{ locale: "vi", data: { title: "Khóa học" } }], section_locales: [],
    lesson_locales: [{
      locale: "vi", lesson_id: "L2",
      data: { description_markdown: `![New](/lesson-image/${source}/new.png)` },
    }],
    assets: [
      { file: "cover.png", cover: true, base64: png },
      { file: "old.png", cover: false, base64: png },
      { file: "new.png", cover: false, base64: png },
    ],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  const digest = await sha256(bytes);
  const { assets } = await decodeCourseBundle(bytes.buffer, digest, "https://storage.example");
  const [cover, oldImage, newImage] = assets.map(({ bucket, path }) => `${bucket}/${path}`);

  const objects = new Set<string>();
  const calls = { list: [] as string[], upload: [] as string[], info: [] as string[], commit: 0, remove: 0 };
  const faults = { commit: false, lookup: false, failed: "", duplicate: "", duplicateWithoutObject: false };
  const session = { digest, bytes: bytes.length, created_at: new Date().toISOString(), result: null as null | typeof imported };
  const lookup = {
    select() { return lookup; },
    eq() { return lookup; },
    maybeSingle() { return { data: session }; },
  };
  const db = {
    from: () => lookup,
    rpc: (_name: string, args: { p_expected: string | null }) => {
      if (!args.p_expected) return { data: preview };
      calls.commit++;
      if (faults.commit) return { error: { message: "IMPORT_PREVIEW_STALE" } };
      session.result = imported;
      return { data: imported };
    },
    storage: {
      from: (bucket: string) => ({
        download() { return { data: new Blob([bytes]) }; },
        remove() {
          calls.remove++;
          return { error: null };
        },
        list(folder: string, options: { offset: number; limit: number }) {
          const prefix = `${bucket}/${folder}/`;
          calls.list.push(`${bucket}/${folder}:${options.offset}`);
          if (faults.lookup) return { data: null, error: { message: "storage unavailable" } };
          const names = [...objects].filter((path) => path.startsWith(prefix))
            .map((path) => path.slice(prefix.length)).filter((name) => !name.includes("/")).sort();
          return { data: names.slice(options.offset, options.offset + options.limit).map((name) => ({ id: name, name })) };
        },
        upload(path: string, _bytes: Uint8Array, options: { upsert: boolean }) {
          assert.equal(options.upsert, false);
          const key = `${bucket}/${path}`;
          calls.upload.push(key);
          if (faults.failed === key) return { error: { message: "storage unavailable" } };
          if (faults.duplicate === key) {
            if (!faults.duplicateWithoutObject) objects.add(key);
            return { error: { message: "The resource already exists" } };
          }
          assert(!objects.has(key), "tried to upload an asset that was already delivered");
          objects.add(key);
          return { error: null };
        },
        info(path: string) {
          const key = `${bucket}/${path}`;
          calls.info.push(key);
          return { data: objects.has(key) ? { id: key } : null };
        },
      }),
    },
  };
  type Args = { import_id: string; preview_token?: string };
  type Tool = (args: Args) => Promise<{ content: { text: string }[] }>;
  const tools = new Map<string, Tool>();
  const server = { registerTool: (name: string, _config: unknown, tool: Tool) => tools.set(name, tool) };
  registerCourseImport(
    server as unknown as Parameters<typeof registerCourseImport>[0],
    db as unknown as Parameters<typeof registerCourseImport>[1],
    actor,
  );
  const previewTool = tools.get("app_preview_course_import")!;
  const commitTool = tools.get("app_commit_course_import")!;
  return {
    cover, oldImage, newImage, objects, calls, faults,
    preview: () => previewTool({ import_id: importId }),
    commit: async (token = preview.preview_token) => JSON.parse((await commitTool({ import_id: importId, preview_token: token })).content[0].text),
  };
}

Deno.test("preview skips asset checks and commit only uploads missing assets across list pages", async () => {
  const { cover, oldImage, newImage, objects, calls, preview, commit } = await fixture();
  objects.add(cover);
  objects.add(oldImage);
  for (let index = 0; index < 100; index++) {
    objects.add(`app/course-thumbnails/${source}/lessons/a-${index}.png`);
  }
  await preview();
  assert.deepEqual(calls.list, []);
  assert.deepEqual(calls.upload, []);
  assert.deepEqual(await commit(), imported);
  assert.deepEqual(calls.upload, [newImage]);
  assert.deepEqual(calls.list, [
    `cdn/course-thumbnails/${source}:0`, `app/course-thumbnails/${source}/lessons:0`,
    `app/course-thumbnails/${source}/lessons:100`,
  ]);
  assert.deepEqual(await commit(), imported);
  assert.equal(calls.upload.length, 1);
  assert.equal(calls.list.length, 3);
  assert.equal(calls.commit, 1);
  assert.equal(calls.remove, 1);
});

Deno.test("a fully delivered bundle commits without asset uploads", async () => {
  const { cover, oldImage, newImage, objects, calls, commit } = await fixture();
  for (const asset of [cover, oldImage, newImage]) objects.add(asset);
  assert.deepEqual(await commit(), imported);
  assert.deepEqual(calls.upload, []);
  assert.equal(calls.commit, 1);
});

Deno.test("lookup failure blocks uploads and a partial upload retries only remaining files", async () => {
  const { cover, oldImage, newImage, objects, calls, faults, commit } = await fixture();
  faults.lookup = true;
  await assert.rejects(commit, /IMPORT_ASSET_LOOKUP_FAILED/);
  assert.deepEqual(calls.upload, []);

  faults.lookup = false;
  faults.failed = oldImage;
  await assert.rejects(commit, /IMPORT_ASSET_UPLOAD_FAILED/);
  assert.equal(calls.commit, 0);
  assert.equal(calls.remove, 0);
  assert.deepEqual([...objects], [cover, newImage]);

  faults.failed = "";
  calls.upload.length = 0;
  assert.deepEqual(await commit(), imported);
  assert.deepEqual(calls.upload, [oldImage]);
  assert.equal(calls.commit, 1);
  assert.equal(calls.remove, 1);
});

Deno.test("a concurrent duplicate succeeds only when the exact object is present", async () => {
  const { cover, oldImage, newImage, objects, calls, faults, commit } = await fixture();
  objects.add(cover);
  objects.add(oldImage);
  faults.duplicate = newImage;
  faults.duplicateWithoutObject = true;
  await assert.rejects(commit, /IMPORT_ASSET_UPLOAD_FAILED/);
  assert.equal(calls.commit, 0);
  assert.deepEqual(calls.info, [newImage]);

  faults.duplicateWithoutObject = false;
  assert.deepEqual(await commit(), imported);
  assert.deepEqual(calls.info, [newImage, newImage]);
  assert.equal(calls.commit, 1);
});

Deno.test("a stale preview token fails before asset discovery", async () => {
  const { calls, commit } = await fixture();
  await assert.rejects(commit("0".repeat(32)), /IMPORT_PREVIEW_STALE/);
  assert.deepEqual(calls.list, []);
  assert.deepEqual(calls.upload, []);
  assert.equal(calls.commit, 0);
  assert.equal(calls.remove, 0);
});

Deno.test("retry after a rejected DB commit reuses uploaded assets and retains the staged bundle", async () => {
  const { calls, commit, faults } = await fixture();
  faults.commit = true;
  await assert.rejects(commit(), /IMPORT_PREVIEW_STALE/);
  assert.equal(calls.upload.length, 3);
  assert.equal(calls.remove, 0);

  faults.commit = false;
  calls.upload.length = 0;
  assert.deepEqual(await commit(), imported);
  assert.deepEqual(calls.upload, []);
  assert.equal(calls.commit, 2);
  assert.equal(calls.remove, 1);
});
