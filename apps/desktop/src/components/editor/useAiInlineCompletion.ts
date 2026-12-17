import { computed, onUnmounted, watch, type ShallowRef } from "vue";
import type { EditorView as EditorViewType } from "@codemirror/view";
import type { ConnectionConfig } from "@/types/database";
import type { AiConfig } from "@/stores/settingsStore";
import { getAiProviderPreset, normalizeAiConfig, type useSettingsStore } from "@/stores/settingsStore";
import { isAiConfigModelCandidate, isCliProvider } from "@/lib/ai/aiConfigCandidates";
import { runtimeEffortFromPreference } from "@/lib/ai/aiEffortPreference";
import { buildAiContext, type AiContext } from "@/lib/ai/ai";
import { AI_INLINE_COMPLETION_CONTEXT_TTL_MS, createAiInlineCompletionRequestor, type AiInlineCompletionRequestor } from "@/lib/ai/aiInlineCompletion";
import { supportsQueryEditorSqlLanguage } from "@/lib/editor/codemirrorSqlDialect";
import { setAiInlineGhost } from "@/lib/editor/codemirrorAiInlineCompletion";
import { currentLocale } from "@/i18n";
import * as api from "@/lib/backend/api";
import type { QueryEditorProps } from "./queryEditorTypes";

interface AiInlineCompletionOptions {
  props: Readonly<QueryEditorProps>;
  view: ShallowRef<EditorViewType | null>;
  settingsStore: ReturnType<typeof useSettingsStore>;
  /** Active connection config; undefined on tabs without a connection. */
  getConnection: () => ConnectionConfig | undefined;
}

interface CachedContext {
  key: string;
  at: number;
  lastUsed: number;
  promise: Promise<AiContext | null>;
}

/**
 * Inline AI ghost suggestions for the query editor (#17217): wires the active
 * AI model and the connection's schema into the CodeMirror ghost-text
 * extension. All CodeMirror behavior lives in the extension; this composable
 * owns the request policy — which model answers, which schema it sees, and
 * when an answer is already stale.
 */
export function useAiInlineCompletion(options: AiInlineCompletionOptions) {
  const { props, view, settingsStore, getConnection } = options;

  // Mirrors the assistant's `activeFullConfig`: the ghost must consult the
  // exact model the AI panel would use, or its suggestions drift from the
  // answers the user sees in conversations. CLI providers stream through a
  // different pipeline and never answer ghosts (v1).
  const activeConfig = computed<AiConfig | null>(() => {
    const activeModel = settingsStore.activeModel;
    if (!activeModel) return null;
    const item = settingsStore.aiConfigs.find((config) => config.id === activeModel.configId);
    if (!item || isCliProvider(item.provider)) return null;
    if (!isAiConfigModelCandidate(item, getAiProviderPreset(item.provider, item.endpoint).requiresApiKey)) return null;
    return normalizeAiConfig({ ...item, model: activeModel.modelId, runtimeEffort: runtimeEffortFromPreference(settingsStore.activeEffort) });
  });

  // buildAiContext lists real backend metadata (tables, columns, foreign
  // keys), so its result is cached per connection+namespace with a TTL. A
  // single-entry cache would thrash on alternating tab switches.
  const contextCache: CachedContext[] = [];

  function loadContext(): Promise<AiContext | null> {
    const key = `${props.connectionId ?? ""}|${props.database ?? ""}|${props.schema ?? ""}|${props.catalog ?? ""}`;
    const now = Date.now();
    const cached = contextCache.find((entry) => entry.key === key);
    if (cached && now - cached.at < AI_INLINE_COMPLETION_CONTEXT_TTL_MS) {
      cached.lastUsed = now;
      return cached.promise;
    }
    const promise = buildGhostContext();
    const existing = contextCache.findIndex((entry) => entry.key === key);
    if (existing >= 0) contextCache.splice(existing, 1);
    contextCache.push({ key, at: now, lastUsed: now, promise });
    while (contextCache.length > 3) {
      let oldestIndex = 0;
      for (let index = 1; index < contextCache.length; index++) {
        if (contextCache[index].lastUsed < contextCache[oldestIndex].lastUsed) oldestIndex = index;
      }
      contextCache.splice(oldestIndex, 1);
    }
    return promise;
  }

  async function buildGhostContext(): Promise<AiContext | null> {
    const connection = getConnection();
    if (!connection || !props.connectionId) return null;
    return buildAiContext(
      { connectionId: props.connectionId, database: props.database, schema: props.schema },
      connection,
      // Ghost requests fire on every typing pause: the schema block stays
      // compact and skips indexes, which continuations rarely need. Foreign
      // keys stay — JOIN continuations are the most valuable suggestions.
      { maxTables: 20, maxColumnsPerTable: 16, maxIndexesPerTable: 0, maxFksPerTable: 8 },
    );
  }

  const requestor: AiInlineCompletionRequestor = createAiInlineCompletionRequestor({
    getConfig: () => activeConfig.value,
    loadContext,
    stream: (sessionId, request, onChunk) => api.aiStream(sessionId, request, onChunk),
    cancelStream: (sessionId) => api.aiCancelStream(sessionId),
    databaseType: () => props.databaseType,
    isZh: () => {
      const locale = currentLocale();
      return locale === "zh-CN" || locale === "zh-TW";
    },
  });

  // Same gate the metadata completion uses: REST-console databases (redis,
  // solr, …) and vector stores have no SQL grammar to continue.
  function isEnabled(): boolean {
    return settingsStore.editorSettings.aiInlineCompletionEnabled === true && supportsQueryEditorSqlLanguage(props.databaseType) && !props.readOnly && !settingsStore.editorSettings.vimModeEnabled;
  }

  function clearGhost(): void {
    view.value?.dispatch({ effects: setAiInlineGhost.of(null) });
  }

  // Disabling mid-flight must stop the backend stream and drop the visible
  // ghost immediately; the setting otherwise takes effect only on the next
  // keystroke, when the extension re-reads isEnabled.
  watch(
    () => settingsStore.editorSettings.aiInlineCompletionEnabled,
    (enabled) => {
      if (enabled === false) {
        requestor.cancel();
        clearGhost();
      }
    },
  );

  // A connection or namespace change invalidates the in-flight answer: what
  // the abandoned connection was streaming no longer matches the editor.
  watch(
    () => [props.connectionId, props.database, props.schema, props.catalog] as const,
    () => {
      requestor.cancel();
      clearGhost();
    },
  );

  onUnmounted(() => {
    requestor.cancel();
    contextCache.length = 0;
  });

  return {
    isEnabled,
    request: requestor.request,
    cancel: requestor.cancel,
    /** Exposed for tests; production code drives the ghost through the extension. */
    clearGhost,
  };
}
