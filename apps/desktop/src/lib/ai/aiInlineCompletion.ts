import type { Text } from "@codemirror/state";
import type { AiConfig } from "@/stores/settingsStore";
import type { DatabaseType } from "@/types/database";
import type { AiContext, AiSchemaTable } from "@/lib/ai/ai";
import { uuid } from "@/lib/common/utils";
import type { AiCompletionRequest, AiStreamChunk } from "@/lib/backend/tauri";

/** Debounce between the last keystroke and the inline suggestion request. */
export const AI_INLINE_COMPLETION_DEBOUNCE_MS = 600;
/** Hard cap on the continuation length; the prompt also asks for one short line. */
export const AI_INLINE_COMPLETION_MAX_TOKENS = 150;
/** A ghost only fires once the typed prefix has at least this much substance. */
export const AI_INLINE_COMPLETION_MIN_PREFIX_CHARS = 12;
/** Look-back/look-ahead window around the cursor sent to the model. */
export const AI_INLINE_COMPLETION_MAX_BEFORE_CHARS = 1600;
export const AI_INLINE_COMPLETION_MAX_AFTER_CHARS = 240;
/** Longest continuation accepted as a ghost (v1 keeps ghosts a single short line). */
export const AI_INLINE_COMPLETION_MAX_TEXT_CHARS = 80;
/** Cached schema context lifetime; buildAiContext lists real backend metadata. */
export const AI_INLINE_COMPLETION_CONTEXT_TTL_MS = 5 * 60_000;

export interface AiInlineCompletionWindow {
  /** SQL before the cursor, starting at a line/statement boundary. */
  before: string;
  /** A short look-ahead after the cursor so the model can see what follows. */
  after: string;
  /** Text between the line start and the cursor; used to strip echoed output. */
  linePrefix: string;
}

/**
 * Extracts the statement window around the cursor for the continuation prompt.
 * Purely textual: the boundary scan stops at the last `;` at a line end, which
 * covers the common one-statement-per-line layout without a grammar parse.
 * Returns null while the typed prefix is too short to be worth a request.
 */
export function buildAiInlineCompletionWindow(doc: Text, head: number): AiInlineCompletionWindow | null {
  const line = doc.lineAt(head);
  const linePrefix = line.text.slice(0, head - line.from);

  let from = Math.max(0, head - AI_INLINE_COMPLETION_MAX_BEFORE_CHARS);
  if (from > 0) {
    // Never start mid-line: advancing to a line start keeps tokens intact.
    const firstNewline = doc.sliceString(from, head).indexOf("\n");
    if (firstNewline >= 0) from += firstNewline + 1;
    else from = head;
  }
  let before = doc.sliceString(from, head);
  // Common statement separator: a `;` at the end of its own line (CRLF safe).
  const separators = [...before.matchAll(/;[ \t]*\r?\n/g)];
  const lastSeparator = separators[separators.length - 1];
  if (lastSeparator) before = before.slice((lastSeparator.index ?? 0) + lastSeparator[0].length);
  if (before.trim().length < AI_INLINE_COMPLETION_MIN_PREFIX_CHARS) return null;

  const after = doc.sliceString(head, Math.min(doc.length, head + AI_INLINE_COMPLETION_MAX_AFTER_CHARS));
  return { before, after, linePrefix };
}

/** Compact schema block for the ghost prompt: one line per table, columns inlined. */
export function formatAiInlineCompletionSchema(tables: readonly AiSchemaTable[]): string {
  if (!tables.length) return "(No schema context; use only SQL keywords and names already present in the statement.)";
  const lines: string[] = [];
  for (const table of tables) {
    const name = [table.schema, table.name].filter(Boolean).join(".");
    const columns = table.columns.slice(0, 16).map((column) => `${column.name}${column.is_primary_key ? " (PK)" : ""}`);
    const line = [`${name}:`, columns.join(", ")].filter(Boolean).join(" ");
    lines.push(line);
    const fks = (table.foreignKeys ?? []).slice(0, 8);
    if (fks.length) lines.push(`  FK: ${fks.map((fk) => `${fk.column} -> ${fk.ref_table}.${fk.ref_column}`).join("; ")}`);
  }
  return lines.join("\n");
}

function aiInlineCompletionSystemPrompt(databaseType: DatabaseType | undefined, isZh: boolean): string {
  if (isZh) {
    return [
      "你是 DBX SQL 编辑器的内联补全引擎。用户消息给出正在输入的 SQL，光标位置由标记标出。",
      `在光标处续写这条 SQL：只输出紧接光标之后的续写文本。数据库类型：${databaseType ?? "SQL"}。`,
      "要求：不要 Markdown、不要代码块、不要解释；最多一行、不超过 20 个词；绝不重复光标之前的已有内容；只使用 Schema 中真实存在的表名/列名，不要编造。",
    ].join("\n");
  }
  return [
    "You are the inline completion engine of the DBX SQL editor. The user message contains the SQL being typed with the cursor position marked.",
    `Continue the SQL at the cursor. Database type: ${databaseType ?? "SQL"}.`,
    "Rules: no markdown, no code fences, no explanations; at most one line and at most ~20 words; never repeat text that already exists before the cursor; use only table and column names present in the schema, never invent names.",
  ].join("\n");
}

function aiInlineCompletionUserPrompt(window: AiInlineCompletionWindow, schemaText: string): string {
  return [`<sql-before-cursor>`, window.before, `</sql-before-cursor>`, `<sql-after-cursor>`, window.after, `</sql-after-cursor>`, `<schema>`, schemaText, `</schema>`].join("\n");
}

/**
 * Candidates that glue a fresh keyword onto a half-typed word are model
 * mistakes ("FROM t" + "WHERE" would paste as "tWHERE"): the continuation
 * starts exactly at the cursor, so a keyword missing its leading space is
 * rejected. Identifier-like continuations ("us" + "ers") are kept.
 */
const AI_INLINE_COMPLETION_KEYWORD_GLUE_RE = /^(?:where|select|from|order|group|join|on|and|or|limit|having|by|as|left|right|inner|outer|full|cross|union|insert|update|delete|values|set|into|distinct|case|when|then|else|end|with|not|null|is|in|like|between|asc|desc)\b/i;

/**
 * Mirrors `extractSql`'s fence handling, but keeps leading whitespace: the
 * space that opens a continuation ("+ WHERE …") is meaningful and must reach
 * the glue checks below, not be trimmed away first. The fence opener consumes
 * only horizontal whitespace plus its own newline, so a space at the start of
 * the fenced body survives.
 */
function stripAiInlineCompletionFences(text: string): string {
  const fenced = text.match(/```(?:sql|mysql|postgresql|sqlite|tsql|clickhouse)?[^\S\r\n]*\r?\n([\s\S]*?)```/i);
  return fenced?.[1] ?? text;
}

/**
 * Normalizes model output into the single-line ghost shown at the cursor.
 * Returns null when nothing trustworthy remains: empty output, or a shape
 * that would corrupt the text it is glued onto.
 */
export function extractAiInlineCompletion(raw: string, linePrefix: string): string | null {
  const firstLine = stripAiInlineCompletionFences(raw).split(/\r?\n/)[0] ?? "";
  let candidate = firstLine.replace(/\s+$/, "");
  if (!candidate.trim()) return null;

  const trimmedPrefix = linePrefix.trimEnd();
  // A tail echo of already-typed text (≥3 chars ending at a word boundary):
  // the model restated the statement instead of continuing it. The whitespace
  // that follows the echo is a meaningful separator and is kept.
  for (let length = Math.min(trimmedPrefix.length, candidate.length); length >= 3; length--) {
    if (trimmedPrefix.slice(-length) === candidate.slice(0, length) && (candidate.length === length || /\s/.test(candidate[length]))) {
      candidate = candidate.slice(length);
      break;
    }
  }
  if (!candidate.trim()) return null;

  // Avoid doubling whitespace the cursor already sits behind.
  if (/\s$/.test(linePrefix)) candidate = candidate.replace(/^\s+/, "");
  if (!candidate.trim()) return null;

  // The candidate starts exactly at the cursor, so it may never repeat the
  // word the cursor sits behind ("us" + "users" pastes as "ususers"). An echo
  // of the partial word is stripped; what remains continues it ("ers").
  const lastWord = /[\p{L}\p{N}_$#]+$/u.exec(trimmedPrefix)?.[0];
  if (lastWord && candidate.toLowerCase().startsWith(lastWord.toLowerCase())) {
    candidate = candidate.slice(lastWord.length);
    // Stripping the echo may expose a separator the cursor already sits
    // behind ("FROM " + "FROM users" -> " users" -> "users").
    if (/\s$/.test(linePrefix)) candidate = candidate.replace(/^\s+/, "");
  }
  if (!candidate.trim()) return null;

  // Keyword-shaped glue only corrupts when the cursor sits directly behind a
  // word character; behind whitespace the join is textually safe.
  if (lastWord && !/\s$/.test(linePrefix) && /^[\p{L}\p{N}_]/u.test(candidate) && AI_INLINE_COMPLETION_KEYWORD_GLUE_RE.test(candidate)) return null;
  if (candidate.length > AI_INLINE_COMPLETION_MAX_TEXT_CHARS) candidate = candidate.slice(0, AI_INLINE_COMPLETION_MAX_TEXT_CHARS);
  return candidate || null;
}

export interface AiInlineCompletionDeps {
  /** Resolved active AI config; null disables every request. */
  getConfig: () => AiConfig | null;
  /** Schema context for the active connection/tab (cached by the caller). */
  loadContext: () => Promise<AiContext | null>;
  stream: (sessionId: string, request: AiCompletionRequest, onChunk: (chunk: AiStreamChunk) => void) => Promise<void>;
  cancelStream: (sessionId: string) => Promise<boolean>;
  databaseType: () => DatabaseType | undefined;
  isZh: () => boolean;
  maxTokens?: number;
}

export interface AiInlineCompletionRequestor {
  /** Streams one continuation for the cursor position; superseding cancels any prior stream. */
  request: (doc: Text, head: number) => Promise<string | null>;
  /** Cancels the in-flight stream (keystroke after a pause, feature disabled, unmount). */
  cancel: () => void;
}

export function createAiInlineCompletionRequestor(deps: AiInlineCompletionDeps): AiInlineCompletionRequestor {
  let generation = 0;
  let activeSessionId: string | null = null;

  function cancel(): void {
    generation += 1;
    const sid = activeSessionId;
    activeSessionId = null;
    if (sid) deps.cancelStream(sid).catch(() => undefined);
  }

  return {
    cancel,
    async request(doc, head): Promise<string | null> {
      const window = buildAiInlineCompletionWindow(doc, head);
      if (!window) return null;
      const config = deps.getConfig();
      if (!config) return null;

      cancel();
      const requestGeneration = generation;

      const context = await deps.loadContext().catch(() => null);
      // The context load can hit the backend; a newer request (or cancel) may
      // already own this generation — do not pay for the stream too.
      if (requestGeneration !== generation) return null;

      const sessionId = uuid();
      activeSessionId = sessionId;
      let accumulated = "";
      try {
        await deps.stream(
          sessionId,
          {
            config,
            systemPrompt: aiInlineCompletionSystemPrompt(deps.databaseType(), deps.isZh()),
            messages: [{ role: "user", content: aiInlineCompletionUserPrompt(window, formatAiInlineCompletionSchema(context?.tables ?? [])) }],
            taskContract: { action: "generate", mode: "ask", userRequest: "Continue the SQL at the cursor" },
            maxTokens: deps.maxTokens ?? AI_INLINE_COMPLETION_MAX_TOKENS,
          },
          (chunk) => {
            if (!chunk.done && chunk.delta) accumulated += chunk.delta;
          },
        );
      } catch {
        return null;
      } finally {
        if (activeSessionId === sessionId) activeSessionId = null;
      }
      if (requestGeneration !== generation) return null;
      return extractAiInlineCompletion(accumulated, window.linePrefix);
    },
  };
}
