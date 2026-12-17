// @vitest-environment happy-dom

import { reactive, createApp, defineComponent, nextTick, ref } from "vue";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import { useAiInlineCompletion } from "@/components/editor/useAiInlineCompletion";
import { setAiInlineGhost } from "@/lib/editor/codemirrorAiInlineCompletion";
import type { ConnectionConfig } from "@/types/database";
import type { useSettingsStore } from "@/stores/settingsStore";

const apiMock = vi.hoisted(() => ({
  aiStream: vi.fn(),
  aiCancelStream: vi.fn(async () => true),
  listTables: vi.fn(async () => [{ name: "users", table_type: "TABLE", comment: "" }]),
  getColumns: vi.fn(async () => [{ name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null }]),
  listIndexes: vi.fn(async () => []),
  listForeignKeys: vi.fn(async () => []),
  listSchemas: vi.fn(async () => []),
  loadDocsAnnotations: vi.fn(async () => ({})),
  vectorListCollections: vi.fn(async () => []),
}));

vi.mock("@/lib/backend/api", () => apiMock);

function fakeSettingsStore(overrides: Record<string, unknown> = {}) {
  return {
    activeModel: { configId: "c1", modelId: "gpt-test" },
    activeEffort: null,
    aiConfigs: [
      {
        id: "c1",
        name: "OpenAI",
        provider: "openai",
        endpoint: "https://api.test/v1",
        apiKey: "sk-test",
        model: "stale-model",
      },
    ],
    editorSettings: reactive({
      aiInlineCompletionEnabled: true,
      vimModeEnabled: false,
    }),
    ...overrides,
  } as unknown as ReturnType<typeof useSettingsStore>;
}

function fakeProps(overrides: Record<string, unknown> = {}) {
  return reactive({
    modelValue: "",
    connectionId: "conn-1",
    database: "db",
    schema: undefined,
    databaseType: "mysql",
    readOnly: false,
    ...overrides,
  }) as never;
}

const CONNECTION: ConnectionConfig = {
  id: "conn-1",
  name: "Test",
  db_type: "mysql",
  host: "localhost",
  port: 3306,
  username: "u",
  password: "",
  database: "db",
} as unknown as ConnectionConfig;

function docOf(text: string) {
  return EditorState.create({ doc: text }).doc;
}

interface MountOptions {
  settingsOverrides?: Record<string, unknown>;
  propsOverrides?: Record<string, unknown>;
}

function mountComposable(options: MountOptions = {}) {
  const dispatch = vi.fn();
  const view = { value: { dispatch } as unknown as EditorView };
  const settingsStore = fakeSettingsStore(options.settingsOverrides);
  const props = fakeProps(options.propsOverrides);
  const getConnection = vi.fn(() => CONNECTION);
  const result = ref<ReturnType<typeof useAiInlineCompletion> | null>(null);
  const app = createApp(
    defineComponent({
      setup() {
        result.value = useAiInlineCompletion({ props, view: view as never, settingsStore, getConnection });
        return () => null;
      },
    }),
  );
  app.mount(document.createElement("div"));
  return { instance: result.value!, app, props, settingsStore, dispatch, getConnection, view };
}

function streamOnce(delta: string) {
  apiMock.aiStream.mockImplementation(async (sessionId: string, _request: unknown, onChunk: (chunk: { session_id: string; delta: string; done: boolean }) => void) => {
    onChunk({ session_id: sessionId, delta, done: false });
    onChunk({ session_id: sessionId, delta: "", done: true });
  });
}

describe("useAiInlineCompletion", () => {
  it("gates the feature on the setting, language, read-only state and vim mode", () => {
    const base = mountComposable();
    expect(base.instance.isEnabled()).toBe(true);
    base.app.unmount();

    const disabled = mountComposable({ settingsOverrides: { editorSettings: reactive({ aiInlineCompletionEnabled: false, vimModeEnabled: false }) } });
    expect(disabled.instance.isEnabled()).toBe(false);
    disabled.app.unmount();

    const vector = mountComposable({ propsOverrides: { databaseType: "qdrant" } });
    expect(vector.instance.isEnabled()).toBe(false);
    vector.app.unmount();

    const vim = mountComposable({ settingsOverrides: { editorSettings: reactive({ aiInlineCompletionEnabled: true, vimModeEnabled: true }) } });
    expect(vim.instance.isEnabled()).toBe(false);
    vim.app.unmount();

    const readOnly = mountComposable({ propsOverrides: { readOnly: true } });
    expect(readOnly.instance.isEnabled()).toBe(false);
    readOnly.app.unmount();
  });

  it("streams through the active model and returns the sanitized continuation", async () => {
    apiMock.aiStream.mockClear();
    streamOnce("ers");
    const harness = mountComposable();
    const text = await harness.instance.request(docOf("SELECT * FROM us"), 16);

    expect(text).toBe("ers");
    expect(apiMock.aiStream).toHaveBeenCalledOnce();
    const request = apiMock.aiStream.mock.calls[0]?.[1] as { config: { model: string }; maxTokens?: number };
    expect(request.config.model).toBe("gpt-test");
    expect(request.maxTokens).toBeLessThanOrEqual(300);
    harness.app.unmount();
  });

  it("never streams when no model is active", async () => {
    apiMock.aiStream.mockClear();
    streamOnce("ers");
    const harness = mountComposable({ settingsOverrides: { activeModel: null } });
    const text = await harness.instance.request(docOf("SELECT * FROM us"), 16);

    expect(text).toBeNull();
    expect(apiMock.aiStream).not.toHaveBeenCalled();
    harness.app.unmount();
  });

  it("never streams for a CLI provider configuration", async () => {
    apiMock.aiStream.mockClear();
    streamOnce("ers");
    const harness = mountComposable({
      settingsOverrides: {
        activeModel: { configId: "c2", modelId: "cli" },
        aiConfigs: [{ id: "c2", name: "Codex", provider: "codex-cli", endpoint: "", apiKey: "", model: "cli" }],
      },
    });
    const text = await harness.instance.request(docOf("SELECT * FROM us"), 16);

    expect(text).toBeNull();
    expect(apiMock.aiStream).not.toHaveBeenCalled();
    harness.app.unmount();
  });

  it("builds the schema context once per connection and reuses it", async () => {
    apiMock.aiStream.mockClear();
    apiMock.listTables.mockClear();
    streamOnce("ers");
    const harness = mountComposable();

    await harness.instance.request(docOf("SELECT * FROM us"), 16);
    await harness.instance.request(docOf("SELECT * FROM users"), 18);

    expect(apiMock.listTables).toHaveBeenCalledTimes(1);
    harness.app.unmount();
  });

  it("requests without schema context when the tab has no connection", async () => {
    apiMock.aiStream.mockClear();
    apiMock.listTables.mockClear();
    streamOnce("ers");
    const harness = mountComposable({ propsOverrides: { connectionId: undefined } });
    const text = await harness.instance.request(docOf("SELECT * FROM us"), 16);

    expect(text).toBe("ers");
    expect(apiMock.listTables).not.toHaveBeenCalled();
    const request = apiMock.aiStream.mock.calls[0]?.[1] as { messages: { content: string }[] };
    expect(request.messages[0]?.content).toContain("No schema context");
    harness.app.unmount();
  });

  it("cancels the in-flight stream and clears the ghost when the setting turns off", async () => {
    apiMock.aiStream.mockClear();
    apiMock.aiCancelStream.mockClear();
    let releaseStream!: () => void;
    apiMock.aiStream.mockImplementation(
      (_sessionId: string, _request: unknown, _onChunk: unknown) =>
        new Promise<void>((resolve) => {
          releaseStream = resolve;
        }),
    );
    const harness = mountComposable();
    const pending = harness.instance.request(docOf("SELECT * FROM us"), 16);
    for (let i = 0; i < 50 && !releaseStream; i++) await Promise.resolve();
    expect(releaseStream).toBeDefined();

    harness.settingsStore.editorSettings.aiInlineCompletionEnabled = false;
    await nextTick();
    releaseStream();
    expect(await pending).toBeNull();
    expect(apiMock.aiCancelStream).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledOnce();
    const dispatched = (harness.dispatch.mock.calls[0]?.[0] as { effects: { is: (type: unknown) => boolean; value: unknown }[] | { is: (type: unknown) => boolean; value: unknown } }).effects;
    const effect = Array.isArray(dispatched) ? dispatched[0] : dispatched;
    expect(effect.is(setAiInlineGhost)).toBe(true);
    expect(effect.value).toBeNull();
    harness.app.unmount();
  });

  it("clears the ghost through the shared effect on demand", () => {
    const harness = mountComposable();
    harness.instance.clearGhost();

    expect(harness.dispatch).toHaveBeenCalledOnce();
    const dispatched = (harness.dispatch.mock.calls[0]?.[0] as { effects: { is: (type: unknown) => boolean; value: unknown }[] | { is: (type: unknown) => boolean; value: unknown } }).effects;
    const effect = Array.isArray(dispatched) ? dispatched[0] : dispatched;
    expect(effect.is(setAiInlineGhost)).toBe(true);
    expect(effect.value).toBeNull();
    harness.app.unmount();
  });

  it("cancels the in-flight stream when the tab switches connection", async () => {
    apiMock.aiStream.mockClear();
    apiMock.aiCancelStream.mockClear();
    let releaseStream!: () => void;
    apiMock.aiStream.mockImplementation(
      (_sessionId: string, _request: unknown, _onChunk: unknown) =>
        new Promise<void>((resolve) => {
          releaseStream = resolve;
        }),
    );
    const harness = mountComposable();
    const pending = harness.instance.request(docOf("SELECT * FROM us"), 16);
    for (let i = 0; i < 50 && !releaseStream; i++) await Promise.resolve();
    expect(releaseStream).toBeDefined();

    harness.props.connectionId = "conn-2";
    await nextTick();
    releaseStream();
    expect(await pending).toBeNull();
    expect(apiMock.aiCancelStream).toHaveBeenCalledOnce();
    harness.app.unmount();
  });
});
