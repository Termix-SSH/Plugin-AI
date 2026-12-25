import { createPublicKey, verify } from "node:crypto";
import type { PluginFetch } from "@termix-ssh/plugin-sdk/backend";
import { AiProviderError } from "../providers/types.js";

export const issuer = "https://auth.openai.com";
export const resource = "https://api.openai.com/v1";
export const direct = "chatgpt.tokens.use.direct";
export const scopes =
  "openid profile email offline_access resource.invoke " + direct;
export const dynamic = "dynamic_agent_client";

export interface Registration {
  client: string;
  subject: string;
  tokens?: Tokens;
  paused?: boolean;
}
interface Tokens {
  access: string;
  refresh?: string;
  id: string;
  expires: number;
  earliest: number;
  scope: string[];
  enabled: boolean;
}

export function check(ok: unknown): asserts ok {
  if (!ok)
    throw new AiProviderError(
      "ChatGPT could not verify this sign-in. Start again in provider settings.",
    );
}
function field(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 32768 &&
    !/\s/.test(value)
  );
}
async function endpoint(
  fetch: PluginFetch,
  key: "jwks_uri" | "revocation_endpoint",
) {
  const response = await fetch(issuer + "/.well-known/openid-configuration", {
    redirect: "error",
    timeoutMs: 10000,
  });
  check(response.ok);
  const config = await response.json();
  check(config.issuer === issuer && typeof config[key] === "string");
  const url = new URL(config[key]);
  check(
    url.origin === issuer &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );
  return url.href;
}
type Key = JsonWebKey & { kid: string };

function claims(jwt: string, keys: Key[], audience: string) {
  const parts = jwt.split(".");
  check(parts.length === 3 && parts.every((p) => /^[\w-]+$/.test(p)));
  const [header, payload, signature] = parts;
  const { alg, kid, crit } = JSON.parse(
    Buffer.from(header, "base64url").toString(),
  );
  check(!crit && field(kid) && (alg === "RS256" || alg === "ES256"));
  const key = keys.find(
    (k) =>
      k.kid === kid && (!k.use || k.use === "sig") && (!k.alg || k.alg === alg),
  );
  check(
    key &&
      (alg === "RS256"
        ? key.kty === "RSA"
        : key.kty === "EC" && key.crv === "P-256"),
  );
  check(
    verify(
      "sha256",
      Buffer.from(header + "." + payload),
      {
        key: createPublicKey({ key, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(signature, "base64url"),
    ),
  );
  const c = JSON.parse(Buffer.from(payload, "base64url").toString());
  const now = Date.now() / 1000;
  check(
    c.iss === issuer &&
      field(c.sub) &&
      Number.isSafeInteger(c.exp) &&
      c.exp > now &&
      Number.isSafeInteger(c.iat) &&
      c.iat <= now + 60 &&
      c.iat < c.exp &&
      (c.nbf === undefined ||
        (Number.isSafeInteger(c.nbf) && c.nbf <= now + 30)),
  );
  const audiences = Array.isArray(c.aud) ? c.aud : [c.aud];
  check(
    audiences.includes(audience) &&
      (audiences.length === 1 || c.azp === audience) &&
      (c.azp === undefined || c.azp === audience),
  );
  return c;
}

const terminal = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);
export class InvalidCode extends AiProviderError {}

export class Expired extends AiProviderError {
  constructor() {
    super(
      "ChatGPT sign-in expired. Continue with ChatGPT in provider settings.",
    );
  }
}

const form = (params: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
  redirect: "error" as const,
  timeoutMs: 15000,
});

export async function exchange(
  fetch: PluginFetch,
  client: string,
  previous: Registration | null,
  auth?: { code: string; verifier: string; uri: string; nonce: string },
): Promise<Registration> {
  check(
    field(client) &&
      client !== dynamic &&
      (!previous || previous.client === client),
  );
  const old = previous?.tokens;
  const grant: Record<string, string> = auth
    ? {
        grant_type: "authorization_code",
        code: auth.code,
        code_verifier: auth.verifier,
        redirect_uri: auth.uri,
      }
    : { grant_type: "refresh_token", refresh_token: old?.refresh ?? "" };
  check(auth || old?.refresh);
  // Resolve verification keys before consuming a single-use grant.
  const jwks = await fetch(await endpoint(fetch, "jwks_uri"), {
    redirect: "error",
  });
  check(jwks.ok);
  const { keys } = await jwks.json();
  check(Array.isArray(keys) && keys.length);
  const response = await fetch(
    issuer + "/api/accounts/oauth/token",
    form({ ...grant, client_id: client, resource }),
  );
  const body = await response.json().catch(() => null);
  if (response.status !== 200) {
    const error = body?.error?.code ?? body?.error;
    if (auth && error === "invalid_grant" && response.status === 400)
      throw new InvalidCode("Start a fresh ChatGPT sign-in.");
    if (!auth && terminal.has(error) && [400, 401].includes(response.status))
      throw new Expired();
    if (error === "invalid_client")
      throw new AiProviderError("ChatGPT rejected the client registration.");
    throw new AiProviderError(
      "ChatGPT token exchange failed (" +
        response.status +
        "). Try again later.",
    );
  }
  check(
    body?.token_type?.toLowerCase() === "bearer" &&
      field(body.access_token) &&
      typeof body.scope === "string" &&
      Number.isSafeInteger(body.expires_in) &&
      body.expires_in > 0,
  );
  const access = claims(body.access_token, keys, resource);
  check(access.client_id === client && typeof access.scope === "string");
  if (auth || body.id_token !== undefined) {
    check(field(body.id_token));
    const id = claims(body.id_token, keys, client);
    check(id.sub === access.sub && (!auth || id.nonce === auth.nonce));
  }
  check(!previous || previous.subject === access.sub);
  const scope: string[] = body.scope.split(/\s+/).filter(Boolean);
  const granted = access.scope.split(/\s+/);
  const enabled = ["resource.invoke", direct].every(
    (s) => scope.includes(s) && granted.includes(s),
  );
  check(
    scope.includes("openid") &&
      (!enabled ||
        (scope.includes("offline_access") &&
          granted.includes("openid") &&
          granted.includes("offline_access"))),
  );
  if (scope.includes("offline_access") || !auth)
    check(field(body.refresh_token) && body.refresh_token !== old?.refresh);
  const earliest = body.earliest_refresh_at;
  return {
    ...previous,
    subject: access.sub,
    client,
    paused: auth ? false : previous?.paused,
    tokens: {
      id: body.id_token ?? old?.id,
      access: body.access_token,
      refresh: field(body.refresh_token) ? body.refresh_token : undefined,
      scope,
      enabled,
      expires: Math.min(access.exp * 1000, Date.now() + body.expires_in * 1000),
      earliest: Number.isFinite(Number(earliest))
        ? Number(earliest) * 1000
        : Date.parse(earliest) || 0,
    },
  };
}

export async function revoke(fetch: PluginFetch, record: Registration) {
  const token = record.tokens?.refresh;
  if (!token) return true;
  for (let i = 0; i < 2; i++) {
    try {
      const response = await fetch(
        await endpoint(fetch, "revocation_endpoint"),
        form({
          client_id: record.client,
          token,
          token_type_hint: "refresh_token",
        }),
      );
      if (response.status === 200) return true;
      if (response.status < 500) return false;
    } catch {
      /* One retry, then tell the user. */
    }
    if (!i) await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}
