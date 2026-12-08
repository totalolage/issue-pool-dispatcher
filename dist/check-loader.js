var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
/**
 * Loads a T3 workflow file under plain Node (type stripping) with stand-in
 * T3 globals, the way T3 Code's loader does, and reports what it registered.
 *
 *   node dist/check-loader.js <workflow-file.ts>
 *
 * Fails when the file or anything it imports resolves `effect` or `bun:*`,
 * when loading throws, or when a `(name, version)` pair repeats. Uses the
 * real `effect` package for the injected `Effect`/`Schema`/... globals when
 * it is resolvable from this module (so schemas are really built), and inert
 * stubs otherwise. Prints one JSON line.
 */
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
/** Callable stand-in: every property and call yields another stub. */
function stub(label) {
    const target = function () { };
    return new Proxy(target, {
        get: (_target, property) => {
            if (property === Symbol.toPrimitive)
                return () => label;
            if (property === "then")
                return undefined;
            return stub(`${label}.${String(property)}`);
        },
        apply: () => stub(`${label}()`),
    });
}
function isForbidden(specifier) {
    return specifier === "effect" || specifier.startsWith("effect/") || specifier.startsWith("bun:") || specifier === "bun";
}
export async function checkWorkflowFile(file) {
    let realEffect = null;
    try {
        realEffect = (await import("effect"));
    }
    catch {
        realEffect = null;
    }
    const forbiddenImports = [];
    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            if (isForbidden(specifier))
                forbiddenImports.push(`${specifier} (from ${context.parentURL ?? "?"})`);
            return nextResolve(specifier, context);
        },
    });
    const workflows = [];
    const seen = new Set();
    const handle = (name) => ({ name });
    const Schema = (realEffect?.["Schema"] ?? stub("Schema"));
    const T3 = new Proxy({
        workflow: (name, options, body) => {
            if (typeof name !== "string" || name === "")
                throw new Error("workflow name must be a non-empty string");
            if (typeof options !== "object" || options === null)
                throw new Error(`${name}: options required`);
            if (!Number.isSafeInteger(options["version"]))
                throw new Error(`${name}: version must be an integer`);
            if (options["payload"] === undefined)
                throw new Error(`${name}: payload schema required`);
            if (typeof body !== "function")
                throw new Error(`${name}: body must be a function`);
            const id = `${name}@${String(options["version"])}`;
            if (seen.has(id))
                throw new Error(`${id} is defined twice`);
            seen.add(id);
            const triggers = options["triggers"];
            const asks = options["asks"];
            workflows.push({
                name,
                version: options["version"],
                triggers: Array.isArray(triggers) ? triggers.length : 0,
                ...(options["concurrency"] === undefined ? {} : { concurrency: options["concurrency"] }),
                ...(asks === undefined ? {} : { asks: Object.keys(asks) }),
            });
            return handle(name);
        },
        every: (interval) => ({ every: interval }),
        daily: (time) => ({ daily: time }),
        Tick: realEffect === null ? stub("Tick") : Schema["Struct"]?.({ scheduledAt: Schema["String"] }),
    }, {
        get: (target, property) => (property in target ? target[property] : stub(`T3.${String(property)}`)),
    });
    const globals = globalThis;
    globals["T3"] = T3;
    for (const name of ["Effect", "Schema", "Option", "Duration", "Schedule"]) {
        globals[name] = realEffect?.[name] ?? stub(name);
    }
    const mode = realEffect === null ? "stub" : "effect";
    try {
        await import(__rewriteRelativeImportExtension(pathToFileURL(resolve(file)).href));
    }
    catch (cause) {
        hooks.deregister();
        return {
            ok: false,
            mode,
            workflows,
            forbiddenImports,
            error: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
        };
    }
    hooks.deregister();
    const ok = forbiddenImports.length === 0 && workflows.length > 0;
    return {
        ok,
        mode,
        workflows,
        forbiddenImports,
        ...(ok ? {} : { error: forbiddenImports.length > 0 ? "forbidden imports" : "no workflows registered" }),
    };
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    const file = process.argv[2];
    if (file === undefined) {
        process.stderr.write("usage: node check-loader.js <workflow-file.ts>\n");
        process.exit(2);
    }
    const report = await checkWorkflowFile(file);
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exit(report.ok ? 0 : 1);
}
