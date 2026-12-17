// @vitest-environment happy-dom

import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiInlineGhostTextAt, createAiInlineCompletionExtension, setAiInlineGhost } from "@/lib/editor/codemirrorAiInlineCompletion";

const DEBOUNCE_MS = 600;

interface HarnessOptions {
  request?: () => Promise<string | null>;
  isComposing?: (view: EditorView) => boolean;
  isCompletionActive?: (view: EditorView) => boolean;
}

function createHarness(options: HarnessOptions = {}) {
  let enabled = true;
  const request = vi.fn(options.request ?? (async () => "ers"));
  const cancelRequest = vi.fn();
  const isComposing = vi.fn(options.isComposing ?? (() => false));
  const isCompletionActive = vi.fn(options.isCompletionActive ?? (() => false));
  // Lower-precedence bindings stand in for the editor's own Tab/Escape
  // handling: they must see the key exactly when the ghost does not.
  const fallbackTab = vi.fn(() => true);
  const fallbackEscape = vi.fn(() => true);
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: "SELECT * FROM us",
      selection: EditorSelection.cursor("SELECT * FROM us".length),
      extensions: [
        history(),
        createAiInlineCompletionExtension({
          isEnabled: () => enabled,
          isComposing: (currentView) => isComposing(currentView),
          isCompletionActive: (currentView) => isCompletionActive(currentView),
          request,
          cancelRequest,
          debounceMs: DEBOUNCE_MS,
        }),
        keymap.of([
          { key: "Tab", run: fallbackTab },
          { key: "Escape", run: fallbackEscape },
        ]),
      ],
    }),
  });
  view.focus();
  return {
    view,
    parent,
    request,
    cancelRequest,
    isComposing,
    isCompletionActive,
    fallbackTab,
    fallbackEscape,
    setEnabled: (value: boolean) => {
      enabled = value;
    },
  };
}

function typeText(view: EditorView, text: string): void {
  const from = view.state.selection.main.head;
  view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.type" });
}

function setGhost(view: EditorView, text: string, from = view.state.selection.main.head): void {
  view.dispatch({ effects: setAiInlineGhost.of({ from, text }) });
}

function pressKey(view: EditorView, key: string): boolean {
  return runScopeHandlers(view, new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }), "editor");
}

async function advanceDebounce(): Promise<void> {
  await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("createAiInlineCompletionExtension", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the ghost widget at the cursor", () => {
    const harness = createHarness();
    const { view } = harness;
    setGhost(view, "ers");

    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 16, text: "ers" });
    expect(view.dom.querySelector(".cm-ai-inline-ghost")?.textContent).toBe("ers");
    view.destroy();
    harness.parent.remove();
  });

  it("clears the ghost on typing", () => {
    const harness = createHarness();
    const { view } = harness;
    setGhost(view, "ers");
    typeText(view, "e");

    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });

  it("clears the ghost when the cursor moves", () => {
    const harness = createHarness();
    const { view } = harness;
    setGhost(view, "ers");
    view.dispatch({ selection: { anchor: 3 } });

    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });

  it("dismisses the ghost on Escape without touching other Escape handlers", () => {
    const harness = createHarness();
    const { view, fallbackEscape } = harness;
    setGhost(view, "ers");

    expect(pressKey(view, "Escape")).toBe(true);
    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    expect(fallbackEscape).not.toHaveBeenCalled();
    view.destroy();
    harness.parent.remove();
  });

  it("lets Escape fall through when no ghost is active", () => {
    const harness = createHarness();
    const { view, fallbackEscape } = harness;

    expect(pressKey(view, "Escape")).toBe(true);
    expect(fallbackEscape).toHaveBeenCalledOnce();
    view.destroy();
    harness.parent.remove();
  });

  it("accepts the ghost on Tab as a single undoable transaction", () => {
    const harness = createHarness();
    const { view, fallbackTab } = harness;
    setGhost(view, "ers");

    expect(pressKey(view, "Tab")).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT * FROM users");
    expect(view.state.selection.main.head).toBe(19);
    expect(fallbackTab).not.toHaveBeenCalled();
    expect(aiInlineGhostTextAt(view.state)).toBeNull();

    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("SELECT * FROM us");
    view.destroy();
    harness.parent.remove();
  });

  it("lets Tab fall through when no ghost is active", () => {
    const harness = createHarness();
    const { view, fallbackTab } = harness;

    expect(pressKey(view, "Tab")).toBe(true);
    expect(fallbackTab).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("SELECT * FROM us");
    view.destroy();
    harness.parent.remove();
  });

  it("lets Tab fall through during an IME composition even with a ghost", () => {
    const harness = createHarness({ isComposing: () => true });
    const { view, fallbackTab } = harness;
    setGhost(view, "ers");

    expect(pressKey(view, "Tab")).toBe(true);
    expect(fallbackTab).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("SELECT * FROM us");
    view.destroy();
    harness.parent.remove();
  });

  it("requests a suggestion after the typing pause and shows the ghost", async () => {
    const harness = createHarness();
    const { view, request } = harness;
    typeText(view, "e");
    await advanceDebounce();

    expect(request).toHaveBeenCalledOnce();
    const [doc, head] = request.mock.calls[0] as unknown as [unknown, number];
    expect((doc as { toString(): string }).toString()).toContain("SELECT * FROM use");
    expect(head).toBe(17);
    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 17, text: "ers" });
    expect(view.dom.querySelector(".cm-ai-inline-ghost")?.textContent).toBe("ers");
    view.destroy();
    harness.parent.remove();
  });

  it("re-arms the debounce while typing continues", async () => {
    const harness = createHarness();
    const { view, request } = harness;
    typeText(view, "e");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS / 2);
    typeText(view, "r");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS / 2);
    expect(request).not.toHaveBeenCalled();
    await advanceDebounce();

    expect(request).toHaveBeenCalledOnce();
    view.destroy();
    harness.parent.remove();
  });

  it("leaves no ghost when the request resolves without a suggestion", async () => {
    const harness = createHarness({ request: async () => null });
    const { view } = harness;
    typeText(view, "e");
    await advanceDebounce();

    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });

  it("cancels the in-flight request and drops its result when typing resumes", async () => {
    let resolveRequest!: (text: string | null) => void;
    const harness = createHarness({
      request: () =>
        new Promise<string | null>((resolve) => {
          resolveRequest = resolve;
        }),
    });
    const { view, cancelRequest } = harness;
    typeText(view, "e");
    await advanceDebounce();
    expect(harness.request).toHaveBeenCalledOnce();

    typeText(view, "r");
    expect(cancelRequest).toHaveBeenCalledOnce();

    resolveRequest("ers");
    await flush();
    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });

  it("keeps a suggestion that arrives for an unmoved cursor", async () => {
    let resolveRequest!: (text: string | null) => void;
    const harness = createHarness({
      request: () =>
        new Promise<string | null>((resolve) => {
          resolveRequest = resolve;
        }),
    });
    const { view } = harness;
    typeText(view, "e");
    await advanceDebounce();

    resolveRequest("ers");
    await flush();
    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 17, text: "ers" });
    view.destroy();
    harness.parent.remove();
  });

  it("never requests while the feature is disabled", async () => {
    const harness = createHarness();
    harness.setEnabled(false);
    const { view, request } = harness;
    typeText(view, "e");
    await advanceDebounce();

    expect(request).not.toHaveBeenCalled();
    view.destroy();
    harness.parent.remove();
  });

  it("never requests during an IME composition", async () => {
    const harness = createHarness({ isComposing: () => true });
    const { view, request } = harness;
    typeText(view, "e");
    await advanceDebounce();

    expect(request).not.toHaveBeenCalled();
    view.destroy();
    harness.parent.remove();
  });

  it("never requests for a non-empty selection", async () => {
    const harness = createHarness();
    const { view, request } = harness;
    typeText(view, "e");
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS / 2);
    // Blurring first keeps happy-dom from re-reading the DOM selection during
    // the dispatch below, which would dispatch inside CM's own update.
    view.contentDOM.blur();
    await flush();
    view.dispatch({ selection: { anchor: 10, head: 17 } });
    view.focus();
    await advanceDebounce();

    expect(request).not.toHaveBeenCalled();
    view.destroy();
    harness.parent.remove();
  });

  it("keeps the ghost while the completion popup is open", async () => {
    const harness = createHarness();
    const { view } = harness;
    setGhost(view, "ers");
    harness.isCompletionActive.mockReturnValue(true);
    // Any transaction re-runs the plugin update; an empty one is enough here.
    view.dispatch(view.state.update({}));
    await flush();

    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 16, text: "ers" });
    view.destroy();
    harness.parent.remove();
  });

  it("still requests a suggestion while the completion popup is open", async () => {
    const harness = createHarness();
    const { view, request } = harness;
    harness.isCompletionActive.mockReturnValue(true);
    typeText(view, "e");
    await advanceDebounce();

    expect(request).toHaveBeenCalledOnce();
    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 17, text: "ers" });
    view.destroy();
    harness.parent.remove();
  });

  it("lets Tab fall through to the completion popup while it is open", () => {
    const harness = createHarness();
    const { view, fallbackTab } = harness;
    setGhost(view, "ers");
    harness.isCompletionActive.mockReturnValue(true);

    expect(pressKey(view, "Tab")).toBe(true);
    expect(fallbackTab).toHaveBeenCalledOnce();
    expect(view.state.doc.toString()).toBe("SELECT * FROM us");
    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 16, text: "ers" });
    view.destroy();
    harness.parent.remove();
  });

  it("lets Escape fall through to the completion popup while it is open", () => {
    const harness = createHarness();
    const { view, fallbackEscape } = harness;
    setGhost(view, "ers");
    harness.isCompletionActive.mockReturnValue(true);

    expect(pressKey(view, "Escape")).toBe(true);
    expect(fallbackEscape).toHaveBeenCalledOnce();
    expect(aiInlineGhostTextAt(view.state)).toEqual({ from: 16, text: "ers" });

    // Once the popup is gone, Escape belongs to the ghost again.
    harness.isCompletionActive.mockReturnValue(false);
    expect(pressKey(view, "Escape")).toBe(true);
    expect(fallbackEscape).toHaveBeenCalledOnce();
    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });

  it("clears the ghost when the editor loses focus", async () => {
    const harness = createHarness();
    const { view } = harness;
    setGhost(view, "ers");
    view.contentDOM.blur();
    view.dispatch(view.state.update({}));
    await flush();

    expect(aiInlineGhostTextAt(view.state)).toBeNull();
    view.destroy();
    harness.parent.remove();
  });
});
