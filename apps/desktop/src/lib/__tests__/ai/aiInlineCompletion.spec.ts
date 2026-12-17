import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { AI_INLINE_COMPLETION_MAX_TOKENS, AI_INLINE_COMPLETION_MIN_PREFIX_CHARS, buildAiInlineCompletionWindow, createAiInlineCompletionRequestor, extractAiInlineCompletion, formatAiInlineCompletionSchema } from "@/lib/ai/aiInlineCompletion";
import type { AiCompletionRequest, AiStreamChunk } from "@/lib/backend/tauri";
import type { AiContext, AiSchemaTable } from "@/lib/ai/ai";
import type { AiConfig } from "@/types/ai";

function docOf(text: string) {
  return EditorState.create({ doc: text }).doc;
}

const CONFIG = { id: "c1", provider: "openai", endpoint: "https://api.test/v1", apiKey: "sk-test", model: "gpt-test" } as unknown as AiConfig;

type StreamMock = ReturnType<typeof vi.fn<(sessionId: string, request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => Promise<void>>>;

function streamingMock(deltas: (sessionId: string) => string[]): StreamMock {
  return vi.fn(async (sessionId: string, _request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => {
    for (const delta of deltas(sessionId)) onChunk({ session_id: sessionId, delta, done: false });
    onChunk({ session_id: sessionId, delta: "", done: true });
  });
}

function makeRequestor(overrides: { stream?: StreamMock; getConfig?: () => AiConfig | null; loadContext?: () => Promise<AiContext | null> } = {}) {
  const stream = overrides.stream ?? streamingMock(() => ["ers"]);
  const cancelStream = vi.fn(async () => true);
  const loadContext = overrides.loadContext ?? (async () => null);
  const getConfig = overrides.getConfig ?? (() => CONFIG);
  const requestor = createAiInlineCompletionRequestor({
    getConfig,
    loadContext,
    stream: stream as unknown as (sessionId: string, request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => Promise<void>,
    cancelStream,
    databaseType: () => "mysql",
    isZh: () => false,
  });
  return { requestor, stream, cancelStream };
}

describe("buildAiInlineCompletionWindow", () => {
  it("returns the typed prefix and line prefix at the cursor", () => {
    const window = buildAiInlineCompletionWindow(docOf("SELECT * FROM us"), 16);
    expect(window?.before).toBe("SELECT * FROM us");
    expect(window?.after).toBe("");
    expect(window?.linePrefix).toBe("SELECT * FROM us");
  });

  it("returns null while the typed prefix is too short", () => {
    expect(buildAiInlineCompletionWindow(docOf("SELECT "), 7)).toBeNull();
    expect(buildAiInlineCompletionWindow(docOf(""), 0)).toBeNull();
  });

  // CodeMirror normalizes \r\n to \n when building a Text, so the builder's
  // CRLF tolerance is defensive only; documents always present ";\n".
  it("cuts the window at a semicolon statement boundary", () => {
    const doc = docOf("SELECT 1;\nSELECT * FROM us");
    const window = buildAiInlineCompletionWindow(doc, doc.length);
    expect(window?.before).toBe("SELECT * FROM us");
  });

  it("keeps a short look-ahead after the cursor", () => {
    const doc = docOf("SELECT * FROM t WHERE id = 1");
    const window = buildAiInlineCompletionWindow(doc, 14);
    expect(window?.before).toBe("SELECT * FROM ");
    expect(window?.after).toBe("t WHERE id = 1");
    expect(window?.linePrefix).toBe("SELECT * FROM ");
  });

  it("still returns null when the statement after a boundary is short", () => {
    expect(buildAiInlineCompletionWindow(docOf("SELECT 1;\nFROM us"), 16)).toBeNull();
  });
});

describe("formatAiInlineCompletionSchema", () => {
  it("marks primary keys and foreign keys compactly", () => {
    const tables: AiSchemaTable[] = [
      {
        name: "users",
        schema: "public",
        tableType: "TABLE",
        columns: [
          { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: null },
          { name: "name", data_type: "text", is_nullable: true, column_default: null, is_primary_key: false, extra: null },
        ],
        foreignKeys: [{ name: "fk", column: "dept_id", ref_table: "departments", ref_column: "id" }],
      },
    ];
    const text = formatAiInlineCompletionSchema(tables);
    expect(text).toContain("public.users:");
    expect(text).toContain("id (PK), name");
    expect(text).toContain("FK: dept_id -> departments.id");
  });

  it("asks the model not to invent names when no schema is available", () => {
    expect(formatAiInlineCompletionSchema([])).toMatch(/no schema context/i);
  });
});

describe("extractAiInlineCompletion", () => {
  it("passes a plain continuation through", () => {
    expect(extractAiInlineCompletion(" WHERE id = 1", "SELECT * FROM t")).toBe(" WHERE id = 1");
  });

  it("strips fenced model output and keeps the leading separator space", () => {
    expect(extractAiInlineCompletion("```sql\n WHERE id = 1\n```", "SELECT * FROM t")).toBe(" WHERE id = 1");
  });

  it("keeps only the first line of multi-line output", () => {
    expect(extractAiInlineCompletion(" WHERE id = 1\r\nORDER BY id", "SELECT * FROM t")).toBe(" WHERE id = 1");
  });

  it("strips a full-clause echo of the typed statement", () => {
    expect(extractAiInlineCompletion("SELECT * FROM users", "SELECT * FROM ")).toBe("users");
  });

  it("strips an echo of the partial word at the cursor", () => {
    expect(extractAiInlineCompletion("users WHERE id = 1", "SELECT * FROM us")).toBe("ers WHERE id = 1");
  });

  it("keeps a mid-word continuation that does not repeat the typed word", () => {
    expect(extractAiInlineCompletion("ers", "SELECT * FROM us")).toBe("ers");
  });

  it("rejects a keyword glued onto a half-typed word", () => {
    expect(extractAiInlineCompletion("WHERE id = 1", "SELECT * FROM t")).toBeNull();
  });

  it("accepts the same keyword once it carries its leading space", () => {
    expect(extractAiInlineCompletion(" WHERE id = 1", "SELECT * FROM t")).toBe(" WHERE id = 1");
  });

  it("rejects a spaceless keyword behind a word even when long", () => {
    expect(extractAiInlineCompletion("ORDER BY id", "SELECT * FROM t")).toBeNull();
  });

  it("deduplicates whitespace the cursor already sits behind", () => {
    expect(extractAiInlineCompletion("  WHERE id = 1", "SELECT * FROM ")).toBe("WHERE id = 1");
  });

  it("deduplicates the separator exposed by an echoed keyword", () => {
    expect(extractAiInlineCompletion("FROM users", "SELECT * FROM ")).toBe("users");
  });

  it("returns null for empty or whitespace-only output", () => {
    expect(extractAiInlineCompletion("", "SELECT * FROM t")).toBeNull();
    expect(extractAiInlineCompletion("   ", "SELECT * FROM t")).toBeNull();
  });

  it("caps overly long continuations", () => {
    const long = ` ${"x".repeat(200)}`;
    expect(extractAiInlineCompletion(long, "SELECT * FROM t")?.length).toBe(80);
  });

  it("keeps a keyword continuation after a whitespace-separated prefix", () => {
    expect(extractAiInlineCompletion("WHERE id = 1", "SELECT * FROM ")).toBe("WHERE id = 1");
  });
});

describe("createAiInlineCompletionRequestor", () => {
  it("streams the sanitized continuation for the cursor", async () => {
    const stream = streamingMock(() => ["ers"]);
    const { requestor } = makeRequestor({ stream });
    const text = await requestor.request(docOf("SELECT * FROM us"), 16);
    expect(text).toBe("ers");
    const request = stream.mock.calls[0]?.[1] as AiCompletionRequest | undefined;
    expect(request?.maxTokens).toBe(AI_INLINE_COMPLETION_MAX_TOKENS);
    expect(request?.systemPrompt).toContain("mysql");
    expect(request?.messages[0]?.content).toContain("SELECT * FROM us");
    expect(request?.taskContract?.action).toBe("generate");
  });

  it("never streams without an active config", async () => {
    const stream = streamingMock(() => ["ers"]);
    const { requestor } = makeRequestor({ stream, getConfig: () => null });
    const text = await requestor.request(docOf("SELECT * FROM us"), 16);
    expect(text).toBeNull();
    expect(stream.mock.calls).toHaveLength(0);
  });

  it("never streams while the typed prefix is too short", async () => {
    const stream = streamingMock(() => ["ers"]);
    const { requestor } = makeRequestor({ stream });
    const text = await requestor.request(docOf("SELECT "), 7);
    expect(text).toBeNull();
    expect(stream.mock.calls).toHaveLength(0);
    void AI_INLINE_COMPLETION_MIN_PREFIX_CHARS;
  });

  it("cancels the previous stream when a newer request supersedes it", async () => {
    let releaseFirst: (() => void) | null = null;
    const stream = vi.fn(async (sessionId: string, _request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => {
      if (!releaseFirst) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      onChunk({ session_id: sessionId, delta: " FIRST", done: false });
      onChunk({ session_id: sessionId, delta: "", done: true });
    }) as StreamMock;
    const { requestor, cancelStream } = makeRequestor({ stream });
    const first = requestor.request(docOf("SELECT * FROM us"), 16);
    for (let i = 0; i < 10 && !releaseFirst; i++) await Promise.resolve();
    expect(releaseFirst).toBeDefined();
    const second = requestor.request(docOf("SELECT * FROM users"), 18);
    releaseFirst?.();
    expect(await first).toBeNull();
    expect(await second).toBe(" FIRST");
    expect(cancelStream).toHaveBeenCalled();
  });

  it("drops a request cancelled while its context is still loading", async () => {
    let releaseContext: (() => void) | null = null;
    const loadContext = () =>
      new Promise<AiContext | null>((resolve) => {
        releaseContext = () => resolve(null);
      });
    const stream = streamingMock(() => ["ers"]);
    const { requestor } = makeRequestor({ stream, loadContext });
    const pending = requestor.request(docOf("SELECT * FROM us"), 16);
    await Promise.resolve();
    requestor.cancel();
    releaseContext?.();
    expect(await pending).toBeNull();
    expect(stream.mock.calls).toHaveLength(0);
  });

  it("proceeds without schema when the context fails to load", async () => {
    const stream = streamingMock(() => ["ers"]);
    const { requestor } = makeRequestor({ stream, loadContext: async () => null });
    const text = await requestor.request(docOf("SELECT * FROM us"), 16);
    expect(text).toBe("ers");
  });
});
