import assert from "node:assert/strict";
import test from "node:test";
import { pushCourseBundle } from "./app-mcp.ts";

test("App MCP push commits a draft and publishes only when explicitly requested", async (context) => {
  const endpoint = "https://staging.example/functions/v1/app-mcp";
  const bytes = new TextEncoder().encode('{"version":1}');
  const calls: string[] = [];
  let failRelease = false;
  let foreignUpload = false;
  let releasePreviewOverride: Record<string, unknown> | null = null;
  context.mock.method(globalThis, "fetch", async (url: URL, request: RequestInit) => {
    if (request.method === "PUT") {
      calls.push("PUT");
      assert.deepEqual(request.body, bytes);
      assert.equal(new Headers(request.headers).get("Content-Type"), "application/json");
      assert.equal(new Headers(request.headers).get("Authorization"), null);
      return new Response(null, { status: 200 });
    }
    assert.equal(url.href, endpoint);
    assert.equal(new Headers(request.headers).get("Authorization"), "Bearer test-token");
    const { id, method, params } = JSON.parse(String(request.body));
    if (method === "initialize") return Response.json({ id, result: { protocolVersion: "2025-06-18" } });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    assert.equal(method, "tools/call");
    calls.push(params.name);
    const replies: Record<string, object> = {
      app_prepare_course_import: { import_id: "import1", upload_url: `https://${foreignUpload ? "other" : "staging"}.example/storage/v1/object/upload/sign/app-course-imports/g.json?token=test` },
      app_preview_course_import: { state: "preview", preview_token: "draftToken" },
      app_commit_course_import: { state: "imported", course_id: "course1", editor_path: "/learn/instructor/courses/course1/edit" },
      app_preview_course_release: releasePreviewOverride ?? {
        state: "preview", preview_token: "releaseToken", editor_changes: [], baseline_missing: false,
      },
      app_release_course: { state: "released" },
    };
    if (params.name === "app_commit_course_import") {
      assert.deepEqual(params.arguments, { import_id: "import1", preview_token: "draftToken" });
    }
    if (params.name === "app_release_course") {
      assert.deepEqual(params.arguments, { course_id: "course1", target_locales: ["vi"], preview_token: "releaseToken" });
    }
    const isError = failRelease && params.name === "app_release_course";
    return Response.json({ id, result: { isError,
      content: [{ text: isError ? "RELEASE_PREVIEW_STALE" : JSON.stringify(replies[params.name]) }] } });
  });
  const report = () => {};
  const draft = ["app_prepare_course_import", "PUT", "app_preview_course_import", "app_commit_course_import"];
  await pushCourseBundle(endpoint, "test-token", bytes, undefined, report);
  assert.deepEqual(calls.splice(0), draft);
  await pushCourseBundle(endpoint, "test-token", bytes, ["vi"], report);
  assert.deepEqual(calls.splice(0), [...draft, "app_preview_course_release", "app_release_course"]);
  releasePreviewOverride = {
    state: "preview", preview_token: "releaseToken", editor_changes: ["lesson:l2"], baseline_missing: false,
  };
  await assert.rejects(pushCourseBundle(endpoint, "test-token", bytes, ["vi"], report),
    /App Editor có chỉnh sửa khác với bản local \(lesson:l2\)/);
  assert.deepEqual(calls.splice(0), [...draft, "app_preview_course_release"]);
  releasePreviewOverride = {
    state: "preview", preview_token: "releaseToken", editor_changes: [], baseline_missing: true,
  };
  await assert.rejects(pushCourseBundle(endpoint, "test-token", bytes, ["vi"], report),
    /draft_baseline/);
  assert.deepEqual(calls.splice(0), [...draft, "app_preview_course_release"]);
  releasePreviewOverride = null;
  failRelease = true;
  await assert.rejects(pushCourseBundle(endpoint, "test-token", bytes, ["vi"], report),
    /Đã import draft course1 .*RELEASE_PREVIEW_STALE/);
  calls.length = 0;
  foreignUpload = true;
  await assert.rejects(pushCourseBundle(endpoint, "test-token", bytes, undefined, report), /URL upload ngoài đích/);
  assert.deepEqual(calls, ["app_prepare_course_import"]);
});
