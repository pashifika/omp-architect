import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { type CanvasProps, type UiHandlers, UiNode, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { padTo, replaceTabs, wrap } from "@oh-my-pi/pi-tui/text/width";

const title = "Start bounded Rasen Auto?";

function autoConfirmationMessage(change: string, guidance: string): string {
  return `Work toward the requested outcome for change ${change} by selecting applicable existing Rasen skills with native OMP execution and normal approvals? At action boundaries, bounded change facts, native work history, and tool evidence will be sent to TypeSafe Jev together with a separately bounded catalog containing the exact available skill names, descriptions, and selection criteria. Jev selects the actual next skill or control outcome; an optional architect-role fallback receives the same evidence and catalog. No configured pipeline or auto-run.json is required. Additional instructions and the rendered brief will be retained in the main run and architect request evidence. Do not include secrets or unauthorized data in guidance, evidence, or skill descriptions. Selecting a skill does not grant publishing, merging, deployment, deletion, archive, or expanded permissions; required approvals still apply.${guidance ? `\n\nAdditional guidance (frozen for this run):\n${guidance}` : ""}`;
}

export async function confirmAutoStart(
  ui: Pick<ExtensionUIContext, "custom">,
  change: string,
  guidance: string,
  abort: AbortSignal,
): Promise<boolean> {
  if (abort.aborted) return false;
  try {
    const result = await ui.custom<boolean>(
      (host, theme, keybindings, done) => {
        // Wrap the literal disclosure, not Markdown. Remove terminal controls from the
        // display only; the original guidance remains unchanged for the run.
        const message = replaceTabs(
          stripEscapes(autoConfirmationMessage(change, guidance)),
        ).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "");
        const hint = (action: Parameters<typeof keybindings.keysFor>[0]) =>
          keybindings.keysFor(action).join("/");
        const help = `${hint("tui.select.up")}/${hint("tui.select.down")} choose; ${hint("tui.select.confirm")} confirm; ${hint("tui.select.cancel")} cancel; ${hint("tui.select.pageUp")}/${hint("tui.select.pageDown")} scroll`;
        const yes = signal(true);
        const offset = signal(0);
        let closed = false;
        let pageSize = 0;
        let lastOffset = 0;
        let measuredWidth = 0;
        let heading: string[] = [];
        let lines: string[] = [];
        let hints: string[] = [];
        const finish = (approved: boolean) => {
          closed = true;
          done(approved);
        };

        // The canvas gives both backends the same physical rows, including the
        // wrapped body, fixed choices and a border that never cuts through text.
        const view = new UiNode("canvas", {
          paint(columns) {
            const { rows } = host.size();
            if (columns < 5 || rows < 4) {
              pageSize = 0;
              return wrap("Enlarge to review Auto", columns).slice(0, rows);
            }
            const framed = columns >= 9 && rows >= 7;
            const inner = columns - (framed ? 4 : 0);
            if (inner !== measuredWidth) {
              measuredWidth = inner;
              heading = wrap(theme.bold(title), inner);
              lines = wrap(message, inner);
              hints = wrap(help, inner);
            }

            const capacity = rows - (framed ? 2 : 0);
            const headingSize = Math.min(heading.length, capacity - 3);
            const available = capacity - headingSize - 2; // Always leave room for both choices.
            const showHelp = available >= hints.length + 2;
            const bodySize = available - (showHelp ? hints.length : 0);
            const showPosition = lines.length > bodySize && bodySize > 1;
            pageSize = bodySize - Number(showPosition);
            lastOffset = Math.max(0, lines.length - pageSize);
            const start = Math.min(offset(), lastOffset);
            const end = Math.min(start + pageSize, lines.length);
            const selected = yes();
            const content = [
              ...heading.slice(0, headingSize),
              ...lines.slice(start, end),
              ...(showPosition ? [padTo(`[${start + 1}-${end} / ${lines.length}]`, inner)] : []),
              selected ? "> Yes" : "  Yes",
              selected ? "  No" : "> No",
              ...(showHelp ? hints : []),
            ];
            if (!framed) return content;
            const box = theme.symbols.box;
            const vertical = theme.fg("border", box.vertical);
            const edge = box.horizontal.repeat(columns - 2);
            return [
              theme.fg("border", box.topLeft + edge + box.topRight),
              ...content.map((line) => `${vertical} ${padTo(line, inner)} ${vertical}`),
              theme.fg("border", box.bottomLeft + edge + box.bottomRight),
            ];
          },
          onKey(key) {
            if (
              closed ||
              view.disposed ||
              abort.aborted ||
              key.kind === "release" ||
              key.afterPaste
            )
              return true;
            if (keybindings.matches(key, "tui.select.cancel")) finish(false);
            else if (keybindings.matches(key, "tui.select.confirm")) {
              if (key.kind === "press" && pageSize > 0) finish(yes.peek());
            } else if (keybindings.matches(key, "tui.select.up")) yes.set(true);
            else if (keybindings.matches(key, "tui.select.down")) yes.set(false);
            else {
              const step = keybindings.matches(key, "tui.select.pageUp")
                ? -pageSize
                : keybindings.matches(key, "tui.select.pageDown")
                  ? pageSize
                  : 0;
              if (step) {
                const start = Math.min(offset.peek(), lastOffset);
                offset.set(Math.max(0, Math.min(lastOffset, start + step)));
              }
            }
            return true;
          },
          onPaste: () => true,
        } satisfies CanvasProps & UiHandlers);
        return view;
      },
      { signal: abort, overlay: true, fullscreen: true },
    );
    return result === true && !abort.aborted;
  } catch (error) {
    if (abort.aborted || (error instanceof Error && error.name === "AbortError")) return false;
    throw error;
  }
}
