import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { ExtensionCustomFactory, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import type { UiNode } from "@oh-my-pi/pi-tui";

const childFlag = "OMP_ARCHITECT_NATIVE_CONFIRMATION_TEST";

if (process.env[childFlag] !== "1") {
  test("Auto confirmation in a credential-free native host", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omp-auto-confirmation-"));
    try {
      const home = path.join(root, "home");
      const cwd = path.join(root, "project");
      const scratch = path.join(root, "tmp");
      const xdg = Object.fromEntries(
        ["CONFIG", "DATA", "STATE", "CACHE", "RUNTIME"].map((kind) => [
          `XDG_${kind}_${kind === "RUNTIME" ? "DIR" : "HOME"}`,
          path.join(root, `xdg-${kind.toLowerCase()}`),
        ]),
      );
      for (const dir of [home, cwd, scratch, ...Object.values(xdg)]) mkdirSync(dir);
      mkdirSync(path.join(cwd, ".git"));
      const env: NodeJS.ProcessEnv = {
        [childFlag]: "1",
        PATH: path.dirname(process.execPath),
        HOME: home,
        USERPROFILE: home,
        ...xdg,
        TMPDIR: scratch,
        TMP: scratch,
        TEMP: scratch,
        PI_CONFIG_DIR: ".omp",
        PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
        OMP_PROFILE: "",
        PI_PROFILE: "",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        BUN_INSTALL: path.join(root, "bun"),
        BUN_INSTALL_CACHE_DIR: path.join(root, "bun-cache"),
        NODE_ENV: "test",
        TERM: "dumb",
        NO_COLOR: "1",
      };
      for (const key of ["SystemRoot", "WINDIR", "ComSpec"]) {
        if (process.env[key]) env[key] = process.env[key];
      }
      const result = spawnSync(process.execPath, ["--no-env-file", "test", import.meta.path], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 25_000,
      });
      expect(result.error, `${result.stdout}\n${result.stderr}`).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stderr).toContain("0 fail");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
} else {
  // Load the real SDK only in the subprocess with an isolated HOME and environment.
  const { confirmAutoStart } = await import("../src/auto/confirmation.ts");
  const { KeybindingsManager } = await import(
    "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings"
  );
  const { isUiNode, signal } = await import("@oh-my-pi/pi-tui");
  const { decodeInput } = await import("@oh-my-pi/pi-tui/driver/input/decoder");
  const { createTestTerminal } = await import("@oh-my-pi/pi-tui/testing/terminal");
  const { visibleWidth } = await import("@oh-my-pi/pi-tui/text/width");
  const { PLAIN_THEME } = await import("@oh-my-pi/pi-tui/theme/plain");
  const { bold, inverse, strikethrough, underline } = await import("@oh-my-pi/pi-tui/theme/theme");

  type UI = Pick<ExtensionUIContext, "custom">;
  const guidance =
    "# 日本語の追加指示\n\n- **検証**を実行\n  - 字下げ\n\n\n```ts\nconst x = '原文';\n```\n\n末尾の指示";
  const theme = {
    ...PLAIN_THEME,
    bold,
    inverse,
    strikethrough,
    underline,
    italic: (text: string) => PLAIN_THEME.style("em", text),
  };

  async function present(
    text = guidance,
    columns = 80,
    rows = 24,
    keybindings = KeybindingsManager.inMemory(),
  ) {
    const size = signal({ columns, rows });
    const abort = new AbortController();
    const shown = Promise.withResolvers<UiNode>();
    const ui: UI = {
      async custom<T>(factory: ExtensionCustomFactory<T>) {
        const { promise, resolve } = Promise.withResolvers<T>();
        const view = await factory(
          { size, requestRender: () => {}, suspend: (run) => run() },
          theme,
          keybindings,
          resolve,
        );
        if (!isUiNode(view)) throw new Error("Auto confirmation did not return a terminal node");
        shown.resolve(view);
        return promise;
      },
    };
    const approved = confirmAutoStart(ui, "sample", text, abort.signal);
    const view = await Promise.race([shown.promise, approved.then(() => undefined)]);
    if (!view) throw new Error("Auto confirmation resolved before presenting a view");
    const terminal = createTestTerminal(() => ({ dock: view }), { columns, rows });
    terminal.focus(view);
    return {
      abort,
      approved,
      terminal,
      resize(columns: number, rows: number) {
        size.set({ columns, rows });
        terminal.resize(columns, rows);
      },
      rawInput(data: string, kitty = false) {
        for (const input of decodeInput(data, { kitty })) terminal.backend.dispatch(input);
        terminal.render();
      },
      [Symbol.dispose]() {
        terminal.dispose();
      },
    };
  }

  test("renders the full external disclosure and the permission limits", async () => {
    using dialog = await present("", 120, 40);
    const disclosure = dialog.terminal
      .screen()
      .slice(1, -1)
      .map((line) => line.slice(2, -2).trimEnd())
      .join(" ");
    expect(disclosure).toContain("requested outcome for change sample");
    expect(disclosure).toContain("bounded change facts, native work history, and tool evidence");
    expect(disclosure).toContain("TypeSafe Jev");
    expect(disclosure).toContain("separately bounded catalog");
    expect(disclosure).toContain(
      "exact available skill names, descriptions, and selection criteria",
    );
    expect(disclosure).toContain("Jev selects the actual next skill or control outcome");
    expect(disclosure).toContain(
      "optional architect-role fallback receives the same evidence and catalog",
    );
    expect(disclosure).toContain("No configured pipeline or auto-run.json is required");
    expect(disclosure).toContain(
      "does not grant publishing, merging, deployment, deletion, archive, or expanded permissions",
    );
    expect(disclosure).not.toContain("Additional guidance");
  });

  test.each([24, 40, 80, 120])("renders literal Japanese Markdown at %i columns", async (width) => {
    using dialog = await present(guidance, width, 90);
    const frame = dialog.terminal.screen();
    expect(frame.every((line) => visibleWidth(line) === width)).toBe(true);
    const body = frame.slice(1, -1).map((line) => line.slice(2, -2).trimEnd());
    expect(frame.slice(1, -1).every((line) => line.startsWith("│ ") && line.endsWith(" │"))).toBe(
      true,
    );
    expect(body.join("\n")).toContain(guidance);
    dialog.resize(width + 17, 90);
    dialog.resize(width, 90);
    expect(dialog.terminal.screen()).toEqual(frame);
  });

  test("scrolls through every guidance row and keeps the choices visible after resize", async () => {
    const guidanceRows = Array.from({ length: 60 }, (_, index) => `行 ${index}: 日本語の指示`);
    using dialog = await present(guidanceRows.join("\n"), 80, 24);
    const screen = () => dialog.terminal.screen().join("\n");
    expect(screen()).not.toContain("行 59:");
    const seen = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const shown = screen();
      expect(shown).toContain("> Yes");
      expect(dialog.terminal.screen().length).toBeLessThanOrEqual(24);
      for (const row of guidanceRows) if (shown.includes(row)) seen.add(row);
      dialog.terminal.press("pageDown");
    }
    expect(seen.size).toBe(guidanceRows.length);
    expect(screen()).toContain("行 59:");
    dialog.resize(40, 12);
    expect(screen()).toContain("> Yes");
    expect(dialog.terminal.screen().length).toBeLessThanOrEqual(12);
    for (let page = 0; page < 20; page++) dialog.terminal.press("pageUp");
    expect(screen()).toContain("Work toward the requested outcome");
  });

  interface SelectionCase {
    readonly scenario: string;
    readonly keys: readonly string[];
    readonly approved: boolean;
    readonly kitty?: boolean;
  }

  const selections: SelectionCase[] = [
    { scenario: "legacy Enter confirms Yes", keys: ["\r"], approved: true },
    { scenario: "Kitty Enter confirms Yes", keys: ["\x1b[13u"], approved: true, kitty: true },
    { scenario: "Down and Enter confirm No", keys: ["\x1b[B", "\r"], approved: false },
    {
      scenario: "Up restores Yes after selecting No",
      keys: ["\x1b[B", "\x1b[A", "\r"],
      approved: true,
    },
    {
      scenario: "Escape refuses even with subsequent Enter",
      keys: ["\x1b", "\r"],
      approved: false,
    },
    {
      scenario: "Ctrl+C refuses even with subsequent Enter",
      keys: ["\x03", "\r"],
      approved: false,
    },
  ];

  test.each(selections)("$scenario", async ({ keys, kitty, approved }) => {
    using dialog = await present();
    for (const key of keys) dialog.rawInput(key, kitty);
    expect(await dialog.approved).toBe(approved);
  });

  test("paste, release and repeat are not consent; configured keys still work", async () => {
    const bindings = KeybindingsManager.inMemory({
      "tui.select.confirm": "y",
      "tui.select.cancel": "n",
    });
    using dialog = await present(guidance, 80, 24, bindings);
    expect(dialog.terminal.screen().join("\n")).toContain("y confirm; n cancel");
    dialog.rawInput("\x1b[200~auto\x1b[201~y");
    dialog.terminal.press("y", { kind: "release" });
    dialog.terminal.press("y", { kind: "repeat" });
    dialog.terminal.press("enter");
    dialog.terminal.press("n");
    expect(await dialog.approved).toBe(false);
  });

  test("terminal controls in guidance cannot alter the disclosure frame", async () => {
    using dialog = await present("\x1b[2J日本語の指示\u0007", 80, 40);
    expect(dialog.terminal.screen().join("\n")).toContain("日本語の指示");
    expect(dialog.terminal.rows().join("\n")).not.toMatch(/\x1b\[2J|\u0007/);
  });

  test("approval stays unavailable until the terminal can show the choices", async () => {
    using dialog = await present(guidance, 80, 3);
    expect(dialog.terminal.screen().join("\n")).toContain("Enlarge to review Auto");
    dialog.terminal.press("enter");
    dialog.resize(80, 24);
    dialog.terminal.press("escape");
    expect(await dialog.approved).toBe(false);
  });

  test("an already-aborted confirmation does not open a view", async () => {
    const abort = AbortSignal.abort();
    const ui: UI = {
      async custom() {
        throw new Error("Aborted dialogs must not open");
      },
    };
    expect(await confirmAutoStart(ui, "sample", guidance, abort)).toBe(false);
  });

  test("host receives the abort signal and aborting an open dialog is refusal", async () => {
    const controller = new AbortController();
    const ui: UI = {
      async custom(_factory, options) {
        expect(options?.signal).toBe(controller.signal);
        controller.abort();
        throw controller.signal.reason;
      },
    };
    expect(await confirmAutoStart(ui, "sample", guidance, controller.signal)).toBe(false);
  });

  test("a host result cannot approve after abort", async () => {
    using dialog = await present();
    dialog.terminal.press("enter");
    dialog.abort.abort();
    expect(await dialog.approved).toBe(false);
  });

  test("host failure stays a preflight error rather than approval", async () => {
    const ui: UI = {
      async custom() {
        throw new Error("UI unavailable");
      },
    };
    expect(confirmAutoStart(ui, "sample", guidance, new AbortController().signal)).rejects.toThrow(
      "UI unavailable",
    );
  });
}
