import { afterEach, beforeEach, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
const available = vi.hoisted(() => ({ plan: true }));
vi.mock("../../src/frontend/app-ref", () => ({
  aiApp: () => ({ fetch: send, hasPermission: async () => false }),
}));
vi.mock("../../src/frontend/ai-api", () => ({
  AI_PROVIDERS_CHANGED_EVENT: "termix-ai:providers-changed",
  getAiStatus: async () => ({ globallyEnabled: true, enabled: true }),
  setAiOptIn: async () => {},
  getAiProviders: async () => [
    {
      id: 7,
      label: "Preview",
      providerType: "chatgpt",
      enabled: available.plan,
    },
    { id: 5, label: "Work", enabled: true },
    { id: 6, label: "Home", enabled: true },
  ],
  getOpsFleets: async () => ({ available: false, fleets: [] }),
  listAssistantConversations: async () => [],
  getAiUsage: async () => null,
}));
import { assistant } from "../../src/frontend/assistant/store";

beforeEach(() => localStorage.clear());
afterEach(() => {
  available.plan = true;
  assistant.reset();
});
it("keeps the picker empty across refreshes when a plan disappears without browser storage", async () => {
  await assistant.ensureReady();
  assistant.setProvider(7);
  localStorage.clear();
  available.plan = false;
  await assistant.loadProviders();
  await assistant.loadProviders();
  expect(assistant.get().providerId).toBeNull();
});

it("starts on the provider the user picked last", async () => {
  await assistant.ensureReady();
  expect(assistant.get().providerId).toBe(5);
  assistant.setProvider(6);

  assistant.reset();
  await assistant.ensureReady();
  expect(assistant.get().providerId).toBe(6);
});
it("opts into the plan per session without falling back to another provider", async () => {
  await assistant.ensureReady();
  expect(assistant.get().providerId).toBe(5);
  assistant.setProvider(7);
  send.mockResolvedValue(new Response('data: {"type":"done"}\n\n'));
  await assistant.send("test", null);
  expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
    providerId: 7,
    useChatGPTPlan: true,
  });
  assistant.reset();
  await assistant.ensureReady();
  expect(assistant.get().providerId).toBeNull();
});
