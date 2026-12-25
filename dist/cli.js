var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { defaultWorkflowsDir, renderWorkflowFile, resolveDispatcherEntry } from "./render.js";
import { validatePoolConfig } from "./workflows.js";
const usage = `Usage:
  issue-pool workflow render  [--config <file>] [--project <dir>] [--dispatcher <dist/index.js>]
  issue-pool workflow install [--config <file>] [--project <dir>] [--dispatcher <dist/index.js>]
                              [--dir <workflows dir>] [--no-check]

render   prints the T3 Code workflow file for a pool config.
install  checks it loads under Node and writes <dir>/<workflow.name>.ts
         (default dir: $T3CODE_WORKFLOWS, else $T3CODE_HOME/workflows, else ~/.t3/workflows).

--config      pool config (default: <project>/issue-pool.config.ts)
--project     project folder the workers run in (default: the config's folder, or the cwd)
--dispatcher  Node entry of issue-pool-dispatcher (default: the project's node_modules copy)
`;
const defaultIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    cwd: process.cwd(),
    env: process.env,
};
export async function loadConfig(configPath) {
    const module = (await import(__rewriteRelativeImportExtension(pathToFileURL(configPath).href)));
    const config = module.default;
    if (config === undefined || typeof config !== "object") {
        throw new Error(`${configPath} must default-export definePool({...})`);
    }
    validatePoolConfig(config);
    return config;
}
/** Runs the Node loader check on a rendered workflow file. */
export function checkWithNode(file) {
    const loader = fileURLToPath(new URL("../dist/check-loader.js", import.meta.url));
    return new Promise((done) => {
        execFile("node", [loader, file], { timeout: 60_000 }, (error, stdout, stderr) => {
            done({ ok: error === null, output: `${stdout}${stderr}`.trim() });
        });
    });
}
export async function runCli(argv, io = defaultIo) {
    const [group, command, ...rest] = argv;
    if (group !== "workflow" || (command !== "render" && command !== "install")) {
        io.stderr(usage);
        return group === undefined || group === "help" || group === "--help" ? 0 : 2;
    }
    let values;
    try {
        ({ values } = parseArgs({
            args: [...rest],
            options: {
                config: { type: "string" },
                project: { type: "string" },
                dispatcher: { type: "string" },
                dir: { type: "string" },
                "no-check": { type: "boolean" },
            },
            strict: true,
            allowPositionals: false,
        }));
    }
    catch (cause) {
        io.stderr(`${cause instanceof Error ? cause.message : String(cause)}\n${usage}`);
        return 2;
    }
    const configPath = values.config !== undefined
        ? resolve(io.cwd, values.config)
        : join(resolve(io.cwd, values.project ?? "."), "issue-pool.config.ts");
    const projectRoot = resolve(io.cwd, values.project ?? dirname(configPath));
    try {
        const config = await loadConfig(configPath);
        const dispatcherEntry = values.dispatcher !== undefined
            ? resolve(io.cwd, values.dispatcher)
            : resolveDispatcherEntry(dirname(configPath));
        const text = renderWorkflowFile({ configPath, projectRoot, dispatcherEntry });
        if (command === "render") {
            io.stdout(text);
            return 0;
        }
        const dir = resolve(io.cwd, values.dir ?? defaultWorkflowsDir(io.env));
        const target = join(dir, `${config.workflow.name}.ts`);
        if (values["no-check"] !== true) {
            const scratch = await mkdtemp(join(tmpdir(), "issue-pool-check-"));
            try {
                const libDir = join(dir, "lib");
                if (existsSync(libDir))
                    await symlink(libDir, join(scratch, "lib"));
                const candidate = join(scratch, `${config.workflow.name}.ts`);
                await writeFile(candidate, text);
                const checked = await checkWithNode(candidate);
                if (!checked.ok) {
                    io.stderr(`Workflow file failed the Node loader check; nothing was installed.\n${checked.output}\n`);
                    return 1;
                }
            }
            finally {
                await rm(scratch, { recursive: true, force: true });
            }
        }
        await mkdir(dir, { recursive: true });
        // Dotfiles are ignored by T3's loader, so the rename is the only visible change.
        const staging = join(dir, `.${config.workflow.name}.ts.tmp`);
        await writeFile(staging, text, { mode: 0o644 });
        await rename(staging, target);
        io.stdout(`Installed ${target}\n`);
        return 0;
    }
    catch (cause) {
        io.stderr(`${cause instanceof Error ? cause.message : String(cause)}\n`);
        return 1;
    }
}
export async function main() {
    process.exitCode = await runCli(process.argv.slice(2));
}
