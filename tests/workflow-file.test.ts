/**
 * End-to-end check of the generated `~/.t3/workflows/<name>.ts`: rendered
 * against a fixture project that installs this package under node_modules
 * (as consumers do), then loaded by plain Node with type stripping and
 * stand-in T3 globals backed by the real `effect` package.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { runCli } from "../src/cli.ts";
import { renderWorkflowFile, resolveDispatcherEntry } from "../src/render.ts";

const run = promisify(execFile);
const repo = join(import.meta.dir, "..");
const loader = join(repo, "dist", "check-loader.js");
let root: string;
let project: string;

const fixtureConfig = `import { definePool, githubActionsCollector, posthogCollector, vercelCollector } from "issue-pool-dispatcher";
import { helper } from "./helper.ts";

export default definePool({
  repo: "acme/app",
  expectedRepoId: 1,
  trustedAuthors: [1, 2],
  labels: ["issue-pool", "planned", "approval-needed"],
  priorityLabels: ["dependency-security"],
  envFile: "/nonexistent/issue-pool.env",
  extraPath: ["%h/.npm-global/bin"],
  workflow: { name: "fixture-pool", version: 8 },
  intake: {
    maxIssuesPerPass: 3,
    poolLabel: "issue-pool",
    collectors: [
      posthogCollector({ host: "https://eu.posthog.com", projectId: "1", serviceNames: ["web"] }),
      vercelCollector({ fetchScript: "/bin/true", directory: "apps/web" }),
      githubActionsCollector({
        name: "nightly",
        workflow: "e2e.yml",
        jobName: "test",
        annotationTitle: "Case failed",
        parseAnnotation: ({ message }) => ({ key: helper(message), title: message, evidence: message }),
      }),
    ],
  },
  approval: {
    humanName: "Filip",
    model: { instanceId: "codex", model: "gpt-6.3-astra" },
    brief: ({ issue }) => \`Decide #\${issue}\`,
  },
  worker: {
    title: ({ issue }) => \`Fixture #\${issue}\`,
    model: { instanceId: "codex", model: "gpt-6.3-astra" },
    brief: ({ url }) => \`Fix \${url}\`,
  },
  admission: { maxWorkers: 2 },
});
`;

async function check(file: string) {
  try {
    const { stdout } = await run("node", [loader, file], { cwd: root });
    return JSON.parse(stdout);
  } catch (error) {
    return JSON.parse((error as { stdout: string }).stdout);
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "issue-pool-workflow-file-"));
  project = join(root, "project");
  const installed = join(project, "node_modules", "issue-pool-dispatcher");
  await mkdir(installed, { recursive: true });
  // A real copy of the published files (not a symlink): Bun loads src/ through the "bun" export
  // condition, while Node refuses to strip types under node_modules and must load dist/.
  await cp(join(repo, "package.json"), join(installed, "package.json"));
  await cp(join(repo, "dist"), join(installed, "dist"), { recursive: true });
  await cp(join(repo, "src"), join(installed, "src"), { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(project, "helper.ts"), "export const helper = (text: string): string => `k:${text}`;\n");
  await writeFile(join(project, "issue-pool.config.ts"), fixtureConfig);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("dist", () => {
  test("is built from the current sources", async () => {
    const out = join(root, "dist-check");
    await run(join(repo, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json", "--outDir", out], { cwd: repo });
    const list = async (dir: string): Promise<string[]> =>
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .sort();
    const files = await list(out);
    expect(files).toEqual(await list(join(repo, "dist")));
    for (const file of files) {
      expect({ file, text: await readFile(join(repo, "dist", file), "utf8") }).toEqual({
        file,
        text: await readFile(join(out, file), "utf8"),
      });
    }
  }, 60_000);

  test("no runtime module imports effect or bun", async () => {
    for (const dir of ["src", "dist"]) {
      const files = (await readdir(join(repo, dir), { recursive: true })).filter((f) => /\.(ts|js)$/.test(f));
      for (const file of files) {
        if (file.startsWith("check-loader.")) continue; // the harness provides real effect globals on purpose
        const text = await readFile(join(repo, dir, file), "utf8");
        expect({ file, hit: /from\s+["'](?:effect|bun:)|import\(\s*["'](?:effect|bun:)|Bun\.spawn/.exec(text)?.[0] })
          .toEqual({ file, hit: undefined });
      }
    }
  });
});

describe("rendered workflow file", () => {
  test("resolves the project's installed dist entry", () => {
    expect(resolveDispatcherEntry(project)).toBe(join(project, "node_modules", "issue-pool-dispatcher", "dist", "index.js"));
  });

  test("loads under plain Node with zero effect imports and registers all three workflows", async () => {
    const text = renderWorkflowFile({
      configPath: join(project, "issue-pool.config.ts"),
      dispatcherEntry: resolveDispatcherEntry(project),
    });
    expect(text).not.toMatch(/from\s+["']effect/);
    expect(text).toContain(`projectRoot: ${JSON.stringify(project)}`);
    expect(text).toContain('import { limitedAgent } from "./lib/agent-limits-v1.ts";');
    const file = join(root, "workflows", "fixture-pool.ts");
    await mkdir(join(root, "workflows", "lib"), { recursive: true });
    await writeFile(join(root, "workflows", "lib", "agent-limits-v1.ts"), "export function limitedAgent() { return { try() {} }; }\n");
    await writeFile(file, text);
    const report = await check(file);
    expect(report).toEqual({
      ok: true,
      mode: "effect",
      forbiddenImports: [],
      workflows: [
        { name: "fixture-pool-worker", version: 8, triggers: 0, asks: ["recovery", "worker-decision"] },
        { name: "fixture-pool-approval", version: 8, triggers: 0, asks: ["approval", "approval-recovery"] },
        { name: "fixture-pool-intake", version: 8, triggers: 1, concurrency: 1 },
      ],
    });
  });

  test("the loader check catches effect imports and load errors", async () => {
    const bad = join(root, "bad.ts");
    await writeFile(bad, `import { Effect } from "effect";\nT3.workflow("x", { version: 1, payload: Schema.String }, () => Effect.void);\n`);
    const report = await check(bad);
    expect(report.ok).toBe(false);
    expect(report.forbiddenImports[0]).toStartWith("effect (from file://");

    const enumFile = join(root, "enum.ts");
    await writeFile(enumFile, "enum Color { Red }\nexport default Color;\n");
    const broken = await check(enumFile);
    expect(broken.ok).toBe(false);
    expect(broken.error).toContain("TypeScript");
  });
});

describe("consumer typecheck", () => {
  test("a consumer project typechecks its config against the published declarations", async () => {
    await writeFile(
      join(project, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          typeRoots: [join(repo, "node_modules", "@types")],
          types: ["node"],
        },
        files: ["issue-pool.config.ts"],
      }),
    );
    const tsc = join(repo, "node_modules", ".bin", "tsc");
    await run(tsc, ["-p", "."], { cwd: project });
    await writeFile(join(project, "typo.config.ts"), fixtureConfig.replace("({ url }) => `Fix ${url}`", "({ nope }) => nope"));
    const typo = await run(tsc, ["--noEmit", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--strict",
      "--allowImportingTsExtensions", "--typeRoots", join(repo, "node_modules", "@types"), "--types", "node",
      "typo.config.ts"], { cwd: project }).catch((error: { stdout: string }) => error);
    expect(typo.stdout).toContain("Property 'nope' does not exist on type 'WorkerBriefContext'");
  }, 60_000);
});

describe("CLI", () => {
  const io = (out: string[], err: string[]) => ({
    stdout: (t: string) => void out.push(t),
    stderr: (t: string) => void err.push(t),
    cwd: project,
    env: {},
  });

  test("workflow render prints the file and workflow install writes it after the Node check", async () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(await runCli(["workflow", "render"], io(out, err))).toBe(0);
    expect(out.join("")).toBe(
      renderWorkflowFile({
        configPath: join(project, "issue-pool.config.ts"),
        dispatcherEntry: resolveDispatcherEntry(project),
      }),
    );
    const dir = join(root, "installed");
    await mkdir(join(dir, "lib"), { recursive: true });
    await writeFile(join(dir, "lib", "agent-limits-v1.ts"), "export function limitedAgent() { return { try() {} }; }\n");
    expect(await runCli(["workflow", "install", "--dir", dir], io(out, err))).toBe(0);
    expect(err).toEqual([]);
    expect(await readFile(join(dir, "fixture-pool.ts"), "utf8")).toBe(out[0] as string);
    expect((await readdir(dir)).sort()).toEqual(["fixture-pool.ts", "lib"]);
  }, 30_000);

  test("install refuses a config Node cannot load and writes nothing", async () => {
    const broken = join(project, "broken.config.ts");
    // Bun resolves extensionless relative imports; Node's ESM loader does not.
    await writeFile(broken, fixtureConfig.replace('"./helper.ts"', '"./helper"'));
    const out: string[] = [];
    const err: string[] = [];
    const dir = join(root, "refused");
    expect(await runCli(["workflow", "install", "--config", broken, "--dir", dir], io(out, err))).toBe(1);
    expect(err.join("")).toContain("failed the Node loader check");
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  }, 30_000);

  test("usage errors", async () => {
    const err: string[] = [];
    expect(await runCli(["run"], io([], err))).toBe(2);
    expect(err.join("")).toContain("issue-pool workflow install");
    expect(await runCli(["workflow", "render", "--bogus"], io([], []))).toBe(2);
  });
});
