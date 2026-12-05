import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getAppMcpToken, loginAppMcp } from "./app-mcp-login.ts";

test("App MCP login validates the callback and stores only an admin's expiring session for that endpoint", async (context) => {
  const origin = "https://stage.example";
  const endpoint = `${origin}/functions/v1/app-mcp`;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "app-mcp-login-"));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const originalToken = process.env.CORELIA_APP_MCP_TOKEN;
  delete process.env.CORELIA_APP_MCP_TOKEN;
  context.after(() => {
    if (originalToken !== undefined) process.env.CORELIA_APP_MCP_TOKEN = originalToken;
  });
  const actualFetch = globalThis.fetch;
  let challenge: string | null = null;
  let redirect: string;
  let role = "admin";
  let foreignIssuer = false;
  let tokenExchanges = 0;

  context.mock.method(globalThis, "fetch", (input: URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "127.0.0.1") return actualFetch(input, init);
    assert.equal(url.origin, origin);
    switch (url.pathname) {
      case "/functions/v1/app-mcp/oauth-protected-resource":
        return Response.json({ resource: endpoint, authorization_servers: [
          foreignIssuer ? "https://other.example/auth/v1" : `${origin}/auth/v1`,
        ] });
      case "/auth/v1/.well-known/oauth-authorization-server":
        return Response.json({ issuer: `${origin}/auth/v1`,
          code_challenge_methods_supported: ["S256"], registration_endpoint: `${origin}/auth/v1/oauth/clients/register`,
          authorization_endpoint: `${origin}/auth/v1/oauth/authorize`, token_endpoint: `${origin}/auth/v1/oauth/token` });
      case "/auth/v1/oauth/clients/register":
        redirect = JSON.parse(String(init?.body)).redirect_uris[0];
        assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        return Response.json({ client_id: "public-client" });
      case "/auth/v1/oauth/token": {
        tokenExchanges++;
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("code"), "local-code");
        assert.equal(form.get("redirect_uri"), redirect);
        assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), challenge);
        return Response.json({ access_token: "test-access-token", refresh_token: "discarded", expires_in: 3600 });
      }
      case "/functions/v1/app-mcp": {
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-access-token");
        const { id, method, params } = JSON.parse(String(init?.body));
        if (method === "initialize") return Response.json({ id, result: { protocolVersion: "2025-06-18" } });
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        assert.equal(params.name, "app_ping");
        return Response.json({ id, result: { content: [{ text: JSON.stringify({ status: "pong", role }) }] } });
      }
      default:
        throw new Error("Unexpected test URL");
    }
  });

  async function approve(url: URL) {
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("resource"), endpoint);
    challenge = url.searchParams.get("code_challenge");
    const callback = new URL(redirect);
    callback.search = new URLSearchParams({ state: "incorrect", code: "local-code" }).toString();
    assert.equal((await actualFetch(callback)).status, 400);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    assert.equal((await actualFetch(callback)).status, 200);
  }

  foreignIssuer = true;
  await assert.rejects(loginAppMcp(endpoint, { directory, open: approve }), /không khớp/);
  foreignIssuer = false;
  await assert.rejects(loginAppMcp(endpoint, { directory, open: async (url) => {
    const callback = new URL(redirect);
    callback.search = new URLSearchParams({ state: url.searchParams.get("state")!, error: "access_denied" }).toString();
    assert.equal((await actualFetch(callback)).status, 200);
  } }), /bị từ chối/);
  assert.equal(tokenExchanges, 0);
  role = "instructor";
  await assert.rejects(loginAppMcp(endpoint, { directory, open: approve }), /quyền admin/);
  assert.deepEqual(await fs.readdir(directory), []);
  role = "admin";
  await loginAppMcp(endpoint, { directory, open: approve });
  assert.equal(await getAppMcpToken(endpoint, directory), "test-access-token");
  await assert.rejects(getAppMcpToken("https://prod.example/functions/v1/app-mcp", directory), /Chưa có phiên/);
  const [file] = await fs.readdir(directory);
  const sessionPath = path.join(directory, file);
  const session = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  assert.deepEqual(Object.keys(session).sort(), ["endpoint", "expiresAt", "token"]);
  if (process.platform !== "win32") assert.equal((await fs.stat(sessionPath)).mode & 0o777, 0o600);
  await fs.writeFile(sessionPath, JSON.stringify({ ...session, expiresAt: Date.now() - 1 }));
  await assert.rejects(getAppMcpToken(endpoint, directory), /hết hạn/);
});
