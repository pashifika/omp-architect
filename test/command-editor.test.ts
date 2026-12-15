import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ExtensionComposerKeyHandler } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

const childFlag = "OMP_ARCHITECT_NATIVE_EDITOR_TEST";

if (process.env[childFlag] !== "1") {
  test("native command-editor regressions in a credential-free isolated host", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omp-command-editor-"));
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
      // Import the real host only in this subprocess. No developer credentials,
      // dotenv, config, profile, cache, or terminal session are inherited.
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
      const result = spawnSync(
        process.execPath,
        ["--no-env-file", "test", import.meta.path, "--timeout", "5000"],
        { cwd, env, encoding: "utf8", timeout: 25_000 },
      );
      expect(result.error, `${result.stdout}\n${result.stderr}`).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stderr).toMatch(/\b[1-9]\d* pass\b/);
      expect(result.stderr).toContain("0 fail");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
} else {
  // SDK imports initialize host state. Only load them inside the isolated process.
  const { loadExtensions } = await import("@oh-my-pi/pi-coding-agent/extensibility/extensions");
  const { CombinedAutocompleteProvider } = await import(
    "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete"
  );
  const { Composer } = await import("@oh-my-pi/pi-coding-agent/ui/composer/index");
  const { createTestTerminal } = await import("@oh-my-pi/pi-tui/testing/terminal");
  const { decodeInput } = await import("@oh-my-pi/pi-tui/driver/input/decoder");
  const cwd = process.cwd();
  const pack = path.join(cwd, ".omp", "brief", "toy");
  mkdirSync(pack, { recursive: true });
  mkdirSync(path.join(cwd, "rasen", "changes", "sample"), { recursive: true });
  // Generated public test data only; no user templates are read or copied.
  writeFileSync(
    path.join(pack, "_shared.md"),
    "---\nvariable: change\n---\nToy {change}\n{blocks}",
  );
  writeFileSync(path.join(pack, "alpha.md"), "---\naliases: a\n---\nAlpha {scope}");
  writeFileSync(path.join(pack, "alpine.md"), "Alpine {scope}");
  writeFileSync(path.join(pack, "ci.md"), "---\naliases: check\n---\nCI {scope}");

  const main = path.resolve(import.meta.dir, "../index.ts");
  const brief = path.resolve(import.meta.dir, "../src/brief/extension.ts");

  async function open(paths: string[]) {
    const { extensions, errors } = await loadExtensions(paths, cwd);
    expect(errors).toEqual([]);
    const submissions: string[] = [];
    const composer = new Composer({ onSubmit: (text) => submissions.push(text) });
    const terminal = createTestTerminal(() => ({ dock: composer.node }), { columns: 100 });
    terminal.focus(composer.field);

    // Present only the public extension hooks. In particular no legacy editor
    // constructor or raw Composer object is handed to the extensions.
    const ui = {
      composer: {
        addKeyHandler: (handler: ExtensionComposerKeyHandler) =>
          composer.addKeyHandler((key) => handler(key)),
      },
      getEditorText: () => composer.text(),
      setEditorText: (text: string) => composer.setText(text),
      pasteToEditor: (text: string) => terminal.paste(text),
    };
    async function emit(type: string, project = cwd) {
      const ctx = { cwd: project, agent: { kind: "main" }, ui };
      for (const extension of extensions)
        for (const handler of extension.handlers.get(type) ?? []) await handler({ type }, ctx);
    }
    await emit("session_start");
    composer.setAutocomplete(
      new CombinedAutocompleteProvider(
        [
          ...extensions.flatMap((extension) => [...extension.commands.values()]),
          {
            name: "echo",
            getArgumentCompletions: () => [{ value: "accepted ", label: "accepted" }],
          },
        ],
        cwd,
      ),
    );
    return {
      composer,
      terminal,
      submissions,
      emit,
      input(raw: string) {
        for (const event of decodeInput(raw, { kitty: raw.startsWith("\x1b[") }))
          terminal.backend.dispatch(event);
        terminal.render();
      },
      async popup(typed: string, label: string) {
        // Seeding the draft doesn't trigger completion. Type the final key(s)
        // through the focused field and wait for OMP's async provider.
        terminal.type(typed);
        await nextTurn();
        terminal.render();
        expect(composer.completing()).toBe(true);
        expect(terminal.screen().join("\n")).toContain(label);
      },
      async [Symbol.asyncDispose]() {
        await emit("session_shutdown");
        terminal.dispose();
      },
    };
  }

  const briefPrefix = "/brief toy sample";
  const autoPrefix = "/auto start sample --brief toy";
  interface CommandCase {
    scenario: string;
    paths: string[];
    prefix: string;
  }
  const commands: CommandCase[] = [
    { scenario: "standalone brief with an issue number", paths: [brief], prefix: "/brief toy #42" },
    { scenario: "standalone auto", paths: [main], prefix: autoPrefix },
    { scenario: "brief after auto", paths: [main, brief], prefix: briefPrefix },
    { scenario: "auto after brief", paths: [brief, main], prefix: autoPrefix },
  ];
  interface SubmitCase {
    scenario: string;
    key: string;
    suffix: string;
    move?: boolean;
  }
  const submissions: SubmitCase[] = [
    { scenario: "Enter with zero blocks", key: "\r", suffix: "" },
    { scenario: "Kitty Enter with zero blocks", key: "\x1b[13u", suffix: "" },
    { scenario: "Enter after a chosen block", key: "\r", suffix: " alpha" },
    { scenario: "Kitty Enter after a chosen block", key: "\x1b[13u", suffix: " alpha" },
    { scenario: "Enter after moving the highlight", key: "\r", suffix: "", move: true },
    { scenario: "Kitty Enter after moving the highlight", key: "\x1b[13u", suffix: "", move: true },
  ];
  describe.each(commands)("$scenario", ({ paths, prefix }) => {
    test.each(submissions)("$scenario submits only typed arguments", async ({
      key,
      suffix,
      move,
    }) => {
      await using host = await open(paths);
      const text = prefix + suffix;
      host.composer.setText(text);
      await host.popup(" ", "alpine");
      expect(host.composer.text()).toBe(`${text} `);
      if (move) host.terminal.press("down");
      host.input(key);
      expect(host.submissions).toEqual([`${text} `]);
      expect(host.composer.text()).toBe("");
      expect(host.composer.completing()).toBe(false);
    });

    test("Tab replaces an alias prefix with the canonical block", async () => {
      await using host = await open(paths);
      host.composer.setText(`${prefix} `);
      await host.popup("ch", "ci");
      host.input("\t");
      expect(host.composer.text()).toBe(`${prefix} ci `);
      expect(host.submissions).toEqual([]);
      host.input("\r");
      expect(host.submissions).toEqual([`${prefix} ci `]);
    });

    test("LF inserts a newline instead of accepting or submitting", async () => {
      await using host = await open(paths);
      host.composer.setText(`${prefix} alpha`);
      await host.popup(" ", "alpine");
      host.input("\n");
      expect(host.composer.text()).toBe(`${prefix} alpha \n`);
      expect(host.submissions).toEqual([]);
      expect(host.composer.completing()).toBe(false);
    });

    test("an exact alias is not expanded on submission", async () => {
      await using host = await open(paths);
      host.composer.setText(`${prefix} `);
      await host.popup("a", "alpha");
      host.input("\r");
      expect(host.submissions).toEqual([`${prefix} a`]);
    });

    test("a pending popup refresh cannot insert stale text or reopen after submit", async () => {
      await using host = await open(paths);
      host.composer.setText(`${prefix} alpha `);
      await host.popup("c", "ci");
      host.terminal.type("i");
      host.input("\x1b[13u");
      await nextTurn();
      expect(host.submissions).toEqual([`${prefix} alpha ci`]);
      expect(host.composer.completing()).toBe(false);
    });
  });

  interface OptionCase {
    scenario: string;
    prefix: string;
    candidate: string;
  }
  const options: OptionCase[] = [
    { scenario: "optional flag", prefix: "/auto start sample", candidate: "--brief" },
    { scenario: "brief pack", prefix: "/auto start sample --brief", candidate: "toy" },
  ];
  test.each(options)("Tab, not Enter, inserts the $scenario", async ({ prefix, candidate }) => {
    await using host = await open([main, brief]);
    host.composer.setText(prefix);
    await host.popup(" ", candidate);
    host.input("\r");
    expect(host.submissions).toEqual([`${prefix} `]);
    host.composer.setText(prefix);
    await host.popup(" ", candidate);
    host.input("\t");
    expect(host.composer.text()).toBe(`${prefix} ${candidate} `);
  });

  test("Enter does not insert a highlighted pack before the first argument", async () => {
    await using host = await open([brief]);
    host.composer.setText("/brief");
    await host.popup(" ", "toy");
    host.terminal.press("down");
    host.input("\r");
    expect(host.submissions).toEqual(["/brief "]);
  });

  test("navigating block suggestions preserves the actual pasted variable", async () => {
    await using host = await open([brief]);
    host.composer.setText("/brief toy ");
    host.composer.insertTextAttachment("issue#42");
    await host.popup(" ", "alpine");
    host.terminal.press("down");
    host.input("\r");
    expect(host.submissions.map((text) => text.trimEnd())).toEqual(["/brief toy issue#42"]);
  });

  test("other commands, plain input and pasted guidance keep native behavior", async () => {
    await using host = await open([brief, main]);
    host.composer.setText("/echo ");
    await host.popup("a", "accepted");
    host.input("\r");
    expect(host.composer.text()).toBe("/echo accepted ");
    expect(host.submissions).toEqual([]);
    host.composer.setText("plain text");
    host.input("\x7f");
    host.input("\n");
    host.terminal.type("next");
    host.input("\r");
    expect(host.submissions).toEqual(["plain tex\nnext"]);
    host.composer.setText("/auto start sample -- ");
    host.composer.insertTextAttachment("Keep\nthis exact text");
    host.input("\r");
    expect(host.submissions.at(-1)).toContain("Keep\nthis exact text");
  });

  test("session changes use the current project's packs and detach the old key handler", async () => {
    await using host = await open([brief]);
    const other = path.join(cwd, "other");
    const nextPack = path.join(other, ".omp/brief/toy");
    mkdirSync(nextPack, { recursive: true });
    writeFileSync(path.join(nextPack, "_shared.md"), "{blocks}");
    writeFileSync(path.join(nextPack, "switched.md"), "Switched");
    host.composer.setText(briefPrefix);
    await host.popup(" ", "alpha");
    await host.emit("session_switch", other);
    host.composer.setText(briefPrefix);
    await host.popup(" ", "switched");
    expect(host.terminal.screen().join("\n")).not.toContain("alpha");
    await host.emit("session_shutdown");
    host.input("\n");
    expect(host.submissions).toEqual([`${briefPrefix} `]);
  });

  test("headless startup supports brief commands without composer hooks", async () => {
    const { extensions, errors } = await loadExtensions([brief], cwd);
    expect(errors).toEqual([]);
    const ctx = { cwd, ui: {}, hasUI: false };
    for (const handler of extensions[0].handlers.get("session_start") ?? [])
      await handler({ type: "session_start" }, ctx);
    const items = extensions[0].commands.get("brief")!.getArgumentCompletions!("toy sample ch");
    expect(items?.map((item) => item.value)).toEqual(["toy sample ci "]);
  });
}
