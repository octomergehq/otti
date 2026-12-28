#!/usr/bin/env bun
/**
 * Builds each working package's `dist/` as its npm release builds it: every
 * module under `src/` compiled file by file (ES modules, and CommonJS too but
 * for the worker and the browser, which run on Bun), its type declarations,
 * and each package's extras: the worker's bundled copy of the CLI and its PTY
 * host, and the bins' shebangs. Third-party packages stay imports, resolved
 * from this workspace; a release carries them in its packages.
 *
 *   bun scripts/build.ts [--version <semver>] [<package>...]
 *
 * Without --version the worker and the browser report the version
 * `development`, which keeps their automatic updates off, so a server's
 * release never replaces what you built. The CLI and the macOS VM command,
 * which don't update themselves, report their package.json's version, as they
 * do when run from source, and so does the copy of the CLI the worker bundles
 * for its agents: a server accepts changes only from a CLI whose version names
 * a release it supports. --version stamps a version into the build, which the
 * worker, the browser and the CLI report, as a release does. Packages are
 * named by their folder (`r5dctl`, `r5d-worker`, …); none builds them all.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { build, type Plugin } from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
/** The working packages in build order: the others' declarations read @ricsam/r5d-api's. */
const ORDER = ["r5d-api", "r5dctl", "r5d-worker", "r5d-browser", "r5d-macos-vm"] as const;
/** ES modules only: they run on Bun. */
const ESM_ONLY = new Set<string>(["r5d-worker", "r5d-browser"]);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

type Manifest = { name: string; version: string; bin?: Record<string, string> };

function run(command: string[]): void {
  const result = Bun.spawnSync(command, { cwd: ROOT, stdio: ["inherit", "inherit", "inherit"] });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed with exit code ${result.exitCode}`);
}

/** Every module under the package's `src`: built file by file, a module that isn't built would be missing. */
function sourceModules(packageDir: string): string[] {
  return fs.readdirSync(path.join(packageDir, "src"), { recursive: true }).map(String)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts")).sort();
}

/** Relative imports name the built file's extension, which Node needs: `./cli` becomes `./cli.mjs`. */
function relativeExtension(extension: "mjs" | "cjs"): Plugin {
  return {
    name: `relative-extension-${extension}`,
    setup(buildApi) {
      buildApi.onLoad({ filter: /\.tsx?$/ }, (args) => {
        let contents = fs.readFileSync(args.path, "utf-8");
        contents = contents.replace(/((?:im|ex)port\s[\w{}/*\s,\n]+from\s['"](?:\.\.?\/)+[^'"]+?)(?:\.tsx?)?(?=['"])/gm, `$1.${extension}`);
        contents = contents.replace(/(import\(['"](?:\.\.?\/)+[^'"]+?)(?:\.tsx?)?(?=['"])/gm, `$1.${extension}`);
        return { contents, loader: args.path.endsWith(".tsx") ? "tsx" : "ts" };
      });
    },
  };
}

function ensureShebang(file: string, shebang = "#!/usr/bin/env node"): void {
  if (!fs.existsSync(file)) throw new Error(`Expected ${path.relative(ROOT, file)}, which was not built`);
  const current = fs.readFileSync(file, "utf-8");
  if (!current.startsWith(shebang)) fs.writeFileSync(file, `${shebang}\n${current}`, "utf-8");
  fs.chmodSync(file, 0o755);
}

/** The CLI's version in its package.json, which it reports when no version is stamped. */
function cliPackageVersion(): string {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "packages", "r5dctl", "package.json"), "utf-8")) as Manifest;
  if (!SEMVER.test(manifest.version)) throw new Error(`packages/r5dctl/package.json's version ${manifest.version} is not a semantic version`);
  return manifest.version;
}

async function buildPackage(id: string, stampedVersion: string | undefined): Promise<void> {
  const packageDir = path.join(ROOT, "packages", id);
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf-8")) as Manifest;
  const distDir = path.join(packageDir, "dist");
  fs.rmSync(distDir, { recursive: true, force: true });
  process.stdout.write(`Building ${manifest.name}\n`);

  const entryPoints = sourceModules(packageDir).map((file) => path.join(packageDir, "src", file));
  const define: Record<string, string> = stampedVersion ? { __R5D_PACKAGE_VERSION__: JSON.stringify(stampedVersion) } : {};
  const common = { entryPoints, platform: "node", target: "node18", define, bundle: false, packages: "external", sourcemap: false, logLevel: "silent" } as const;
  await build({ ...common, outdir: path.join(distDir, "mjs"), format: "esm", outExtension: { ".js": ".mjs" }, plugins: [relativeExtension("mjs")] });
  if (!ESM_ONLY.has(id)) {
    await build({ ...common, outdir: path.join(distDir, "cjs"), format: "cjs", outExtension: { ".js": ".cjs" }, plugins: [relativeExtension("cjs")] });
  }

  if (id === "r5dctl") {
    // The CommonJS launcher requires its CLI by the built file's name.
    const launcher = path.join(distDir, "cjs", "main.cjs");
    fs.writeFileSync(launcher, fs.readFileSync(launcher, "utf-8").replace('require("./cli")', 'require("./cli.cjs")'), "utf-8");
  }
  if (id === "r5d-worker") {
    // The worker carries the CLI its agents run, bundled into one file. Without --version it reports the CLI's own
    // version, as the CLI's package does: the bundle has no package.json of the CLI's to read it from, and a CLI whose
    // version names no release can't make changes on a server.
    const internalCli = path.join(distDir, "mjs", "internal-r5dctl.cjs");
    const cliVersion = stampedVersion ?? cliPackageVersion();
    await build({
      entryPoints: [path.join(ROOT, "packages", "r5dctl", "src", "main.ts")], outfile: internalCli,
      platform: "node", target: "node18", format: "cjs", define: { __R5D_PACKAGE_VERSION__: JSON.stringify(cliVersion) },
      bundle: true, sourcemap: false, logLevel: "silent",
    });
    ensureShebang(internalCli);
    // The PTY host is started as a Node child process, not imported.
    const ptyHost = path.join(distDir, "mjs", "runtime", "pty-host.mjs");
    fs.mkdirSync(path.dirname(ptyHost), { recursive: true });
    fs.copyFileSync(path.join(packageDir, "src", "runtime", "pty-host.mjs"), ptyHost);
  }
  for (const bin of Object.values(manifest.bin ?? {})) ensureShebang(path.join(packageDir, bin));

  run([process.execPath, "x", "tsc", "--project", path.join(packageDir, "tsconfig.build.json"), "--pretty", "false"]);
  if (!fs.existsSync(path.join(distDir, "types"))) throw new Error(`tsc wrote no declarations to packages/${id}/dist/types`);

  for (const [folder, type] of [["cjs", "commonjs"], ["mjs", "module"]] as const) {
    fs.mkdirSync(path.join(distDir, folder), { recursive: true });
    fs.writeFileSync(path.join(distDir, folder, "package.json"), `${JSON.stringify({ name: manifest.name, version: stampedVersion ?? manifest.version, type }, null, 2)}\n`, "utf-8");
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { version: { type: "string" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    process.stdout.write("Usage: bun scripts/build.ts [--version <semver>] [<package>...]\n");
    return;
  }
  if (values.version !== undefined && !SEMVER.test(values.version)) throw new Error(`--version ${values.version} is not a semantic version`);
  const present = ORDER.filter((id) => fs.existsSync(path.join(ROOT, "packages", id, "package.json")));
  const unknown = positionals.filter((id) => !present.includes(id as (typeof ORDER)[number]));
  if (unknown.length) throw new Error(`Unknown package ${unknown.join(", ")}; expected ${present.join(", ")}`);
  const requested = positionals.length ? present.filter((id) => positionals.includes(id)) : present;
  // The others' declarations read @ricsam/r5d-api's.
  const selected = requested.some((id) => id !== "r5d-api") && present.includes("r5d-api") && !requested.includes("r5d-api") ? ["r5d-api", ...requested] : requested;
  for (const id of selected) await buildPackage(id, values.version);
  process.stdout.write(`Built ${selected.join(", ")}${values.version ? ` at ${values.version}` : " without a version (the worker and the browser report development, the CLI and the macOS VM command their package.json's)"}\n`);
}

main().catch((error) => {
  process.stderr.write(`build: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
