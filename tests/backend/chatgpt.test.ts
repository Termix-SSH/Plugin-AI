import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pair, relayFor } from "../../scripts/chatgpt-login.mjs";
import {
  direct,
  issuer,
  resource,
  scopes,
} from "../../src/backend/chatgpt/oauth.js";
import { browserSession } from "../../src/backend/chatgpt/routes.js";
import { compatible } from "../../src/backend/agents/types.js";
import { createAiRepository } from "../../src/backend/repository.js";
import { resolveProvider } from "../../src/backend/tasks/runner.js";
import { ALL_PERMISSIONS, startServer, type TestServer } from "./helpers";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const headers = { "sec-fetch-site": "same-origin" };
const client = "oaiapp_mock";
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(claims: object) {
  const now = Math.floor(Date.now() / 1000);
  const input =
    encode({ alg: "RS256", kid: "mock" }) +
    "." +
    encode({
      iss: issuer,
      sub: "synthetic",
      iat: now,
      exp: now + 3600,
      ...claims,
    });
  return (
    input +
    "." +
    sign("sha256", Buffer.from(input), privateKey).toString("base64url")
  );
}
const completed = {
  type: "response.completed",
  response: { usage: { input_tokens: 10, output_tokens: 2 } },
};
const call = {
  type: "response.output_item.done",
  item: {
    type: "function_call",
    namespace: "termix",
    call_id: "call_mock",
    name: "propose_create_host",
    arguments: JSON.stringify({ name: "Example", ip: "192.0.2.1" }),
  },
};
const sse = (...frames: unknown[]) =>
  new Response(
    frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join(""),
  );
let server: TestServer,
  dir: string,
  id: number,
  auth: URLSearchParams,
  issued: number;
let invalid: Record<string, unknown>,
  accessClaims: Record<string, unknown>,
  scope: string,
  refreshError: string,
  short: boolean,
  badSignature: boolean;
const responses: Response[] = [];
const requests: Record<string, any>[] = [];
const json = (value: unknown) => Response.json(value);
const remote = vi.fn(async (url: string, init: any) => {
  if (init.redirect !== "error") throw Error("Redirects forbidden");
  if (url === issuer + "/.well-known/openid-configuration")
    return json({
      issuer,
      jwks_uri: issuer + "/keys",
      revocation_endpoint: issuer + "/revoke",
    });
  if (url === issuer + "/keys")
    return json({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid: "mock" }],
    });
  if (url === issuer + "/revoke") return new Response();
  if (url === issuer + "/api/accounts/oauth/token") {
    const params = new URLSearchParams(init.body);
    const refresh = params.get("grant_type") === "refresh_token";
    if (refresh && refreshError)
      return Response.json(
        { error: refreshError },
        { status: refreshError === "temporary" ? 503 : 400 },
      );
    issued++;
    return json({
      scope,
      token_type: "Bearer",
      expires_in: short && !refresh ? 20 : 3600,
      refresh_token: "rotation-" + issued,
      ...(!refresh
        ? {
            id_token:
              jwt({ aud: client, nonce: auth.get("nonce"), ...invalid }) +
              (badSignature ? "x" : ""),
          }
        : {}),
      access_token: jwt({
        client_id: client,
        aud: resource,
        scope,
        ...accessClaims,
      }),
    });
  }
  if (!init.headers.authorization.startsWith("Bearer "))
    throw Error("Missing token");
  if (url === resource + "/models")
    return json({
      models: [
        { slug: "hidden", visibility: "hide" },
        { visibility: "list", slug: "example", display_name: "Example model" },
      ],
    });
  if (url === resource + "/responses") {
    requests.push(JSON.parse(init.body));
    return responses.shift() ?? sse(completed);
  }
  throw Error("Unexpected destination");
});

const post = (path: string, body: unknown, user = "user-1") =>
  server.request("POST", path, { body, user, headers });
const manage = (action: string, data = {}, user = "user-1") =>
  post("/providers/" + id + "/chatgpt", { action, ...data }, user);
const models = () =>
  server.request("GET", "/providers/" + id + "/models", { headers });
const chat = (data = {}) =>
  post("/ops/chat", {
    providerId: id,
    useChatGPTPlan: true,
    message: "Test",
    ...data,
  });
const patch = (body: unknown) =>
  server.request("PATCH", "/providers/" + id, { body, headers });

async function start() {
  const result = await manage("start");
  expect(result.body).toHaveProperty("ticket");
  return result.body.ticket;
}
async function claim() {
  const ticket = await start();
  const reply = await post("/chatgpt/relay", { ticket, port: 34567 });
  auth = new URL(reply.body.authorize).searchParams;
  return { ticket, state: auth.get("state"), client, code: "synthetic" };
}
async function login() {
  const data = await claim();
  const { proof } = (await post("/chatgpt/relay", data)).body;
  return manage("finish", { ticket: data.ticket, proof });
}
beforeEach(async () => {
  remote.mockClear();
  requests.length = responses.length = issued = 0;
  scope = scopes;
  refreshError = "";
  short = badSignature = false;
  invalid = {};
  accessClaims = {};
  dir = await mkdtemp(join(tmpdir(), "plan-test-"));
  server = await startServer({
    dataDir: dir,
    services: { "terminal.history": { list: async () => [] } },
    fetch: remote,
    permissions: [...ALL_PERMISSIONS, "hosts.create", "ai.ops.use"],
  });
  await server.enableFor("user-1");
  await server.enableFor("user-2");
  const created = await post("/providers", {
    providerType: "chatgpt",
    label: "Preview",
  });
  expect(created.status).toBe(201);
  id = created.body.provider.id;
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

describe("ChatGPT plan", () => {
  it("renews an invalid code with fresh PKCE and the issued client", async () => {
    remote
      .mockResolvedValueOnce(json({ issuer, jwks_uri: issuer + "/keys" }))
      .mockResolvedValueOnce(json({ keys: [{ kid: "mock" }] }))
      .mockResolvedValueOnce(
        Response.json({ error: "invalid_grant" }, { status: 400 }),
      );
    const { ticket } = (await login()).body;
    expect((await manage("status")).body.connected).toBe(false);
    const reply = await post("/chatgpt/relay", { ticket, port: 34568 });
    const next = new URL(reply.body.authorize).searchParams;
    expect(next.get("client_id")).toBe(client);
    for (const key of ["nonce", "state", "code_challenge"])
      expect(next.get(key)).not.toBe(auth.get(key));
  });
  it("rejects API keys even with browser headers", () => {
    expect(
      browserSession({
        apiKeyId: "synthetic",
        method: "GET",
        headers: { ...headers, "sec-fetch-mode": "cors" },
      } as never),
    ).toBeFalsy();
  });
  it("refuses an expired ticket and a callback from a different client", async () => {
    const ticket = await start();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
    try {
      expect(
        (await post("/chatgpt/relay", { ticket, port: 34567 })).status,
      ).toBe(400);
    } finally {
      now.mockRestore();
    }
    await login();
    const attempt = await claim();
    expect(
      (await post("/chatgpt/relay", { ...attempt, client: "other" })).status,
    ).toBe(400);
    expect(
      (await post("/chatgpt/relay", { ...attempt, client: undefined })).status,
    ).toBe(200);
  });
  it("never follows off-origin discovery metadata", async () => {
    remote.mockResolvedValueOnce(
      json({ issuer, jwks_uri: "https://example.invalid/keys" }),
    );
    expect((await login()).status).toBe(400);
    expect(remote).toHaveBeenCalledTimes(1);
  });
  it("clears local tokens even when revocation cannot be confirmed", async () => {
    await login();
    remote
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await manage("logout")).body.revoked).toBe(false);
    expect((await manage("status")).body.connected).toBe(false);
    expect(
      JSON.parse(server.mock.secretStore.get("user-1:chatgpt:" + id)!),
    ).toEqual({ subject: "synthetic", client, paused: false });
  });
  it("keeps plan diagnostics safe and never retries a request on another billing path", async () => {
    await login();
    await patch({ defaultModel: "example" });
    responses.push(
      Response.json(
        { detail: "private diagnostic" },
        { status: 403, headers: { "x-request-id": "req_example" } },
      ),
    );
    const { body } = await chat();
    expect(body).toContain("req_example");
    expect(body).not.toContain("private diagnostic");
    expect(requests).toHaveLength(1);
  });
  it("signs out on provider deletion and invalidates outstanding pairing", async () => {
    await login();
    const ticket = await start();
    const result = await server.request("DELETE", "/providers/" + id, {
      headers,
    });
    expect(result.status).toBe(200);
    expect(server.mock.secretStore.has("user-1:chatgpt:" + id)).toBe(false);
    expect((await post("/chatgpt/relay", { ticket, port: 34567 })).status).toBe(
      400,
    );
  });
  it("binds the real helper callback to a single provider, actor and short-lived ticket", async () => {
    const ticket = await start();
    const proof = await pair(
      async (data: object) =>
        (await post("/chatgpt/relay", { ticket, ...data })).body,
      async (url: string) => {
        const target = new URL(url);
        expect(target.origin).toBe(issuer);
        auth = target.searchParams;
        expect(auth.get("client_id")).toBe("dynamic_agent_client");
        expect(auth.get("scope")).toBe(scopes);
        expect(auth.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
        const cb = new URL(auth.get("redirect_uri")!);
        expect(cb.hostname).toBe("127.0.0.1");
        cb.search = new URLSearchParams({
          code: "mock",
          state: "wrong",
          client_id: client,
        }).toString();
        expect((await fetch(cb)).status).toBe(400);
        cb.searchParams.set("state", auth.get("state")!);
        expect((await fetch(cb)).status).toBe(200);
      },
    );
    expect(
      (await manage("finish", { ticket, proof }, "user-2")).status,
    ).not.toBe(200);
    expect((await manage("finish", { ticket, proof: "wrong" })).status).toBe(
      400,
    );
    expect(issued).toBe(0);
    expect((await manage("finish", { ticket, proof })).body).toEqual({
      enabled: true,
      welcome: true,
    });
    expect((await manage("finish", { ticket, proof })).status).toBe(400);
    const params = new URLSearchParams(
      remote.mock.calls.find(([url]) => url.endsWith("/token"))![1].body,
    );
    expect(params.get("client_id")).toBe(client);
    expect(params.get("redirect_uri")).toBe(auth.get("redirect_uri"));
    expect(
      createHash("sha256")
        .update(params.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(auth.get("code_challenge"));
    expect(server.mock.secretStore.has("user-1:provider:" + id)).toBe(false);
    expect(server.mock.secretStore.has("user-1:chatgpt:" + id)).toBe(true);
    expect(
      JSON.stringify((await server.request("GET", "/providers")).body),
    ).not.toContain("rotation-");
    expect(
      (
        await server.request("GET", "/providers/" + id + "/models", {
          user: "user-2",
        })
      ).status,
    ).toBe(404);
    expect((await models()).body).toEqual({
      catalog: [{ slug: "example", display_name: "Example model" }],
      models: ["example"],
    });
    expect(() => relayFor("http://example.invalid", ticket)).toThrow();
  });
  it("refuses tampering, cancellation, reuse and wrong provider types", async () => {
    const data = await claim();
    for (const change of [
      { state: "wrong" },
      { client: undefined },
      { client: "dynamic_agent_client" },
    ])
      expect(
        (await post("/chatgpt/relay", { ...data, ...change })).status,
      ).toBe(400);
    expect(
      (await post("/chatgpt/relay", { ...data, error: true })).body.cancelled,
    ).toBe(true);
    expect((await post("/chatgpt/relay", data)).status).toBe(400);
    for (const bad of [
      { apiKey: "mock" },
      { baseUrl: "https://example.invalid" },
      { providerType: "openai" },
      { advanced: { temperature: 1 } },
    ])
      expect((await patch(bad)).status).toBe(400);
    const other = await post("/providers", {
      label: "Second",
      providerType: "ollama",
      baseUrl: "https://example.invalid",
    });
    expect(
      (
        await post("/providers/" + other.body.provider.id + "/chatgpt", {
          action: "start",
        })
      ).status,
    ).not.toBe(200);
    expect(issued).toBe(0);
  });
  it.each([
    { nonce: "wrong" },
    { iss: "wrong" },
    { exp: 1 },
    { aud: "wrong" },
    { sub: "wrong" },
  ])("rejects invalid ID claims %j", async (change) => {
    invalid = change;
    expect((await login()).status).toBe(400);
    expect((await manage("status")).body.connected).toBe(false);
  });
  it("rejects bad signatures and misbound access tokens", async () => {
    badSignature = true;
    expect((await login()).status).toBe(400);
    badSignature = false;
    for (const change of [
      { client_id: "wrong" },
      { aud: "wrong" },
      { nbf: 9999999999 },
    ]) {
      accessClaims = change;
      expect((await login()).status).toBe(400);
    }
  });
  it("preserves disabled grants and requests consent only on explicit retry", async () => {
    scope = scopes.replace(direct, "");
    expect((await login()).body.enabled).toBe(false);
    expect((await models()).status).toBe(502);
    scope = scopes;
    expect((await login()).body.enabled).toBe(true);
    expect(auth.get("prompt")).toBe("consent");
  });
  it("rotates once under concurrency, revokes the newest token and preserves registration", async () => {
    short = true;
    await login();
    const host = auth.get("ext_agent_host_id");
    const result = await Promise.all([models(), models(), models()]);
    expect(result.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(issued).toBe(2);
    expect((await manage("logout")).body.revoked).toBe(true);
    const params = new URLSearchParams(
      remote.mock.calls.find(([url]) => url.endsWith("/revoke"))![1].body,
    );
    expect(params.get("token")).toBe("rotation-2");
    expect((await models()).status).toBe(502);
    const again = await login();
    expect(again.body.welcome).toBe(false);
    expect(auth.get("client_id")).toBe(client);
    expect(auth.has("agent_name_hint")).toBe(false);
    expect(auth.get("ext_agent_host_id")).toBe(host);
    invalid = { sub: "another" };
    accessClaims = { sub: "another" };
    expect((await login()).status).toBe(400);
    expect((await manage("status")).body.connected).toBe(true);
  });
  it("preserves transient refresh failures and clears terminal grants", async () => {
    short = true;
    await login();
    refreshError = "temporary";
    expect((await models()).status).toBe(502);
    expect((await manage("status")).body.connected).toBe(true);
    refreshError = "invalid_grant";
    expect((await models()).status).toBe(502);
    expect((await manage("status")).body.connected).toBe(false);
  });
  it("streams a namespaced tool round trip, persists history and requires owner approval", async () => {
    await login();
    expect((await patch({ defaultModel: "hidden" })).status).toBe(400);
    expect((await patch({ defaultModel: "example" })).status).toBe(200);
    responses.push(
      sse(call, completed),
      sse({ type: "response.output_text.delta", delta: "Review" }, completed),
    );
    const result = await chat();
    expect(result.body).toContain("Review");
    expect(requests).toHaveLength(2);
    expect(Object.keys(requests[0]).sort()).toEqual([
      "input",
      "instructions",
      "model",
      "store",
      "stream",
      "tools",
    ]);
    expect(requests[0]).toMatchObject({
      store: false,
      stream: true,
      model: "example",
      tools: [{ type: "namespace", name: "termix" }],
    });
    expect(
      requests[0].tools[0].tools.some((t: any) =>
        [
          "termix",
          "run_command",
          "run_readonly_command",
          "get_command_history",
        ].includes(t.name),
      ),
    ).toBe(false);
    expect(requests[1].input[1]).toMatchObject({
      type: "function_call",
      namespace: "termix",
      call_id: "call_mock",
    });
    expect(requests[1].input[2]).toMatchObject({
      type: "function_call_output",
      call_id: "call_mock",
    });
    expect(requests[1].input[2].output).toContain("awaiting_user_approval");
    const history = await server.request("GET", "/ops/conversations/1");
    expect(history.body.proposals[0].status).toBe("pending");
    expect((await post("/proposals/1/apply", {}, "user-2")).status).toBe(404);
    expect(
      (await server.request("POST", "/proposals/1/apply", { body: {} })).status,
    ).toBe(403);
    const create = vi.spyOn(server.mock.ctx.hosts, "create");
    const approvals = await Promise.all([
      post("/proposals/1/apply", {}),
      post("/proposals/1/apply", {}),
    ]);
    expect(approvals.filter((r) => r.status === 200)).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await post("/proposals/1/apply", {})).status).not.toBe(200);
    await chat({ conversationId: 1 });
    expect(requests[2].input[1].namespace).toBe("termix");
    expect(JSON.parse(requests[2].input[2].output).status).toBe("applied");
  });
  it("never replays a failed approval or logs its raw error", async () => {
    await login();
    await patch({ defaultModel: "example" });
    responses.push(sse(call, completed));
    await chat();
    const create = vi
      .spyOn(server.mock.ctx.hosts, "create")
      .mockRejectedValue(new Error("private diagnostic"));
    const failure = await post("/proposals/1/apply", {});
    expect(failure.body.status).toBe("failed");
    expect(JSON.stringify([failure.body, server.mock.audits])).not.toContain(
      "private diagnostic",
    );
    expect((await post("/proposals/1/apply", {})).status).not.toBe(200);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("drops buffered calls after sign-out", async () => {
    await login();
    await patch({ defaultModel: "example" });
    let release!: (response: Response) => void;
    const buffered = new Promise<Response>((resolve) => {
      release = resolve;
    });
    remote.mockReturnValueOnce(buffered);
    const run = chat();
    await vi.waitFor(() =>
      expect(remote.mock.lastCall?.[0]).toBe(resource + "/responses"),
    );
    try {
      expect((await manage("logout")).body.revoked).toBe(true);
    } finally {
      release(sse(call, completed));
    }
    const result = await run;
    expect(result.body).not.toContain('"type":"proposal"');
    expect(result.body).toContain("ChatGPT session changed");
    expect(
      (await server.request("GET", "/ops/conversations/1")).body.proposals,
    ).toEqual([]);
  });
  it("requires current shell permission and refuses terminal completion of assistant proposals", async () => {
    await login();
    await patch({ defaultModel: "example" });
    responses.push(
      sse(
        {
          ...call,
          item: {
            ...call.item,
            name: "propose_run_command",
            arguments: JSON.stringify({
              hostId: 1,
              command: "uptime",
              explanation: "Check uptime",
            }),
          },
        },
        completed,
      ),
    );
    expect((await chat()).body).toContain('"type":"proposal"');
    vi.spyOn(server.mock.ctx.rbac, "has").mockResolvedValue(false);
    expect((await post("/proposals/1/apply", {})).status).toBe(403);
    expect(
      (await post("/proposals/1/mark-run-in-terminal", { hostId: 1 })).status,
    ).toBe(400);
    expect((await server.request("POST", "/proposals/1/reject")).status).toBe(
      403,
    );
    expect((await post("/proposals/1/reject", {})).status).toBe(200);
  });
  it("pauses on a catalog limit until explicitly resumed", async () => {
    await login();
    remote.mockResolvedValueOnce(
      Response.json(
        { error: { code: "subscription_sharing_usage_limit_exceeded" } },
        { status: 429 },
      ),
    );
    expect((await models()).body.error).toContain("Manage usage");
    expect((await manage("status")).body.paused).toBe(true);
    expect((await models()).body.error).toContain("paused");
    await manage("resume");
    expect((await models()).status).toBe(200);
  });
  it("never executes unfinished or foreign calls and pauses on a streamed limit", async () => {
    await login();
    await patch({ defaultModel: "example" });
    for (const response of [
      sse(call),
      sse(call, { type: "response.incomplete" }),
      sse({ ...call, item: { ...call.item, namespace: "other" } }, completed),
      sse(call, {
        type: "response.failed",
        response: {
          error: {
            code: "subscription_sharing_usage_limit_exceeded",
            message: "private diagnostic",
          },
        },
      }),
    ]) {
      responses.push(response);
      const { body } = await chat();
      expect(body).toContain('"type":"error"');
      expect(body).not.toContain('"type":"proposal"');
      expect(body).not.toContain("private diagnostic");
    }
    expect((await chat()).body.error).toContain("usage paused");
    expect(requests).toHaveLength(4);
    await manage("resume");
    await chat();
    expect(requests).toHaveLength(5);
  });
  it("keeps plan spending out of automation, agent, key and implicit paths", async () => {
    await login();
    await patch({ defaultModel: "example" });
    const repo = await createAiRepository(server.mock.ctx);
    expect(
      await resolveProvider(repo, "user-1", { providerId: id, model: null }),
    ).toBeNull();
    expect(
      (await repo.findProviderWithSecret(id, "user-1"))?.apiKey,
    ).toBeNull();
    expect(compatible("codex", "chatgpt")).toBe(false);
    expect(
      (
        await server.request("PUT", "/tasks/preferences", {
          body: { providerId: id },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await server.request("POST", "/ops/chat", {
          body: { providerId: id, useChatGPTPlan: true, message: "test" },
        })
      ).status,
    ).toBe(403);
    expect((await chat({ useChatGPTPlan: false })).status).toBe(403);
    expect(
      (await post("/chat/stream", { providerId: id, message: "test" })).status,
    ).toBe(403);
    expect((await chat({ model: "other" })).status).toBe(403);
    const entity = server.mock.syncEntities.find(
      (e) => e.type === "aiProviders",
    )!;
    const row = { providerType: "chatgpt", id, userId: "user-1" };
    expect(await entity.shouldSync!(row)).toBe(false);
    await expect(entity.serialize!(row, async () => null)).rejects.toThrow(
      "local",
    );
    await expect(entity.deserialize!(row, async () => null)).rejects.toThrow(
      "local",
    );
    await expect(entity.remove!(row, "user-1")).rejects.toThrow("local");
    expect(requests.length).toBe(0);
  });
});
