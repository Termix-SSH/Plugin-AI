// Run beside the user's browser with Node 24. This helper never receives
// OAuth tokens, Termix session credentials or the PKCE verifier.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";

function requireValid(value) {
  if (!value) throw new Error("Invalid pairing");
}

function openBrowser(url) {
  const windows = process.platform === "win32";
  // Do not interpolate a URL into a shell command or print it to the terminal.
  const child = windows
    ? spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$ErrorActionPreference='Stop'; Start-Process -FilePath ([Console]::ReadLine())",
        ],
        { stdio: ["pipe", "ignore", "ignore"] },
      )
    : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
        stdio: "ignore",
      });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status) =>
      status === 0 ? resolve() : reject(new Error("Browser launch failed")),
    );
    if (windows) {
      child.stdin.on("error", reject);
      child.stdin.end(url + "\n");
    }
  });
}

export function relayFor(origin, ticket) {
  const base = new URL(origin);
  requireValid(
    base.protocol === "https:" &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash &&
      /^[\w-]{43}$/.test(ticket),
  );
  const url = new URL(
    base.pathname.replace(/\/$/, "") + "/plugin-api/ai/chatgpt/relay",
    base.origin,
  );
  requireValid(url.origin === base.origin);
  return async (data) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ ...data, ticket }),
    });
    requireValid(response.status === 200);
    return response.json();
  };
}

export async function pair(relay, launch = openBrowser, timeout = 300000) {
  let accept;
  const callback = new Promise((resolve) => {
    accept = resolve;
  });
  let port, state;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'",
    );
    try {
      requireValid(
        state &&
          req.method === "GET" &&
          req.headers.host === "127.0.0.1:" + port &&
          req.url.startsWith("/auth/callback?"),
      );
      const params = new URL(req.url, "http://127.0.0.1").searchParams;
      for (const key of ["code", "state", "client_id", "error"])
        requireValid(params.getAll(key).length <= 1);
      requireValid(params.get("state") === state);
      const code = params.get("code"),
        client = params.get("client_id");
      const denied = params.has("error");
      requireValid(denied || code);
      accept(denied ? { state, error: true } : { state, code, client });
      state = undefined;
      res.end("Return to the login helper. You can close this tab.");
    } catch {
      res.writeHead(400).end("Invalid callback.");
    }
  });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = server.address().port;
    const { authorize } = await relay({ port });
    const url = new URL(authorize);
    const p = url.searchParams;
    requireValid(
      url.origin === "https://auth.openai.com" &&
        url.pathname === "/api/accounts/authorize" &&
        !url.username &&
        !url.password &&
        !url.hash &&
        url.href === authorize,
    );
    requireValid(
      [...p.keys()].every((k) => p.getAll(k).length === 1) &&
        p.get("redirect_uri") ===
          "http://127.0.0.1:" + port + "/auth/callback" &&
        p.get("resource") === "https://api.openai.com/v1" &&
        p.get("code_challenge_method") === "S256" &&
        p.get("response_type") === "code" &&
        /^[\w-]{43}$/.test(p.get("state")),
    );
    state = p.get("state");
    const result = await Promise.race([
      Promise.all([callback, launch(authorize)]).then(([data]) => data),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Expired")), timeout);
      }),
    ]);
    const { proof, cancelled } = await relay(result);
    if (cancelled) return null;
    requireValid(/^[\w-]{22}$/.test(proof));
    return proof;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    console.log(
      "Use only your own trusted Termix site and a ticket from your own provider settings.",
    );
    const origin = await input.question("Termix HTTPS base URL: ");
    const ticket = await input.question("Pairing ticket: ");
    input.close();
    const proof = await pair(relayFor(origin.trim(), ticket.trim()));
    if (proof)
      console.log(
        "Enter this confirmation only in the same Termix settings panel:",
        proof,
      );
    else console.log("Sign-in cancelled.");
  } catch {
    console.error(
      "Could not pair. Check the trusted HTTPS URL, certificate and default browser. Start again in settings.",
    );
    process.exitCode = 1;
  } finally {
    input.close();
  }
}
