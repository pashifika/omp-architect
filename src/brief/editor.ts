import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import type { AutocompleteItem } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";

type Complete = NonNullable<
  Parameters<ExtensionAPI["registerCommand"]>[1]["getArgumentCompletions"]
>;

/** Space and Tab belong to OMP. Argument suggestions are previews, never implicit input. */
export function commandArguments(pi: ExtensionAPI, name: "auto" | "brief", complete: Complete) {
  const command = `/${name} `;
  let remove: (() => void) | undefined;
  let offered: { prefix: string; items: AutocompleteItem[] } | undefined;

  function dispose() {
    remove?.();
    remove = undefined;
    offered = undefined;
  }

  return {
    suggest(prefix: string) {
      const items = complete(prefix);
      offered = items?.length ? { prefix, items } : undefined;
      // OMP submits the typed text for browse hits unless the user moved the highlight.
      if (items) for (const item of items) item.descriptionMatch = true;
      return items;
    },
    attach(ui: ExtensionUIContext) {
      dispose();
      remove = ui.composer?.addKeyHandler((key) => {
        if (!offered || key.kind === "release") return false;
        if (key.raw !== "\n" && !pi.pi.getKeybindings().matches(key, "tui.input.submit"))
          return false;
        const { prefix, items } = offered;
        offered = undefined;
        const text = ui.getEditorText();
        const draft = text.trimStart();
        if (!draft.startsWith(command)) return false;
        // With a popup open OMP treats raw LF as Enter. Paste at the caret instead.
        if (key.raw === "\n") {
          ui.pasteToEditor("\n");
          return true;
        }
        if (draft !== command + prefix) return false;
        // Composer submits exact argument matches even after highlight navigation.
        // Change only the pending completion, never flatten rich input into its labels.
        // A bare command has no argument to match and no attachments to preserve.
        if (prefix.trim()) {
          for (const item of items) item.value = prefix;
        } else ui.setEditorText(text);
        return false;
      });
    },
    dispose,
  };
}
