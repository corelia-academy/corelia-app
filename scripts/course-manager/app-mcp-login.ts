import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { appMcpClient, appMcpUrl } from "./app-mcp.ts";

const run = promisify(execFile);

async function openBrowser(url: URL) {
  const command = process.platform === "win32" ? "rundll32.exe"
    : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url.href] : [url.href];
  try {
    await run(command, args, { windowsHide: true, timeout: 15_000 });
  } catch {
    throw new Error("Không mở được trình duyệt mặc định để đăng nhập App MCP.");
  }
}

function sessionPath(url: URL, directory?: string) {
  const base = process.platform === "win32"
    ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local")
    : process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  const id = createHash("sha256").update(url.href).digest("hex");
  return path.join(directory ?? path.join(base, "corelia", "app-mcp"), `${id}.json`);
}

export async function getAppMcpToken(endpoint: string, directory?: string): Promise<string> {
  const url = appMcpUrl(endpoint);
  const override = process.env.CORELIA_APP_MCP_TOKEN?.trim();
  if (override) return override;
  const instructions = `Chạy pnpm cm login --app-mcp ${url.href}.`;
  let session;
  try {
    session = JSON.parse(await fs.readFile(sessionPath(url, directory), "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Chưa có phiên App MCP cho môi trường này. ${instructions}`);
    }
    throw error;
  }
  if (session?.endpoint !== url.href || typeof session.token !== "string" || !session.token ||
      typeof session.expiresAt !== "number" || session.expiresAt <= Date.now() + 30_000) {
    throw new Error(`Phiên App MCP hết hạn hoặc không hợp lệ. ${instructions}`);
  }
  return session.token;
}

function oauthUrl(value: unknown, origin: string, expectedPath: string) {
  const url = typeof value === "string" ? new URL(value) : null;
  if (!url || url.origin !== origin || url.username || url.password ||
      url.pathname !== expectedPath || url.search || url.hash) {
    throw new Error("Thông tin OAuth không khớp với dự án App MCP đã chọn.");
  }
  return url;
}

async function oauthJson(url: URL, init?: RequestInit) {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OAuth ${url.pathname}: HTTP ${res.status}`);
  return res.json();
}

export async function loginAppMcp(endpoint: string, options: {
  directory?: string;
  open?: (url: URL) => Promise<void>;
  waiting?: () => void;
} = {}) {
  const url = appMcpUrl(endpoint);
  const resource = await oauthJson(new URL(`${url.href}/oauth-protected-resource`));
  if (resource.resource !== url.href || !Array.isArray(resource.authorization_servers)) {
    throw new Error("App MCP trả metadata OAuth cho tài nguyên khác.");
  }
  const issuer = oauthUrl(resource.authorization_servers[0], url.origin, "/auth/v1");
  const metadata = await oauthJson(new URL(`${issuer.href}/.well-known/oauth-authorization-server`));
  if (metadata.issuer !== issuer.href || !metadata.code_challenge_methods_supported?.includes("S256")) {
    throw new Error("Máy chủ OAuth của App MCP không công bố PKCE S256 hợp lệ.");
  }
  const registerUrl = oauthUrl(metadata.registration_endpoint, url.origin, "/auth/v1/oauth/clients/register");
  const authorizeUrl = oauthUrl(metadata.authorization_endpoint, url.origin, "/auth/v1/oauth/authorize");
  const tokenUrl = oauthUrl(metadata.token_endpoint, url.origin, "/auth/v1/oauth/token");
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const callback = Promise.withResolvers<{ code: string } | { denied: true }>();
  const server = createServer((req, res) => {
    const address = server.address();
    const host = address && typeof address !== "string" ? `127.0.0.1:${address.port}` : "";
    const params = new URLSearchParams(req.url?.split("?")[1]);
    if (req.method !== "GET" || req.headers.host !== host ||
        req.url?.split("?")[0] !== "/callback" || params.get("state") !== state) {
      res.writeHead(400).end("Invalid OAuth callback.");
      return;
    }
    const code = params.get("code");
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer" }).end("Quay lại terminal để xem kết quả đăng nhập App MCP.");
    callback.resolve(code && !params.has("error") ? { code } : { denied: true });
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Không mở được callback App MCP.");
    const redirect = `http://127.0.0.1:${address.port}/callback`;
    const registration = await oauthJson(registerUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Corelia Course Manager", redirect_uris: [redirect],
        grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    if (typeof registration.client_id !== "string" || !registration.client_id) {
      throw new Error("App MCP không trả OAuth client ID.");
    }
    authorizeUrl.search = new URLSearchParams({
      client_id: registration.client_id, redirect_uri: redirect, response_type: "code",
      resource: url.href, scope: "openid profile email", state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    options.waiting?.();
    await (options.open ?? openBrowser)(authorizeUrl);
    const result = await Promise.race([callback.promise, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Hết thời gian chờ đăng nhập App MCP.")), 5 * 60_000);
    })]);
    if ("denied" in result) throw new Error("Yêu cầu đăng nhập App MCP bị từ chối hoặc thiếu mã.");
    const token = await oauthJson(tokenUrl, {
      method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: registration.client_id,
        redirect_uri: redirect, code: result.code, code_verifier: verifier }),
    });
    if (typeof token.access_token !== "string" || !token.access_token ||
        typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 30) {
      throw new Error("App MCP không trả access token có thời hạn hợp lệ.");
    }
    const expiresAt = Date.now() + token.expires_in * 1000;
    const ping = await appMcpClient(url.href, token.access_token)("app_ping", {});
    if (ping.status !== "pong" || ping.role !== "admin") throw new Error("Kết nối App MCP cần quyền admin.");
    const file = sessionPath(url, options.directory);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temporary, JSON.stringify({ endpoint: url.href, token: token.access_token, expiresAt }),
        { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}
