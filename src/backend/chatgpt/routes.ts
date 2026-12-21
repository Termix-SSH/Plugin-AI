import { readFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import type { Request, Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { createAiGate } from "../gating.js";
import { AiProviderError } from "../providers/types.js";
import {
  check,
  dynamic,
  issuer,
  resource,
  scopes,
  InvalidCode,
} from "./oauth.js";
import { hostId, safeError, type Sessions } from "./session.js";

const random = () => randomBytes(32).toString("base64url");
const lifetime = 5 * 60 * 1000;
interface Attempt {
  user: string;
  id: number;
  expires: number;
  client?: string;
  host: string;
  consent: boolean;
  verifier: string;
  nonce: string;
  state: string;
  uri?: string;
  callback?: { code: string; client: string; proof: string };
}

// Core supplies apiKeyId on 26.12+. The opaque plugin frame uses a null
// origin. Fetch metadata is an extra UI guard, never a substitute for RBAC.
export function browserSession(req: Request) {
  return (
    !(req as Request & { apiKeyId?: string }).apiKeyId &&
    (req.headers["sec-fetch-site"] === "same-origin" ||
      (req.headers.origin === "null" &&
        req.headers["sec-fetch-site"] === "cross-site")) &&
    ["cors", "same-origin"].includes(req.headers["sec-fetch-mode"] ?? "") &&
    (req.method === "DELETE" ||
      req.method === "GET" ||
      req.is("application/json"))
  );
}

export function registerPlanRoutes(
  router: Router,
  ctx: PluginContext,
  sessions: Sessions,
) {
  const pending = new Map<string, Attempt>();
  const gate = createAiGate(ctx.settings, () => ctx.currentActor()) as never;
  const manage = ctx.rbac.require("manage_providers") as never;
  /**
   * @openapi
   * /plugin-api/ai/chatgpt/helper:
   *   get:
   *     summary: Download the bundled loopback helper for the browser computer
   *     responses:
   *       200:
   *         description: Standalone Node script without any session data.
   */
  router.get("/chatgpt/helper", manage, gate, async (_req, res) => {
    try {
      const script = await readFile(
        new URL("./vendor/chatgpt-login.mjs", import.meta.url),
      );
      res
        .attachment("chatgpt-login.mjs")
        .type("application/octet-stream")
        .send(script);
    } catch {
      res
        .status(404)
        .json({ error: "Use the helper from the matching plugin source." });
    }
  });
  function cancel(id: number) {
    for (const [key, value] of pending)
      if (value.id === id) pending.delete(key);
  }
  function lookup(ticket: unknown) {
    check(typeof ticket === "string");
    const attempt = pending.get(ticket);
    check(attempt && attempt.expires > Date.now());
    return attempt;
  }
  const timer = setInterval(() => {
    for (const [key, value] of pending)
      if (value.expires <= Date.now()) pending.delete(key);
  }, 30000);
  timer.unref();
  ctx.disposables.add(() => {
    clearInterval(timer);
    pending.clear();
  });

  /**
   * @openapi
   * /plugin-api/ai/chatgpt/relay:
   *   post:
   *     summary: Claim a one-time pairing ticket or deposit its loopback callback
   *     description: Public helper endpoint. Cannot exchange codes or read sessions.
   *     security: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [ticket]
   *             properties:
   *               ticket: { type: string, writeOnly: true }
   *               port: { type: integer, minimum: 1024, maximum: 65535 }
   *               state: { type: string, writeOnly: true }
   *               client: { type: string, nullable: true }
   *               code: { type: string, writeOnly: true }
   *               error: { type: boolean }
   *     responses:
   *       200:
   *         description: Authorization URL or single-use confirmation proof.
   */
  router.post("/chatgpt/relay", (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const { ticket, port, state, client, code, error } = req.body ?? {};
      const a = lookup(ticket);
      check(req.is("application/json") && !a.callback);
      if (!a.uri) {
        check(Number.isInteger(port) && port >= 1024 && port <= 65535);
        a.uri = "http://127.0.0.1:" + port + "/auth/callback";
        const params = new URLSearchParams({
          client_id: a.client ?? dynamic,
          ...(!a.client ? { agent_name_hint: "Termix AI Assistant" } : {}),
          ext_agent_host_id: a.host,
          response_type: "code",
          redirect_uri: a.uri,
          scope: scopes,
          resource,
          state: a.state,
          nonce: a.nonce,
          code_challenge_method: "S256",
          code_challenge: createHash("sha256")
            .update(a.verifier)
            .digest("base64url"),
          ...(a.consent ? { prompt: "consent" } : {}),
        });
        return res.json({
          authorize: issuer + "/api/accounts/authorize?" + params,
        });
      }
      check(state === a.state);
      if (error !== undefined) {
        pending.delete(ticket);
        return res.json({ cancelled: true });
      }
      const issued = client ?? a.client;
      check(
        typeof issued === "string" &&
          /^[\w.-]{1,256}$/.test(issued) &&
          issued !== dynamic &&
          (!a.client || a.client === issued),
      );
      check(typeof code === "string" && code.length > 0 && code.length <= 8192);
      const proof = randomBytes(16).toString("base64url");
      a.callback = { code, client: issued, proof };
      return res.json({ proof });
    } catch {
      return res
        .status(400)
        .json({ error: "Invalid or expired ChatGPT pairing." });
    }
  });

  /**
   * @openapi
   * /plugin-api/ai/providers/{id}/chatgpt:
   *   post:
   *     summary: Manage the signed-in user's ChatGPT registration
   *     description: Requires a browser session. Only finish accepts the pairing ticket and proof.
   *     security:
   *       - bearerAuth: []
   *       - cookieAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [action]
   *             properties:
   *               action:
   *                 type: string
   *                 enum: [status, start, finish, resume, logout]
   *               ticket: { type: string, writeOnly: true }
   *               proof: { type: string, writeOnly: true }
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: Plan status, pairing ticket or action result.
   */
  router.post("/providers/:id/chatgpt", manage, gate, async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!browserSession(req))
      return res
        .status(403)
        .json({ error: "Use ChatGPT settings in a secure browser session." });
    try {
      const id = Number(req.params.id),
        user = ctx.currentActor()!;
      check(Number.isSafeInteger(id) && id > 0);
      const session = sessions(user, id);
      if (!(await session.valid()))
        return res.status(404).json({ error: "ChatGPT provider not found." });
      const { action, ticket, proof } = req.body ?? {};
      const record = await session.read();
      function begin(host: string, client?: string) {
        cancel(id);
        check(pending.size < 512);
        const key = random();
        pending.set(key, {
          user,
          id,
          host,
          client,
          expires: Date.now() + lifetime,
          consent: !!record?.tokens && !record.tokens.enabled,
          nonce: random(),
          state: random(),
          verifier: random(),
        });
        return res.json({ ticket: key });
      }
      switch (action) {
        case "status":
          return res.json({
            connected: !!record?.tokens,
            enabled: !!record?.tokens?.enabled,
            paused: !!record?.paused,
          });
        case "start":
          return begin(await hostId(ctx), record?.client);
        case "finish": {
          const a = lookup(ticket);
          check(
            a.user === user &&
              a.id === id &&
              a.uri &&
              a.callback &&
              a.callback.proof === proof &&
              (!record || a.client === record.client),
          );
          pending.delete(ticket);
          try {
            const result = await session.connect(a.callback.client, {
              code: a.callback.code,
              uri: a.uri,
              nonce: a.nonce,
              verifier: a.verifier,
            });
            return res.json(result);
          } catch (error) {
            // Keep the issued client only in a fresh attempt. Never store
            // an unverified registration or reuse the rejected code.
            if (error instanceof InvalidCode)
              return begin(a.host, a.callback.client);
            throw error;
          }
        }
        case "logout":
          cancel(id);
          return res.json(await session.logout());
        case "resume":
          await session.resume();
          return res.json({ paused: false });
        default:
          throw new AiProviderError("Unknown ChatGPT action.");
      }
    } catch (error) {
      return res.status(400).json({ error: safeError(error).message });
    }
  });
  return cancel;
}
