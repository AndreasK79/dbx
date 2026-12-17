import { Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { AI_INLINE_COMPLETION_DEBOUNCE_MS } from "@/lib/ai/aiInlineCompletion";

export interface AiInlineGhost {
  from: number;
  text: string;
}

export const setAiInlineGhost = StateEffect.define<AiInlineGhost | null>();

/**
 * Single source of truth for the ghost. Any document or selection change clears
 * it — typing, arrow keys, clicks and the accept transaction all land here, so
 * a stale ghost can never survive a cursor move. Effect-only transactions (the
 * set/dismiss dispatches) do not touch the doc or selection and apply normally.
 */
export const aiInlineGhostField = StateField.define<AiInlineGhost | null>({
  create: () => null,
  update: (ghost, transaction) => {
    let next = ghost;
    for (const effect of transaction.effects) {
      if (effect.is(setAiInlineGhost)) next = effect.value;
    }
    // `Transaction.selection` is undefined unless the transaction explicitly
    // sets one (ViewUpdate.selectionSet does not exist on Transaction).
    if (next && (transaction.docChanged || transaction.selection !== undefined)) return null;
    return next;
  },
});

class AiInlineGhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  eq(other: AiInlineGhostWidget) {
    return other.text === this.text;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-ai-inline-ghost";
    span.textContent = this.text;
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

const aiInlineGhostTheme = EditorView.baseTheme({
  ".cm-ai-inline-ghost": {
    color: "var(--cm-ai-inline-ghost-color, rgba(128, 128, 128, 0.85))",
    pointerEvents: "none",
    userSelect: "none",
    whiteSpace: "pre",
  },
  "&dark .cm-ai-inline-ghost": {
    color: "var(--cm-ai-inline-ghost-color, rgba(190, 190, 190, 0.8))",
  },
});

export function aiInlineGhostTextAt(state: EditorState): AiInlineGhost | null {
  return state.field(aiInlineGhostField, false) ?? null;
}

export interface AiInlineCompletionExtensionOptions {
  /** Feature gate: setting on, SQL language, not read-only, not vim, provider configured. */
  isEnabled: () => boolean;
  /** True while an IME composition is active in the editor. */
  isComposing: (view: EditorView) => boolean;
  /** True while the metadata completion popup is open. While it is, Tab/Escape belong to it. */
  isCompletionActive: (view: EditorView) => boolean;
  /** Streams one continuation for the cursor position. */
  request: (doc: Text, head: number) => Promise<string | null>;
  /** Cancels the in-flight backend stream when the document moves under it. */
  cancelRequest: () => void;
  debounceMs?: number;
}

/**
 * Inline AI ghost text for the query editor: a greyed-out continuation widget
 * at the main cursor, Tab to accept (one undoable transaction), Escape to
 * dismiss. Owns its high-precedence keymap; every binding returns false when
 * it has nothing to do, so the editor's existing Tab/Escape handling is
 * untouched. The ghost coexists with the metadata completion popup — with
 * activateOnTyping the popup is open nearly the whole time the user types, so
 * a "popup or ghost, never both" policy would keep the ghost from ever
 * appearing. Instead the popup outranks the ghost for the keys while it is
 * open: Tab accepts the popup's selection and Escape closes the popup; once
 * it is closed, Tab accepts the ghost and Escape dismisses it.
 */
export function createAiInlineCompletionExtension(options: AiInlineCompletionExtensionOptions): Extension {
  const debounceMs = options.debounceMs ?? AI_INLINE_COMPLETION_DEBOUNCE_MS;

  function shouldSuggest(view: EditorView): boolean {
    if (!options.isEnabled() || view.state.readOnly) return false;
    if (!view.hasFocus) return false;
    const selection = view.state.selection;
    if (selection.ranges.length !== 1 || !selection.main.empty) return false;
    if (options.isComposing(view)) return false;
    return true;
  }

  function acceptGhost(view: EditorView): boolean {
    const ghost = view.state.field(aiInlineGhostField, false);
    if (!ghost || view.state.readOnly || options.isComposing(view)) return false;
    // The metadata popup owns Tab while it is open — the user is navigating
    // its list, so Tab must keep accepting its selection, not the ghost.
    if (options.isCompletionActive(view)) return false;
    view.dispatch({
      changes: { from: ghost.from, insert: ghost.text },
      selection: { anchor: ghost.from + ghost.text.length },
      scrollIntoView: true,
      userEvent: "input.complete",
    });
    return true;
  }

  function dismissGhost(view: EditorView): boolean {
    if (!view.state.field(aiInlineGhostField, false)) return false;
    // Escape closes the completion popup first; a second Escape dismisses
    // the ghost once no popup is left to consume the key.
    if (options.isCompletionActive(view)) return false;
    view.dispatch({ effects: setAiInlineGhost.of(null) });
    return true;
  }

  function decorationsFor(view: EditorView): DecorationSet {
    const ghost = view.state.field(aiInlineGhostField, false);
    if (!ghost) return Decoration.none;
    return Decoration.set([Decoration.widget({ widget: new AiInlineGhostWidget(ghost.text), side: 1 }).range(ghost.from)]);
  }

  /**
   * Clears the ghost for non-transaction invalidations (focus lost, completion
   * popup opened). CodeMirror forbids dispatching inside update(), so the
   * clear is queued to just after the cycle and re-checked there.
   */
  function clearGhostAsync(view: EditorView): void {
    queueMicrotask(() => {
      if (!view.state.field(aiInlineGhostField, false)) return;
      if (shouldSuggest(view)) return;
      view.dispatch({ effects: setAiInlineGhost.of(null) });
    });
  }

  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private timer: ReturnType<typeof setTimeout> | null = null;
      private inFlight = false;

      constructor(view: EditorView) {
        this.decorations = decorationsFor(view);
      }

      update(update: ViewUpdate) {
        const view = update.view;
        if (update.docChanged) {
          // Typing while a request is in flight leaves its result stale — the
          // fire-time doc check would drop it anyway, so stop paying for it.
          if (this.inFlight) options.cancelRequest();
          this.clearTimer();
          if (shouldSuggest(view)) this.schedule(view);
        } else if (!shouldSuggest(view)) {
          // Focus leaving the editor, a selection made mid-pause, or a
          // started IME composition invalidate the pending trigger and the
          // visible ghost.
          this.clearTimer();
          clearGhostAsync(view);
        }
        this.decorations = decorationsFor(view);
      }

      destroy() {
        this.clearTimer();
      }

      private schedule(view: EditorView) {
        this.clearTimer();
        this.timer = setTimeout(() => {
          this.timer = null;
          if (!shouldSuggest(view)) return;
          const doc = view.state.doc;
          const head = view.state.selection.main.head;
          this.inFlight = true;
          options
            .request(doc, head)
            .then((text) => {
              this.inFlight = false;
              if (!text) return;
              // The doc and cursor must be exactly where they were; anything
              // typed or clicked meanwhile invalidates the suggestion.
              if (view.state.doc !== doc || view.state.selection.main.head !== head) return;
              if (!shouldSuggest(view)) return;
              view.dispatch({ effects: setAiInlineGhost.of({ from: head, text }) });
            })
            .catch(() => {
              this.inFlight = false;
            });
        }, debounceMs);
      }

      private clearTimer() {
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
      }
    },
    { decorations: (value) => value.decorations },
  );

  // Blur carries no transaction of its own, so the ghost needs an explicit
  // handler; clicking a completion row or another panel moves focus out of the
  // content DOM and both suggestion UIs must follow.
  const blurClear = EditorView.domEventHandlers({
    blur(_event, currentView) {
      clearGhostAsync(currentView);
    },
  });

  // Registered before the editor's own Prec.highest Tab/Escape keymap (the
  // extension is added earlier in the mount array), so an active ghost wins
  // the key and falls through untouched when there is none.
  const ghostKeymap = Prec.highest(
    keymap.of([
      { key: "Tab", run: acceptGhost },
      { key: "Escape", run: dismissGhost },
    ]),
  );

  return [aiInlineGhostTheme, aiInlineGhostField, plugin, blurClear, ghostKeymap];
}
