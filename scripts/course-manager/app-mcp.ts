import { createHash } from "node:crypto";

export function appMcpUrl(endpoint: string): URL {
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith("/functions/v1/app-mcp") ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Cần URL App MCP HTTPS hoặc HTTP loopback hợp lệ");
  }
  return url;
}

export function appMcpClient(endpoint: string, token: string) {
  const url = appMcpUrl(endpoint);
  if (!token) throw new Error("Cần CORELIA_APP_MCP_TOKEN của admin trên môi trường đích");
  let id = 0;
  let version = "2025-06-18";
  let session: string | null = null;

  async function send(method: string, params: object) {
    const requestId = ++id;
    const notice = method.startsWith("notifications/");
    const headers = new Headers({
      Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": version,
    });
    if (session) headers.set("Mcp-Session-Id", session);
    const response = await fetch(url, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({ jsonrpc: "2.0", ...(!notice && { id: requestId }), method, params }),
    });
    if (!response.ok) throw new Error(`App MCP ${method}: HTTP ${response.status}`);
    session ??= response.headers.get("Mcp-Session-Id");
    if (notice) return;
    const raw = await response.text();
    const message = response.headers.get("content-type")?.includes("text/event-stream")
      ? raw.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/)
        .filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n"))
        .filter(Boolean).map((event) => JSON.parse(event)).find((value) => value.id === requestId)
      : JSON.parse(raw);
    if (!message || message.error) throw new Error(message?.error?.message ?? "Thiếu phản hồi App MCP");
    return message.result;
  }

  const connected = async () => {
    const initialized = await send("initialize", { protocolVersion: version, capabilities: {},
      clientInfo: { name: "corelia-course-manager", version: "1.0.0" } });
    version = initialized.protocolVersion;
    await send("notifications/initialized", {});
  };
  let initializing: Promise<void> | undefined;
  return async (name: string, args: object) => {
    await (initializing ??= connected());
    const result = await send("tools/call", { name, arguments: args });
    const content = result.content[0]?.text;
    if (result.isError) throw new Error(content ?? `${name} thất bại`);
    return JSON.parse(content);
  };
}

export async function pushCourseBundle(endpoint: string, token: string, bytes: Uint8Array<ArrayBuffer>,
  targetLocales: string[] | undefined, report: (value: unknown) => void, updateDraftId?: string) {
  const call = appMcpClient(endpoint, token);
  const prepare = await call("app_prepare_course_import", {
    sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length,
    ...(updateDraftId ? { update_draft_id: updateDraftId } : {}),
  });
  const uploadUrl = new URL(prepare.upload_url);
  if (uploadUrl.origin !== new URL(endpoint).origin ||
      !uploadUrl.pathname.startsWith("/storage/v1/object/upload/sign/app-course-imports/")) {
    throw new Error("App MCP trả URL upload ngoài đích đã chọn");
  }
  const uploaded = await fetch(uploadUrl, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: bytes,
    redirect: "error", signal: AbortSignal.timeout(180_000),
  });
  if (!uploaded.ok) throw new Error(`Upload gói import thất bại: HTTP ${uploaded.status}`);
  const args = { import_id: prepare.import_id };
  const preview = await call("app_preview_course_import", args);
  report(preview);
  const draft = await call("app_commit_course_import", { ...args, preview_token: preview.preview_token });
  report(draft);
  if (!targetLocales) return;
  const releaseArgs = { course_id: draft.course_id, target_locales: targetLocales };
  try {
    const release = await call("app_preview_course_release", releaseArgs);
    report(release);
    if (release.state === "already_released") return;
    if (release.baseline_missing === true) {
      throw new Error(
        `Draft thiếu bản đối chiếu gốc (draft_baseline), không thể xác minh nội dung trên App (${draft.editor_path}) khớp với gói local. Hãy đồng bộ hoặc kiểm tra trên App trước khi phát hành.`,
      );
    }
    if (Array.isArray(release.editor_changes) && release.editor_changes.length > 0) {
      throw new Error(
        `App Editor có chỉnh sửa khác với bản local (${release.editor_changes.join(", ")}). Đã dừng release để tránh phát hành nhầm; kiểm tra tại ${draft.editor_path} rồi đồng bộ hoặc xác nhận release thủ công qua app_release_course.`,
      );
    }
    report(await call("app_release_course", { ...releaseArgs, preview_token: release.preview_token }));
  } catch (error) {
    throw new Error(`Đã import draft ${draft.course_id} (${draft.editor_path}). Bước release thất bại: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}
