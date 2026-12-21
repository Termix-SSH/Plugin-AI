import { randomUUID } from "node:crypto";
import { mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { AiRepository } from "../repository.js";
import { AiProviderError, type ProviderConfig } from "../providers/types.js";
import { resolveAiAccess } from "../gating.js";
import {
  check,
  exchange,
  Expired,
  resource,
  revoke,
  type Registration,
} from "./oauth.js";

export function safeError(error: unknown) {
  return error instanceof AiProviderError
    ? error
    : new AiProviderError(
        "ChatGPT request failed. Check connectivity and sign-in.",
      );
}

export async function hostId(ctx: PluginContext) {
  const path = join(await ctx.files.dataDir(), "chatgpt-host");
  try {
    await writeFile(path, "urn:uuid:" + randomUUID(), {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const id = await readFile(path, "utf8");
  check(/^urn:uuid:[a-f0-9-]{36}$/.test(id));
  return id;
}

// Serialize read/rotate/write even across overlapping plugin workers sharing
// the installation's data directory. Never steal an apparently stale lock.
async function exclusive<T>(
  ctx: PluginContext,
  id: number,
  work: () => Promise<T>,
) {
  const path = join(await ctx.files.dataDir(), "chatgpt-" + id + ".lock");
  for (let i = 0; ; i++) {
    try {
      await mkdir(path, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (i >= 200)
        throw new AiProviderError(
          "ChatGPT session busy. Retry later or ask the administrator to check the session lock.",
        );
      await wait(100);
    }
  }
  try {
    return await work();
  } finally {
    await rmdir(path);
  }
}

export function createSessions(ctx: PluginContext, repo: AiRepository) {
  const running = new Map<number, AbortController>();
  function stop(id: number) {
    running.get(id)?.abort();
    running.delete(id);
  }
  ctx.disposables.add(() => {
    for (const id of running.keys()) stop(id);
  });
  function session(user: string, id: number) {
    const key = "chatgpt:" + id;
    const valid = async () => {
      check(user && user === ctx.currentActor());
      const row = await repo.findProvider(id, user);
      return (
        row?.providerType === "chatgpt" &&
        row.enabled &&
        !row.apiKeyPrefix &&
        !row.baseUrl
      );
    };
    const read = async (): Promise<Registration | null> => {
      check(await valid());
      const raw = await ctx.secrets.get(key);
      try {
        return raw ? JSON.parse(raw) : null;
      } catch {
        throw new AiProviderError("Cannot read the stored ChatGPT session.");
      }
    };
    const save = async (record: Registration) =>
      ctx.secrets.set(key, JSON.stringify(record));
    const change = <T>(fn: (record: Registration | null) => Promise<T>) =>
      exclusive(ctx, id, async () => fn(await read()));
    const access = () =>
      change(async (record) => {
        if (!record?.tokens) throw new Expired();
        if (record.paused)
          throw new AiProviderError(
            "ChatGPT usage paused. Manage usage, then resume in provider settings.",
          );
        if (!record.tokens.enabled)
          throw new AiProviderError(
            "ChatGPT plan permission is disabled. Enable it in provider settings.",
          );
        if (
          record.tokens.expires <= Date.now() + 60000 &&
          Date.now() >= record.tokens.earliest
        ) {
          try {
            const next = await exchange(ctx.fetch, record.client, record);
            await save(next);
            record = next;
          } catch (error) {
            if (error instanceof Expired) {
              stop(id);
              await save({ ...record, tokens: undefined });
            }
            throw error;
          }
        }
        if (!record.tokens?.enabled || record.tokens.expires <= Date.now())
          throw new AiProviderError(
            "ChatGPT plan permission unavailable. Check provider settings.",
          );
        return record.tokens.access;
      });
    return {
      valid,
      read,
      connect: (
        client: string,
        auth: NonNullable<Parameters<typeof exchange>[3]>,
      ) =>
        change(async (previous) => {
          const next = await exchange(ctx.fetch, client, previous, auth);
          const welcome =
            next.tokens?.enabled && !(await ctx.secrets.get("chatgpt-welcome"));
          stop(id);
          await save(next);
          if (welcome) await ctx.secrets.set("chatgpt-welcome", "shown");
          return { enabled: next.tokens?.enabled, welcome };
        }),
      logout: (remove = false) =>
        change(async (record) => {
          stop(id);
          const revoked = !record || (await revoke(ctx.fetch, record));
          if (remove) {
            await ctx.secrets.delete(key);
            await repo.deleteProvider(id, user);
          } else if (record)
            await save({ ...record, tokens: undefined, paused: false });
          return { revoked };
        }),
      resume: () =>
        change(async (record) => {
          check(record?.tokens?.enabled);
          await save({ ...record, paused: false });
        }),
      config(interactive = false): ProviderConfig {
        let controller = running.get(id);
        if (!controller) {
          controller = new AbortController();
          running.set(id, controller);
        }
        const sessionSignal = controller.signal;
        return {
          providerType: "chatgpt",
          planSignal: sessionSignal,
          pausePlan: () =>
            change(async (record) => {
              if (record && !sessionSignal.aborted)
                await save({ ...record, paused: true });
            }),
          fetch: async (url, init) => {
            try {
              const inference =
                url === resource + "/responses" && init.method === "POST";
              check(
                inference
                  ? interactive
                  : url === resource + "/models" && init.method === "GET",
              );
              const signal = init.signal
                ? AbortSignal.any([sessionSignal, init.signal])
                : sessionSignal;
              signal.throwIfAborted();
              if (
                inference &&
                (!(await resolveAiAccess(ctx.settings, user)).enabled ||
                  !(await ctx.rbac.has("use")))
              )
                throw new AiProviderError("AI Assistant access disabled.");
              const token = await access();
              signal.throwIfAborted();
              const response = await ctx.fetch(url, {
                method: init.method,
                headers: {
                  authorization: "Bearer " + token,
                  "content-type": "application/json",
                },
                body: inference ? String(init.body) : undefined,
                redirect: "error",
                signal,
                timeoutMs: inference ? 600000 : 30000,
              });
              signal.throwIfAborted();
              return response;
            } catch (error) {
              throw safeError(error);
            }
          },
        };
      },
    };
  }
  return session;
}
export type Sessions = ReturnType<typeof createSessions>;
