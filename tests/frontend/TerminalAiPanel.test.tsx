import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  providers: vi.fn(),
  userId: "first",
}));
vi.mock("@termix-ssh/plugin-sdk/frontend", async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
  useCurrentUser: () => ({ userId: mocks.userId }),
}));
vi.mock("../../src/frontend/ai-api", () => ({
  AI_PROVIDERS_CHANGED_EVENT: "termix-ai:providers-changed",
  getAiProviders: mocks.providers,
}));
vi.mock("../../src/frontend/use-ai-stream", () => ({
  useAiStream: () => ({
    state: { streaming: false, tools: [], proposals: [], assistantText: "" },
    send: mocks.send,
    stop: vi.fn(),
  }),
}));
import { TerminalAiPanel } from "../../src/frontend/terminal/TerminalAiPanel";

const first = { id: 1, label: "First", enabled: true };
const second = { id: 2, label: "Second", enabled: true };

beforeEach(() => {
  mocks.userId = "first";
  mocks.providers.mockResolvedValue([first, second]);
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function panel() {
  render(
    <TerminalAiPanel
      embedded
      hostId={1}
      hostLabel="test"
      onClose={vi.fn()}
      onRunInTerminal={vi.fn()}
    />,
  );
  return screen.findByRole("combobox", { name: "ai.selectProvider" });
}

async function pickSecond() {
  const picker = await panel();
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Second" }));
  await waitFor(() => expect(picker.textContent).toContain("Second"));
}

it("sends with the chosen provider and remembers it only for this account", async () => {
  await pickSecond();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello" } });
  fireEvent.click(screen.getByText("ai.send"));
  expect(mocks.send).toHaveBeenCalledWith(
    expect.objectContaining({ providerId: 2, message: "hello" }),
  );
  cleanup();
  expect((await panel()).textContent).toContain("Second");
  cleanup();
  mocks.userId = "other";
  expect((await panel()).textContent).toContain("First");
});

it("falls back when the provider is disabled and prevents sending with an empty list", async () => {
  await pickSecond();
  mocks.providers.mockResolvedValue([first, { ...second, enabled: false }]);
  window.dispatchEvent(new Event("termix-ai:providers-changed"));
  await waitFor(() =>
    expect(screen.getByRole("combobox").textContent).toContain("First"),
  );
  mocks.providers.mockResolvedValue([]);
  window.dispatchEvent(new Event("termix-ai:providers-changed"));
  await screen.findByText("ai.noProvidersConfigured");
  expect(screen.queryByRole("combobox")).toBeNull();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).disabled).toBe(
    true,
  );
});

it("allows switching without browser storage", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage disabled");
  });
  await pickSecond();
});
