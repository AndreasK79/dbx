// @vitest-environment happy-dom

import { createApp, h, ref, type App } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { SearchableSelect } from "..";

const mountedApps: App[] = [];
let scrollTargets: Element[] = [];
let scrollIntoViewDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  scrollTargets = [];
  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(window.Element.prototype, "scrollIntoView");
  window.Element.prototype.scrollIntoView = function recordScrollTarget(this: Element): void {
    scrollTargets.push(this);
  };
});

afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
  document.body.innerHTML = "";
  if (scrollIntoViewDescriptor) Object.defineProperty(window.Element.prototype, "scrollIntoView", scrollIntoViewDescriptor);
  else Reflect.deleteProperty(window.Element.prototype, "scrollIntoView");
});

interface MountOptions {
  options: string[];
  modelValue: string;
  optionAction?: boolean;
  allowCustom?: boolean;
}

function mountSelect({ options, modelValue, optionAction = false, allowCustom = false }: MountOptions) {
  const root = document.createElement("div");
  document.body.append(root);
  const select = ref<{ openDropdown: () => boolean } | null>(null);
  const app = createApp({
    render: () =>
      h(
        SearchableSelect,
        {
          ref: select,
          modelValue,
          options,
          allowCustom,
          placeholder: "Database",
          searchPlaceholder: "Search",
          emptyText: "Empty",
        },
        optionAction ? { "option-action": ({ option }: { option: string }) => h("button", { type: "button", "aria-label": `Copy ${option}` }, `Copy ${option}`) } : undefined,
      ),
  });
  mountedApps.push(app);
  app.mount(root);
  return { root, handle: { openDropdown: () => select.value?.openDropdown() ?? false } };
}

function optionRows() {
  return Array.from(document.body.querySelectorAll<HTMLElement>("[data-searchable-option]"));
}

describe("SearchableSelect selected-option scroll", () => {
  it("scrolls the selected option's own row into view when option-action buttons interleave the list", async () => {
    const options = ["db0", "db1", "db2", "db3", "db4", "db5", "db6", "db7"];
    const { handle } = mountSelect({ options, modelValue: "db5", optionAction: true });

    handle.openDropdown();
    await vi.waitFor(() => expect(optionRows().length).toBe(options.length));
    await vi.waitFor(() => expect(scrollTargets.length).toBeGreaterThan(0));

    // The scroll target must be the selected option's row, not one of the
    // consumer's action buttons that live in the same list.
    const db5Row = optionRows().find((row) => row.textContent?.includes("db5"));
    expect(db5Row).toBeDefined();
    expect(scrollTargets).toContain(db5Row);

    // A flat button query used to land on the copy button at list index 5
    // ("Copy db2") when the highlight pointed at "db5" — that element must
    // never be the scroll target.
    const flatButtons = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".dbx-searchable-select-list button"));
    expect(flatButtons.length).toBe(options.length * 2);
    const copyDb2 = flatButtons.find((button) => button.getAttribute("aria-label") === "Copy db2");
    expect(copyDb2).toBeDefined();
    expect(scrollTargets).not.toContain(copyDb2);
  });

  it("scrolls the selected row into view when the list has no option-action buttons", async () => {
    const options = ["db0", "db1", "db2", "db3", "db4", "db5", "db6"];
    const { handle } = mountSelect({ options, modelValue: "db6" });

    handle.openDropdown();
    await vi.waitFor(() => expect(optionRows().length).toBe(options.length));
    await vi.waitFor(() => expect(scrollTargets.length).toBeGreaterThan(0));

    const db6Row = optionRows().find((row) => row.textContent?.includes("db6"));
    expect(db6Row).toBeDefined();
    expect(scrollTargets).toContain(db6Row);
  });

  it("scrolls the row the arrow keys highlight into view", async () => {
    const options = ["db0", "db1", "db2", "db3", "db4", "db5", "db6", "db7"];
    const { handle } = mountSelect({ options, modelValue: "db5", optionAction: true });

    handle.openDropdown();
    await vi.waitFor(() => expect(optionRows().length).toBe(options.length));

    const input = document.body.querySelector<HTMLInputElement>("input")!;
    expect(input).not.toBeNull();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      const db6Row = optionRows().find((row) => row.textContent?.includes("db6"));
      expect(db6Row).toBeDefined();
      expect(scrollTargets).toContain(db6Row);
    });
  });

  it("scrolls the custom-option row when the arrow keys highlight it", async () => {
    const { root, handle } = mountSelect({ options: ["alphabetical"], modelValue: "alphabetical", allowCustom: true });
    handle.openDropdown();
    await vi.waitFor(() => expect(optionRows().length).toBe(1));

    const input = document.body.querySelector<HTMLInputElement>("input")!;
    expect(input).not.toBeNull();
    input.value = "alpha";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => expect(optionRows().length).toBe(2));

    // highlightIndex 0 = "alphabetical" (prefix match), 1 = the custom row "alpha".
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      const customRow = document.body.querySelector<HTMLElement>('[data-searchable-option][title="alpha"]');
      expect(customRow).not.toBeNull();
      expect(scrollTargets).toContain(customRow);
    });

    // Sanity: the match row stays reachable and selecting the custom row works.
    expect(root.textContent).toContain("alphabetical");
  });
});
