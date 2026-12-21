import { readSseLines } from "../providers/http.js";
import { toResponsesInput } from "../providers/openai-responses.js";
import {
  AiProviderError,
  type ChatChunk,
  type ProviderAdapter,
  type ProviderConfig,
  type ToolCall,
} from "../providers/types.js";
import { resource } from "./oauth.js";
import { safeError } from "./session.js";

const namespace = "termix";
async function failure(
  config: ProviderConfig,
  response: Response,
  code?: string,
): Promise<never> {
  let message = "ChatGPT rejected the request.";
  if (code === "subscription_sharing_usage_limit_exceeded") {
    await config.pausePlan?.();
    message =
      "ChatGPT plan or app limit reached. Manage usage, then resume in provider settings.";
  } else if (
    response.status === 503 ||
    code === "subscription_sharing_usage_unavailable" ||
    code === "subscription_sharing_user_unavailable"
  ) {
    message = "ChatGPT usage temporarily unavailable. Try again later.";
  } else if (
    response.status === 401 ||
    code === "subscription_sharing_invalid_user"
  ) {
    message =
      "Check your ChatGPT account and plan permission in provider settings.";
  } else if (
    response.status === 403 ||
    code === "subscription_sharing_user_not_eligible"
  ) {
    message =
      "ChatGPT plan access restricted by eligibility, region or policy.";
  } else if (code === "subscription_sharing_unsupported_capability") {
    message =
      "ChatGPT does not support this request. Check the model and tools.";
  }
  // Never forward upstream diagnostic text, which can include request data.
  const request = response.headers.get("x-request-id");
  const info = [
    response.status,
    typeof code === "string" &&
    /^(subscription_sharing_|chatpass_v2_)[a-z_]{1,60}$/.test(code)
      ? code
      : null,
    request && /^req_[a-zA-Z0-9_-]{1,80}$/.test(request) ? request : null,
  ]
    .filter(Boolean)
    .join(", ");
  throw new AiProviderError(message + " (" + info + ")", response.status);
}
async function checked(config: ProviderConfig, response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    await failure(config, response, body?.error?.code);
  }
  return response;
}
export async function planModels(config: ProviderConfig) {
  const response = await checked(
    config,
    await config.fetch(resource + "/models", { method: "GET" }),
  );
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.models))
    throw new AiProviderError("ChatGPT model list unavailable.");
  const models: { slug: string; display_name: string }[] = [];
  for (const model of body.models) {
    if (
      model?.visibility === "list" &&
      typeof model.slug === "string" &&
      model.slug.trim()
    )
      models.push({
        slug: model.slug,
        display_name:
          typeof model.display_name === "string"
            ? model.display_name
            : model.slug,
      });
  }
  return models;
}

export const planAdapter: ProviderAdapter = {
  describeModel: async () => ({}),
  listModels: async (config) => (await planModels(config)).map((m) => m.slug),
  async *streamChat(config, request): AsyncGenerator<ChatChunk> {
    try {
      if (!config.pausePlan)
        throw new AiProviderError(
          "Select ChatGPT in the interactive assistant.",
        );
      const tools = request.tools.map((tool) => ({
        ...tool,
        type: "function",
        strict: false,
      }));
      const response = await checked(
        config,
        await config.fetch(resource + "/responses", {
          method: "POST",
          signal: request.signal,
          body: JSON.stringify({
            model: request.model,
            instructions: request.system,
            input: toResponsesInput(request, namespace),
            stream: true,
            store: false,
            ...(tools.length
              ? {
                  tools: [
                    {
                      type: "namespace",
                      name: namespace,
                      description: "Termix assistant tools",
                      tools,
                    },
                  ],
                }
              : {}),
          }),
        }),
      );
      const calls: ToolCall[] = [];
      const reasoning: unknown[] = [];
      for await (const data of readSseLines(response)) {
        request.signal?.throwIfAborted();
        config.planSignal?.throwIfAborted();
        if (data === "[DONE]") break;
        const frame = JSON.parse(data);
        switch (frame?.type) {
          case "response.output_text.delta":
          case "response.refusal.delta":
            if (typeof frame.delta === "string")
              yield { type: "text", text: frame.delta };
            break;
          case "response.output_item.done": {
            const item = frame.item;
            if (item?.type === "reasoning") reasoning.push(item);
            if (item?.type !== "function_call") break;
            const args = JSON.parse(item.arguments);
            if (
              item.namespace !== namespace ||
              !tools.some((t) => t.name === item.name) ||
              !args ||
              typeof args !== "object" ||
              Array.isArray(args) ||
              typeof item.call_id !== "string" ||
              !item.call_id ||
              calls.some((call) => call.id === item.call_id)
            )
              throw new AiProviderError("Invalid ChatGPT tool call.");
            calls.push({ id: item.call_id, name: item.name, arguments: args });
            break;
          }
          case "response.incomplete":
            throw new AiProviderError("ChatGPT response incomplete.");
          case "error":
          case "response.failed":
            await failure(
              config,
              response,
              frame.response?.error?.code ?? frame.error?.code ?? frame.code,
            );
            break;
          case "response.completed": {
            if (
              !frame.response ||
              (frame.response.status && frame.response.status !== "completed")
            )
              throw new AiProviderError("ChatGPT response incomplete.");
            // Never dispatch tools from interrupted or failed streams.
            for (const call of calls) yield { type: "tool_call", call };
            if (reasoning.length)
              yield { type: "reasoning_state", blocks: reasoning };
            const usage = frame.response?.usage;
            if (usage)
              yield {
                type: "usage",
                usage: {
                  promptTokens: Number(usage.input_tokens) || 0,
                  completionTokens: Number(usage.output_tokens) || 0,
                },
              };
            yield {
              type: "done",
              stopReason: calls.length ? "tool_calls" : "stop",
            };
            return;
          }
        }
      }
      throw new AiProviderError(
        "ChatGPT stream interrupted before completion.",
      );
    } catch (error) {
      throw safeError(error);
    }
  },
};
