import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefCommand, type BriefCommand } from "../src/brief/runtime.ts";

let root: string;
let command: BriefCommand;
let sent: string[];
let notices: string[];
const context = { ui: { notify: (message: string) => notices.push(message) } };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brief-regression-"));
  const pack = join(root, ".omp/brief/review");
  mkdirSync(pack, { recursive: true });
  writeFileSync(
    join(pack, "_shared.md"),
    "---\nvariable: change\n---\nReview {change} / {var}\nScopes: {scopes}\n{blocks}",
  );
  writeFileSync(join(pack, "rust.md"), "---\naliases: rs\n---\nRUST {scope}: {change}");
  writeFileSync(
    join(pack, "rust-claude.md"),
    "---\naliases: claude cl\n---\nCLAUDE {scope}: {var}",
  );
  writeFileSync(join(pack, "ts.md"), "---\naliases: typescript\n---\nTS {scope}");
  sent = [];
  notices = [];
  command = briefCommand({
    cwd: root,
    getAgentDir: () => join(root, "global"),
    sendUserMessage: async (content) => {
      sent.push(content);
    },
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("omitting scopes renders shared prose without any scope body", async () => {
  await command.handler("review my-change", context);
  expect(sent).toEqual(["Review my-change / my-change\nScopes: \n"]);
  expect(notices).toEqual([]);
});

test("a missing variable never submits a prompt", async () => {
  await command.handler("review", context);
  expect(sent).toEqual([]);
  expect(notices).toHaveLength(1);
});

test("aliases preserve requested order and deduplicate the same scope", async () => {
  await command.handler("review rust typescript rs rust", context);
  expect(sent).toEqual(["Review rust / rust\nScopes: ts, rust\nTS ts\n\nRUST rust: rust"]);
});

test("unknown scopes do not submit partial prompts", async () => {
  await command.handler("review change nonexistent", context);
  expect(sent).toEqual([]);
  expect(notices).toHaveLength(1);
});

interface CompletionCase {
  scenario: string;
  prefix: string;
  expected: string[] | null;
}

const completionCases: CompletionCase[] = [
  { scenario: "no suggestions for the free-form variable", prefix: "review ", expected: null },
  {
    scenario: "a variable matching a scope is still free-form",
    prefix: "review ru",
    expected: null,
  },
  {
    scenario: "space lists all available scopes",
    prefix: "review change ",
    expected: ["rust", "rust-claude", "ts"],
  },
  {
    scenario: "a selected scope is no longer offered",
    prefix: "review change rust ",
    expected: ["rust-claude", "ts"],
  },
  {
    scenario: "an alias also excludes its canonical name",
    prefix: "review change rs ",
    expected: ["rust-claude", "ts"],
  },
  { scenario: "alias prefix", prefix: "review change c", expected: ["rust-claude"] },
  { scenario: "uppercase alias", prefix: "review change CL", expected: ["rust-claude"] },
  {
    scenario: "exact match beats a longer sibling",
    prefix: "review change rust",
    expected: ["rust"],
  },
  { scenario: "a scaffold can target the global root", prefix: "new g", expected: ["global"] },
  { scenario: "unknown block", prefix: "review change missing", expected: null },
];

test.each(completionCases)("$scenario", ({ prefix, expected }) => {
  const items = command.getArgumentCompletions(prefix);
  expect(items?.map((item) => item.label).sort() ?? null).toEqual(expected);
});

test("an alias completion preserves the full argument prefix and its separators", () => {
  expect(command.getArgumentCompletions("review  my-change rust,c")?.[0]?.value).toBe(
    "review  my-change rust,rust-claude ",
  );
});

test("CRLF frontmatter and unknown placeholders share Auto's formatter", async () => {
  const pack = join(root, ".omp/brief/review");
  writeFileSync(
    join(pack, "_shared.md"),
    "---\r\nvariable: change\r\n---\r\n{change}: {unknown}\r\n{blocks}",
  );
  writeFileSync(
    join(pack, "ts.md"),
    "---\r\naliases: typescript\r\n---\r\n\r\n  - {scope}: {var}\r\n",
  );
  await command.handler("review example typescript", context);
  expect(sent).toEqual(["example: {unknown}\r\n  - ts: example"]);
});

test("new scaffolds project and host-reported global packs without replacing them", async () => {
  await command.handler("new my-project", context);
  await command.handler("new global my-global", context);
  for (const file of [
    join(root, ".omp/brief/my-project/_shared.md"),
    join(root, "global/brief/my-global/_shared.md"),
  ])
    expect(readFileSync(file, "utf8")).toContain("{blocks}");
  const file = join(root, ".omp/brief/my-project/_shared.md");
  writeFileSync(file, "Customized template");
  await command.handler("new my-project", context);
  expect(readFileSync(file, "utf8")).toBe("Customized template");
  expect(notices.at(-1)).toContain("already exists");
});

test("new refuses a symlinked pack without overwriting its target", async () => {
  const target = join(root, "existing");
  mkdirSync(target);
  writeFileSync(join(target, "_shared.md"), "Keep shared");
  writeFileSync(join(target, "example.md"), "Keep block");
  symlinkSync(
    target,
    join(root, ".omp/brief/linked"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await command.handler("new linked", context);
  expect(readFileSync(join(target, "_shared.md"), "utf8")).toBe("Keep shared");
  expect(readFileSync(join(target, "example.md"), "utf8")).toBe("Keep block");
  expect(notices.at(-1)).toContain("existing files were not replaced");
});

test("project pack shadows global pack and global-only pack is discoverable", async () => {
  for (const name of ["review", "global-only"]) {
    const pack = join(root, "global/brief", name);
    mkdirSync(pack, { recursive: true });
    writeFileSync(join(pack, "_shared.md"), "GLOBAL {var}");
  }
  await command.handler("review local", context);
  await command.handler("global-only remote", context);
  expect(sent).toEqual(["Review local / local\nScopes: \n", "GLOBAL remote"]);
  const items = command.getArgumentCompletions("");
  expect(items?.filter((item) => item.label === "review")).toHaveLength(1);
  expect(items?.find((item) => item.label === "global-only")?.description).toContain("global");
});
