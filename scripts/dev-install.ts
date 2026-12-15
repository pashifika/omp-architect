#!/usr/bin/env bun
/** Checkout installation only. Native OMP owns every registry write. */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { lstat, readFile, readdir, realpath, stat as followStat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseEnv } from "node:util";

const NAME = "omp-architect";
const BRIEF_NAME = "omp-architect-brief";
const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const help = `Usage: bun run dev:install [--dry-run] [--no-marketplace] [--with-brief]

Link this checkout and register its local marketplace catalog using its installed OMP.
--dry-run         Check ownership and show the plan without running OMP or changing its files
--no-marketplace  Only link the checkout
--with-brief      Also link the optional standalone /brief command
--help            Show this help

Uses OMP's active profile, PI_CONFIG_DIR and XDG paths. Does not edit config.yml,
model roles, credentials or mcp.json. This extension has no MCP server to wire.
Existing installs/catalogs from elsewhere are never replaced. Stop other plugin
management commands while installing; OMP does not share a transaction lock.`;

type Mapping = Record<string, unknown>;
function mapping(value: unknown, context: string): Mapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${context}: expected a JSON object; no files changed by this check`);
  }
  return value as Mapping;
}

async function json(file: string): Promise<Mapping | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Not a regular file");
    return mapping(JSON.parse(await readFile(file, "utf8")), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    // Do not include parse errors containing arbitrary configuration values.
    throw new Error(`Cannot safely read ${file}; repair this JSON file before installing`);
  }
}

async function stat(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function objectField(doc: Mapping, key: string, context: string): Mapping {
  return doc[key] === undefined ? {} : mapping(doc[key], `${context}: ${key}`);
}

type HostDirs = typeof import("@oh-my-pi/pi-utils/dirs");

/**
 * Read-only counterpart of OMP's env bootstrap. Importing its env module
 * calls getProjectDir, which stages a native addon on Windows. Its main
 * discovery module also loads that addon and can delete old native caches on
 * any platform. Neither side effect belongs in a preflight or dry run.
 *
 * Keep native profile/XDG resolution; mirror only the small dotenv merge here.
 * Read all four original locations before applying anything (no second pass).
 */
async function loadEnvironment(dirs: HostDirs, checkout: string): Promise<void> {
  const files = await Promise.all(
    [checkout, dirs.getAgentDir(), dirs.getConfigRootDir(), homedir()].map(async (directory) => {
      try {
        const parsed = parseEnv(await readFile(path.join(directory, ".env"), "utf8"));
        const values: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (
            typeof value === "string" &&
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
            !value.includes("\0")
          )
            values[key] = value;
        }
        for (const key of Object.keys(values)) {
          if (key.startsWith("OMP_")) values[`PI_${key.slice(4)}`] = values[key];
        }
        return values;
      } catch {
        // OMP ignores missing, unreadable and malformed dotenv files.
        return {};
      }
    }),
  );
  const ignored = (key: string) =>
    key === "MallocStackLogging" || key === "MallocStackLoggingNoCompact";
  for (const [key, value] of Object.entries(process.env)) {
    if (!key || key.includes("=") || key.includes("\0") || value?.includes("\0") || ignored(key)) {
      delete process.env[key];
    }
  }
  for (const [index, values] of files.entries()) {
    for (const [key, value] of Object.entries(values)) {
      const telemetry = (process.platform === "win32" ? key.toUpperCase() : key).startsWith(
        "OTEL_",
      );
      if (!ignored(key) && (index === 0 || !telemetry) && !process.env[key])
        process.env[key] = value;
    }
  }
  dirs.refreshDirsFromEnv();
}

// On Windows, OMP's path normalization stages the native addon under HOME
// even during dry runs. Directory IDs match through junctions and 8.3 aliases
// without loading it. Registry files must match by path, not by hard link.
function pathKey(dirs: HostDirs, input: string): string {
  if (process.platform !== "win32") return dirs.normalizePathForComparison(input);
  const resolved = path.resolve(dirs.stripWindowsExtendedLengthPrefix(input));
  const info = statSync(resolved, { bigint: true, throwIfNoEntry: false });
  if (info?.isDirectory() && info.ino !== 0n) return `dir:${info.dev}:${info.ino}`;
  return resolved.toLowerCase();
}

/** Filesystem-only equivalent of OMP's resolveActiveProjectRegistryPath. */
async function projectRegistryPath(dirs: HostDirs, checkout: string): Promise<string | null> {
  const normalize = (input: string) => pathKey(dirs, input);
  const nativeConfig = dirs.CONFIG_DIR_NAME;
  const legacyName = dirs.getConfigDirName();
  const userConfig = normalize(dirs.getBaseConfigRoot());
  const userRoots = new Set([userConfig, normalize(path.dirname(dirs.getPluginsDir()))]);
  const ceilings = new Set(
    [homedir(), tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"])].map(
      normalize,
    ),
  );
  const registry = (config: string) => path.join(config, "plugins", "installed_plugins.json");
  const marker = (file: string) => followStat(file).catch(() => undefined);
  const hasInstallState = async (config: string) =>
    (await marker(registry(config))) || (await marker(path.join(config, "skills.json")));
  const legacyConfig = async (base: string) => {
    if (legacyName === nativeConfig) return undefined;
    const legacy = path.join(base, legacyName);
    if (
      dirs.relativePathWithinNormalizedRoot(base, legacy) &&
      normalize(legacy) !== userConfig &&
      (await hasInstallState(legacy))
    )
      return legacy;
  };
  const projectConfig = async (base: string, current: string) => {
    // A pre-relocation project registry is still active when only its
    // directory holds install state. PI_CONFIG_DIR is otherwise user-only.
    return (await hasInstallState(current)) ? current : ((await legacyConfig(base)) ?? current);
  };
  const candidates: Array<{ base: string; config: string; userRoot: boolean }> = [];
  let nearestGit = -1;
  let gitAnchor: string | undefined;
  for (let base = checkout; !ceilings.has(normalize(base)); base = path.dirname(base)) {
    const config = path.join(base, nativeConfig);
    const userRoot = userRoots.has(normalize(config));
    if (!gitAnchor && (await marker(path.join(base, ".git")))) {
      if (nearestGit === -1) nearestGit = candidates.length;
      if (!userRoot) gitAnchor = base;
    }
    candidates.push({ base, config, userRoot });
    if (path.dirname(base) === base) break;
  }
  for (const [index, { base, config, userRoot }] of candidates.entries()) {
    if (userRoot) continue;
    const agent = path.join(config, "agent");
    const foreignUserRoot =
      (nearestGit === -1 || index > nearestGit) &&
      (await marker(agent))?.isDirectory() &&
      normalize(agent) !== normalize(dirs.getAgentDir());
    if (!foreignUserRoot && (await marker(config))?.isDirectory())
      return registry(await projectConfig(base, config));
    const legacy = await legacyConfig(base);
    if (legacy) return registry(legacy);
  }
  return gitAnchor
    ? registry(await projectConfig(gitAnchor, path.join(gitAnchor, nativeConfig)))
    : null;
}

interface PluginScope {
  nodeModules: string;
  names: string[];
}

/** Conservative, read-only checks; never import user extensions during preflight. */
async function checkExistingBrief(
  dirs: HostDirs,
  checkout: string,
  pluginScopes: PluginScope[],
  installedPaths: string[],
): Promise<void> {
  const conflict = (file: string): never => {
    throw new Error(
      `Existing brief extension or command at ${file}; keep it and omit --with-brief, or remove its registration with OMP first. No templates are replaced`,
    );
  };
  const seen = new Map<string, boolean>();
  let inspected = 0;
  const indexNames = ["index.ts", "index.js", "index.mjs", "index.cjs"];
  async function inspect(file: string, scanChildren = true): Promise<void> {
    const info = await followStat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    const actual = await realpath(file);
    // A child package reached through a convention scan may later also be
    // configured as a root, with permission to scan its immediate children.
    const fullScan = !info.isDirectory() || scanChildren;
    const prior = seen.get(actual);
    if (prior || (prior !== undefined && !fullScan)) return;
    seen.set(actual, fullScan);
    if (++inspected > 500) throw new Error("Too many extension files to check safely for /brief");
    if (info.isDirectory()) {
      const manifest = await json(path.join(file, "package.json"));
      if (manifest?.name === BRIEF_NAME) conflict(file);
      if (/^brief(?:[.-]|$)/i.test(path.basename(file))) conflict(file);
      const omp = manifest?.omp ?? manifest?.pi;
      const entries =
        omp && typeof omp === "object" && !Array.isArray(omp)
          ? (omp as Mapping).extensions
          : undefined;
      const features =
        omp && typeof omp === "object" && !Array.isArray(omp)
          ? (omp as Mapping).features
          : undefined;
      if (features && typeof features === "object" && !Array.isArray(features)) {
        // Include disabled features too: later enabling one must not silently
        // replace another /brief command installed by this checkout.
        for (const feature of Object.values(features)) {
          const paths =
            feature && typeof feature === "object" && !Array.isArray(feature)
              ? (feature as Mapping).extensions
              : undefined;
          if (Array.isArray(paths))
            for (const entry of paths)
              if (typeof entry === "string") await inspect(path.resolve(file, entry));
        }
      }
      if (typeof entries === "string") {
        await inspect(path.resolve(file, entries));
      } else if (Array.isArray(entries) && entries.length > 0) {
        for (const entry of entries)
          if (typeof entry === "string") await inspect(path.resolve(file, entry));
      } else {
        // Native installed-plugin discovery uses an index before scanning
        // one level of files and child packages, including linked entries.
        for (const entry of indexNames) {
          const candidate = path.join(file, entry);
          const info = await followStat(candidate).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (info?.isFile()) {
            await inspect(candidate);
            return;
          }
        }
        if (scanChildren) {
          for (const entry of await readdir(file, { withFileTypes: true })) {
            const candidate = path.join(file, entry.name);
            if (
              entry.isDirectory() ||
              entry.isSymbolicLink() ||
              (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
            )
              await inspect(candidate, false);
          }
        }
      }
      return;
    }
    if (!info.isFile() || !/\.[cm]?[jt]sx?$/.test(file)) return;
    if (info.size > 1024 * 1024)
      throw new Error(`Extension source ${file} is too large to safely check for /brief`);
    if (/^brief\.[cm]?[jt]sx?$/i.test(path.basename(file))) conflict(file);
    const source = await readFile(file, "utf8");
    if (
      /registerCommand\s*\(\s*["'`]brief["'`]|\b(?:const|let|var)\s+COMMAND\s*=\s*["'`]brief["'`]/.test(
        source,
      )
    )
      conflict(file);
    // Follow only local source imports. Reading a dependency never executes it.
    for (const match of source.matchAll(/(?:from\s*|import\s*\()(["'])(\.[^"']+)\1/g)) {
      const imported = path.resolve(path.dirname(file), match[2]);
      for (const candidate of [imported, `${imported}.ts`, `${imported}.js`])
        if (await stat(candidate)) {
          await inspect(candidate);
          break;
        }
    }
  }
  for (const scope of pluginScopes) {
    for (const name of scope.names) {
      if (name === NAME || name === BRIEF_NAME) continue;
      if (/(?:^|[/-])brief(?:$|[.-])/i.test(name)) conflict(name);
      await inspect(path.join(scope.nodeModules, name));
    }
  }
  for (const file of installedPaths) await inspect(file);
  // OMP's native user/project extension directories and explicit configuration.
  // Checking both scopes conservatively also catches a disabled/manual install.
  for (const base of new Set([
    dirs.getAgentDir(),
    path.join(homedir(), ".pi", "agent"),
    path.join(checkout, ".omp"),
    path.join(checkout, ".pi"),
  ])) {
    const directory = path.join(base, "extensions");
    if (await stat(directory)) {
      for (const entry of await readdir(directory)) await inspect(path.join(directory, entry));
    }
    for (const configName of ["config.yml", "config.yaml", "settings.json"]) {
      const file = path.join(base, configName);
      if (!(await stat(file))) continue;
      let config: unknown;
      try {
        const contents = await readFile(file, "utf8");
        config = configName.endsWith("json") ? JSON.parse(contents) : Bun.YAML.parse(contents);
      } catch {
        throw new Error(`Cannot safely check extensions in ${file}; repair it before --with-brief`);
      }
      const extensions =
        config && typeof config === "object" && !Array.isArray(config)
          ? (config as Mapping).extensions
          : undefined;
      if (Array.isArray(extensions)) {
        for (const value of extensions) {
          if (typeof value !== "string") continue;
          const expanded = value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value;
          await inspect(path.resolve(checkout, expanded));
        }
      }
    }
    for (const entry of ["brief.md", "brief.ts", "brief.js"])
      if (await stat(path.join(base, "commands", entry)))
        conflict(path.join(base, "commands", entry));
  }
}

function checkHostRange(manifest: Mapping, packageName: string, hostVersion: string): void {
  const required = mapping(manifest.peerDependencies, `${packageName}: peerDependencies`)[
    "@oh-my-pi/pi-coding-agent"
  ];
  // The manifests declare a stable minimum. Bun treats unparseable ranges as wildcards.
  if (
    typeof required !== "string" ||
    !/^>=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(required) ||
    !Bun.semver.satisfies(required.slice(2), "*")
  ) {
    throw new Error(`${packageName}: invalid OMP peer range; expected >=major.minor.patch`);
  }
  if (!Bun.semver.satisfies(hostVersion, required)) {
    throw new Error(
      `Installed OMP ${hostVersion} does not satisfy ${packageName}'s peer range ${required}; run bun install --frozen-lockfile first`,
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (!["--dry-run", "--no-marketplace", "--with-brief", "--help"].includes(arg)) {
      throw new Error(`Unknown option ${arg}\n${help}`);
    }
  }
  if (args.includes("--help")) {
    console.log(help);
    return;
  }
  const dryRun = args.includes("--dry-run");
  const marketplace = !args.includes("--no-marketplace");
  const withBrief = args.includes("--with-brief");
  const checkout = await realpath(root);
  // Match OMP's bootstrap: select the profile before loading its .env files.
  // All path getters used below are read-only (unlike getMarketplacesRegistryPath,
  // which can copy a legacy registry just by being called).
  process.chdir(checkout);
  // Child CLI processes must replay the same one-pass dotenv bootstrap. Passing
  // env's mutations would make them read a second, unchecked config/agent .env.
  const launchEnv = { ...process.env };
  const dirs = await import("@oh-my-pi/pi-utils/dirs");
  dirs.setProfile(dirs.resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE));
  await loadEnvironment(dirs, checkout);
  const plugins = dirs.getPluginsDir();
  const lockPath = dirs.getPluginsLockfile();
  const link = path.join(dirs.getPluginsNodeModules(), NAME);
  const briefCheckout = path.join(checkout, "src", "brief");
  const briefLink = path.join(dirs.getPluginsNodeModules(), BRIEF_NAME);
  const registryPath = path.join(path.dirname(plugins), "marketplaces.json");
  const catalogCache = path.join(plugins, "cache", "marketplaces", NAME, "marketplace.json");
  // Do not let OMP's recursive destination replacement or cache writes traverse
  // an unexpected redirect inside its managed storage. A symlinked HOME/config
  // root itself is fine; OMP explicitly chose that root.
  for (const directory of [
    plugins,
    path.join(plugins, "node_modules"),
    ...(marketplace
      ? [
          path.join(plugins, "cache"),
          path.join(plugins, "cache", "marketplaces"),
          path.dirname(catalogCache),
        ]
      : []),
  ]) {
    const info = await stat(directory);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {
      throw new Error(
        `${directory}: expected an ordinary OMP storage directory; refusing to follow or replace it`,
      );
    }
  }
  const samePath = (a: string, b: string) => pathKey(dirs, a) === pathKey(dirs, b);

  const manifest = await json(path.join(checkout, "package.json"));
  if (manifest?.name !== NAME || typeof manifest.version !== "string") {
    throw new Error("This is not an omp-architect checkout");
  }
  const extension = mapping(manifest.omp, "package.json: omp");
  if (JSON.stringify(extension.extensions) !== JSON.stringify(["./index.ts"])) {
    throw new Error("Unexpected extension entries; review dev:install for this manifest");
  }
  await readFile(path.join(checkout, "index.ts"));
  const hostEntry = import.meta.resolve("@oh-my-pi/pi-coding-agent");
  const host = await json(fileURLToPath(new URL("../package.json", hostEntry)));
  if (typeof host?.version !== "string" || dirs.VERSION !== host.version) {
    throw new Error(
      "Installed OMP dependencies have mismatched versions; run bun install --frozen-lockfile first",
    );
  }
  checkHostRange(manifest, NAME, host.version);

  const lock = (await json(lockPath)) ?? {};
  // OMP normalizes this file down to plugins/settings. Reject unknown top-level
  // fields rather than letting that normalization silently discard user data.
  if (Object.keys(lock).some((key) => !["plugins", "settings"].includes(key))) {
    throw new Error(`${lockPath}: unsupported runtime registry fields; refusing to rewrite it`);
  }
  const states = objectField(lock, "plugins", lockPath);
  const settings = objectField(lock, "settings", lockPath);
  for (const [name, value] of Object.entries(states)) {
    const state = mapping(value, `${lockPath}: ${name}`);
    if (
      typeof state.version !== "string" ||
      typeof state.enabled !== "boolean" ||
      (state.enabledFeatures !== null &&
        (!Array.isArray(state.enabledFeatures) ||
          !state.enabledFeatures.every((feature) => typeof feature === "string")))
    ) {
      throw new Error(`${lockPath}: invalid plugin state for ${name}`);
    }
  }
  for (const [name, value] of Object.entries(settings)) mapping(value, `${lockPath}: ${name}`);
  const packagePath = dirs.getPluginsPackageJson();
  const dependencies = objectField((await json(packagePath)) ?? {}, "dependencies", packagePath);
  if (Object.values(dependencies).some((value) => typeof value !== "string")) {
    throw new Error(`${packagePath}: invalid dependencies`);
  }
  if (Object.hasOwn(dependencies, NAME)) {
    throw new Error(`${NAME} is installed as a package; uninstall it with OMP before linking`);
  }
  if (withBrief && Object.hasOwn(dependencies, BRIEF_NAME)) {
    throw new Error(
      `${BRIEF_NAME} is installed as a package; uninstall it with OMP before linking`,
    );
  }

  // List output omits broken installs and marketplace entries use a different
  // shape. Inspect the registries themselves, including the active project scope.
  const projectRegistry = await projectRegistryPath(dirs, checkout);
  const pluginScopes: PluginScope[] = [];
  if (withBrief) {
    pluginScopes.push({
      nodeModules: dirs.getPluginsNodeModules(),
      names: [...new Set([...Object.keys(states), ...Object.keys(dependencies)])],
    });
  }
  if (projectRegistry && !samePath(path.dirname(projectRegistry), plugins)) {
    const projectPlugins = path.dirname(projectRegistry);
    // Native discovery enumerates dependencies and linked runtime state in
    // both package prefixes. Project packages can shadow an otherwise valid link.
    const packageFile = path.join(projectPlugins, "package.json");
    const lockFile = path.join(projectPlugins, "omp-plugins.lock.json");
    const projectDeps = objectField((await json(packageFile)) ?? {}, "dependencies", packageFile);
    const projectStates = objectField((await json(lockFile)) ?? {}, "plugins", lockFile);
    const names = [...new Set([...Object.keys(projectDeps), ...Object.keys(projectStates)])];
    for (const name of names) {
      if (name === NAME || (withBrief && name === BRIEF_NAME))
        throw new Error(
          `${name} is already registered in the project plugin directory ${projectPlugins}; that scope takes precedence over a development link`,
        );
    }
    if (withBrief)
      pluginScopes.push({ nodeModules: path.join(projectPlugins, "node_modules"), names });
  }
  const installedPaths: string[] = [];
  for (const file of new Set([
    path.join(plugins, "installed_plugins.json"),
    ...(projectRegistry ? [projectRegistry] : []),
  ])) {
    const registry = await json(file);
    if (!registry) continue;
    if (typeof registry.version !== "number" || registry.plugins === undefined) {
      throw new Error(`${file}: invalid installed plugin registry`);
    }
    const installed = mapping(registry.plugins, file);
    for (const [id, entries] of Object.entries(installed)) {
      if (!Array.isArray(entries)) throw new Error(`${file}: invalid entries for ${id}`);
      for (const entry of entries) {
        const record = mapping(entry, `${file}: ${id}`);
        if (typeof record.installPath !== "string") {
          throw new Error(`${file}: missing installPath for ${id}`);
        }
        if (withBrief) installedPaths.push(record.installPath);
      }
      if (id.split("@")[0].toLowerCase() === NAME && entries.length) {
        throw new Error(`${NAME} is installed from marketplace ${id}; uninstall it with OMP first`);
      }
      if (withBrief && id.split("@")[0].toLowerCase() === BRIEF_NAME && entries.length) {
        throw new Error(
          `${BRIEF_NAME} is installed from marketplace ${id}; uninstall it with OMP first`,
        );
      }
    }
  }

  const existing = await stat(link);
  const linkedHere = existing?.isSymbolicLink() && samePath(link, checkout);
  if (existing && !linkedHere) {
    throw new Error(
      `${link} already exists and is not a link to this checkout; refusing to replace it`,
    );
  }
  const registered = Object.hasOwn(states, NAME);
  if (registered && !linkedHere) {
    throw new Error(
      `${NAME} has a stale registration in ${lockPath}; repair or uninstall it with OMP first`,
    );
  }
  const linkNeeded = !linkedHere || !registered;

  let briefLinkNeeded = false;
  if (withBrief) {
    const briefManifest = await json(path.join(briefCheckout, "package.json"));
    if (
      briefManifest?.name !== BRIEF_NAME ||
      briefManifest.version !== manifest.version ||
      JSON.stringify(mapping(briefManifest.omp, "brief package omp").extensions) !==
        JSON.stringify(["./extension.ts"])
    )
      throw new Error("Unexpected optional brief package; review dev:install for this manifest");
    checkHostRange(briefManifest, BRIEF_NAME, host.version);
    await readFile(path.join(briefCheckout, "extension.ts"));
    const previous = await stat(briefLink);
    const ours = previous?.isSymbolicLink() && samePath(briefLink, briefCheckout);
    if (previous && !ours)
      throw new Error(
        `${briefLink} already exists and is not a link to this checkout; refusing to replace it`,
      );
    const known = Object.hasOwn(states, BRIEF_NAME);
    if (known && !ours)
      throw new Error(
        `${BRIEF_NAME} has a stale registration in ${lockPath}; repair or uninstall it with OMP first`,
      );
    await checkExistingBrief(dirs, checkout, pluginScopes, installedPaths);
    briefLinkNeeded = !ours || !known;
  }

  let catalogNeeded = false;
  let catalogUpdate = false;
  let expectedCatalog: unknown;
  if (marketplace) {
    const catalog = await json(path.join(checkout, ".omp-plugin", "marketplace.json"));
    if (
      catalog?.name !== NAME ||
      !Array.isArray(catalog.plugins) ||
      catalog.plugins.length !== 1 ||
      mapping(catalog.plugins[0], "catalog plugin").name !== NAME ||
      mapping(catalog.plugins[0], "catalog plugin").version !== manifest.version
    ) {
      throw new Error("Marketplace catalog does not match package.json");
    }
    const owner = mapping(catalog.owner, "catalog owner");
    const source = mapping(mapping(catalog.plugins[0], "catalog plugin").source, "catalog source");
    if (
      typeof owner.name !== "string" ||
      !owner.name ||
      source.source !== "github" ||
      source.repo !== "pashifika/omp-architect"
    ) {
      throw new Error("Marketplace must describe this repository's GitHub plugin source");
    }
    // Native catalog parsing warns to disk and skips invalid entries. Validate
    // this package's one known entry without invoking it during a dry run.
    expectedCatalog = catalog;
    const legacy = path.join(dirs.getConfigRootDir(), "marketplaces.json");
    if (!samePath(legacy, registryPath) && !(await stat(registryPath)) && (await stat(legacy))) {
      throw new Error(
        "OMP has an unmigrated marketplace registry; run `omp plugin marketplace list` first, then retry",
      );
    }
    if (await stat(`${registryPath}.tmp`)) {
      throw new Error(
        `${registryPath}.tmp already exists; resolve the pending OMP write before installing`,
      );
    }
    const registry = await json(registryPath);
    if (registry && (registry.version !== 1 || !Array.isArray(registry.marketplaces))) {
      throw new Error(`${registryPath}: invalid marketplace registry`);
    }
    const entries = (registry?.marketplaces ?? []) as unknown[];
    let ownCatalog = false;
    for (const value of entries) {
      const entry = mapping(value, registryPath);
      if (
        typeof entry.name !== "string" ||
        typeof entry.sourceUri !== "string" ||
        typeof entry.catalogPath !== "string" ||
        !["local", "github", "git", "url"].includes(String(entry.sourceType))
      ) {
        throw new Error(`${registryPath}: invalid marketplace entry`);
      }
      if (entry.name.toLowerCase() !== NAME) continue;
      if (
        ownCatalog ||
        entry.name !== NAME ||
        entry.sourceType !== "local" ||
        !samePath(entry.sourceUri, checkout)
      ) {
        throw new Error(
          `Marketplace ${NAME} already belongs to another source; keep it or remove it with OMP first`,
        );
      }
      if (
        !samePath(entry.catalogPath, catalogCache) ||
        (await stat(entry.catalogPath))?.isSymbolicLink()
      ) {
        throw new Error(
          `Marketplace ${NAME} cache is outside its expected location; refusing to write it`,
        );
      }
      const cached = await json(entry.catalogPath);
      if (cached?.name !== NAME) {
        throw new Error(
          `Marketplace ${NAME} has a missing/invalid cache; run omp plugin marketplace update ${NAME}`,
        );
      }
      catalogUpdate = !isDeepStrictEqual(cached, expectedCatalog);
      ownCatalog = true;
    }
    catalogNeeded = !ownCatalog;
    if (catalogNeeded && (await stat(path.dirname(catalogCache)))) {
      throw new Error(
        `${path.dirname(catalogCache)} exists without an owned catalog registration; refusing to overwrite it`,
      );
    }
  }

  console.log(`Development install: ${NAME}\n  checkout: ${checkout}\n  plugins: ${plugins}`);
  console.log(`  catalog: ${marketplace ? registryPath : "skipped (--no-marketplace)"}`);
  console.log(
    `  standalone /brief: ${withBrief ? "opt-in; templates stay external" : "skipped (use --with-brief)"}`,
  );
  console.log(
    "  build: not needed (OMP loads TypeScript)\n  MCP: not applicable (no server in this package)",
  );
  // Run the host installed in this checkout, not whichever unrelated omp happens to
  // be on PATH. Argument vectors and fileURLToPath support spaces/Unicode/Windows.
  const cli = fileURLToPath(new URL("../dist/cli.js", hostEntry));
  const run = (args: string[]) => {
    console.log(
      `  ${dryRun ? "would run" : "running"}: omp --profile ${JSON.stringify(dirs.getActiveProfile() ?? "default")} plugin ${args.map((arg) => JSON.stringify(arg)).join(" ")}`,
    );
    if (dryRun) return;
    const result = spawnSync(
      process.execPath,
      ["--no-env-file", cli, "--profile", dirs.getActiveProfile() ?? "default", "plugin", ...args],
      {
        cwd: checkout,
        env: launchEnv,
        encoding: "utf8",
        shell: false,
        timeout: 120_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `OMP ${args[0]} failed (${result.error?.message ?? result.status}); rerun after fixing the cause\n${result.stderr}`,
      );
    }
    if (result.stdout.trim()) console.log(result.stdout.trim());
  };
  if (linkNeeded) run(["link", checkout]);
  else
    console.log("  checkout already linked; keeping enabled state, feature selection and settings");
  if (briefLinkNeeded) run(["link", briefCheckout]);
  else if (withBrief)
    console.log(
      "  optional brief already linked; keeping enabled state, feature selection and settings",
    );
  if (catalogNeeded) run(["marketplace", "add", checkout]);
  else if (catalogUpdate) run(["marketplace", "update", NAME]);
  else if (marketplace) console.log("  checkout catalog already registered and current");
  if (!dryRun) {
    if (!(await stat(link))?.isSymbolicLink() || !samePath(link, checkout)) {
      throw new Error("OMP reported success but the checkout link could not be verified");
    }
    const written = objectField((await json(lockPath)) ?? {}, "plugins", lockPath);
    if (!Object.hasOwn(written, NAME))
      throw new Error("OMP reported success but registration is missing");
    if (
      withBrief &&
      (!(await stat(briefLink))?.isSymbolicLink() ||
        !samePath(briefLink, briefCheckout) ||
        !Object.hasOwn(written, BRIEF_NAME))
    )
      throw new Error(
        "OMP reported success but the optional brief link/registration could not be verified",
      );
    if (marketplace) {
      const registry = await json(registryPath);
      if (
        !Array.isArray(registry?.marketplaces) ||
        !registry.marketplaces.some(
          (entry: Mapping) =>
            entry.name === NAME &&
            entry.sourceType === "local" &&
            typeof entry.sourceUri === "string" &&
            samePath(entry.sourceUri, checkout),
        )
      ) {
        throw new Error("OMP reported success but the catalog registration could not be verified");
      }
      if (!isDeepStrictEqual(await json(catalogCache), expectedCatalog)) {
        throw new Error("OMP reported success but the cached catalog does not match this checkout");
      }
    }
  }
  console.log(
    dryRun
      ? "Dry run complete; no installation changes made."
      : "Verified. Restart OMP; configure your model roles separately (see README).",
  );
}

// CLI entry point only. Bun's import.meta.main compares path spellings, which
// need not agree for a Windows checkout under a short-name temp directory.
try {
  await main();
} catch (error) {
  console.error(`dev-install: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
