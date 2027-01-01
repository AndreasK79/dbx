import { findNext, searchPanelOpen } from "@codemirror/search";
import type { Command, EditorView, KeyBinding } from "@codemirror/view";

/**
 * `@codemirror/search` 的 `searchKeymap` 内置硬编码了与 DBX 可配置快捷键体系
 * 冲突的键位：
 *
 * - `Mod-d` = `selectNextOccurrence`（多光标选择下一个匹配词），与 DBX 中用户
 *   可配置动作「累加下一个匹配词」冲突（见 shortcutRegistry.ts，经 QueryEditor
 *   的 binding() 走自家实现 queryEditorOccurrenceSelection）；一旦用户把
 *   `Mod+D` 改配给其他动作（例如改回「复制行」），searchKeymap 的 `Mod-d` 会在
 *   编辑器中抢先匹配并 `preventDefault`，事件冒泡到 window 时
 *   `defaultPrevented=true`，App.vue 的全局 handleKeydown 直接返回，用户配置
 *   的快捷键永不触发。这里移除该绑定（与 #4544 修复 Mod+F / Mod+H 冲突的思路
 *   一致）。
 *
 * - `F3` = `findNext`，与用户改配到 F3 的全局作用域动作冲突（例如把
 *   openDatabasePicker 改成 F3）。改为条件绑定：搜索面板打开时维持
 *   「查找下一个」；面板关闭时返回 false 放行，让 keydown 冒泡到
 *   App.vue 的全局 handleKeydown 执行用户配置的动作。
 */
export function searchKeymapWithoutShortcutConflicts(searchKeymap: readonly KeyBinding[], isSearchPanelOpen: (view: EditorView) => boolean = (view) => searchPanelOpen(view.state), onNavigate?: () => void): KeyBinding[] {
  // 只记录正文中的显式查找，输入时自动选中的预览不写入历史。
  const track =
    (command: Command): Command =>
    (view) => {
      const handled = command(view);
      if (handled) onNavigate?.();
      return handled;
    };
  return (
    stripKeys(searchKeymap, ["Mod-d", "Mod-f"])
      // #14623/#14636: the stock `Mod-d` and `Mod-f` bindings shadow
      // user-configurable actions (addNextSelectionOccurrence, Find) — clearing
      // Find leaves the editor opening its search panel and swallowing the key,
      // so both are stripped and App.vue's global handler routes them per user
      // configuration.
      .map((binding) => {
        if (binding.key === "F3") {
          // The stock binding carries preventDefault: true, which marks the key
          // handled (and default-prevented) even when run returns false — that
          // would swallow the F3 meant for whatever global action the user
          // remapped onto it. With it dropped, a true return from findNext still
          // prevents the default (handled keydowns are always prevented); a false
          // return now really lets the event bubble to App.vue.
          //
          // The stock searchPanelOpen(state) predicate only tests whether a panel
          // exists in CodeMirror's search state — DBX's custom search panel hides
          // itself without ever dispatching the close effect, so the stock check
          // turns permanently true after the first search in a tab and F3 would
          // reopen the panel forever. The query editor therefore passes
          // EditorSearchPanel's live visibility (searchVisible) instead.
          return { ...binding, run: (view: EditorView) => (isSearchPanelOpen(view) ? track(findNext)(view) : false), preventDefault: false };
        }
        if (binding.key === "Mod-g") {
          return { ...binding, run: binding.run && track(binding.run), shift: binding.shift && track(binding.shift) };
        }
        return binding;
      })
  );
}

/**
 * #14623: `searchKeymap` 内置的 `Mod-f` = `openSearchPanel` 同样遮蔽了用户可配置的
 * Find 快捷键——清空 Find 后编辑器仍会打开搜索面板并吞掉事件，全局 Focus search
 * 无法触发。过滤逻辑泛化为按键集合。
 */
export function searchKeymapWithoutModD(searchKeymap: readonly KeyBinding[], onNavigate?: () => void): KeyBinding[] {
  const bindings = stripKeys(searchKeymap, ["Mod-d", "Mod-f"]);
  if (!onNavigate) return bindings;

  // 只记录正文中的显式查找，输入时自动选中的预览不写入历史。
  const track =
    (command: Command): Command =>
    (view) => {
      const handled = command(view);
      if (handled) onNavigate();
      return handled;
    };
  return bindings.map((binding) => {
    if (binding.key !== "F3" && binding.key !== "Mod-g") return binding;
    return { ...binding, run: binding.run && track(binding.run), shift: binding.shift && track(binding.shift) };
  });
}

function stripKeys(searchKeymap: readonly KeyBinding[], keys: readonly string[]): KeyBinding[] {
  return searchKeymap.filter((binding) => binding.key === undefined || !keys.includes(binding.key));
}
