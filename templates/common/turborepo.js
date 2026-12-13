import fs from 'fs-extra';
import path from 'path';
import { parse, modify, applyEdits, printParseErrorCode } from 'jsonc-parser';

// --- HELPERS: Turborepo detection and idempotent root-config patching ---

const JSONC_PARSE_OPTIONS = { allowTrailingComma: true };
const FORMAT_OPTIONS = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
const ENV_BLOCK_HEADER = '# ─── AI Gateway ───';

// Parse JSONC (comments and trailing commas allowed) with a clear error message.
function parseJsonc(text, filePath) {
    const errors = [];
    const value = parse(text, errors, JSONC_PARSE_OPTIONS);
    if (errors.length) {
        const first = errors[0];
        throw new Error(
            `${filePath} is not valid JSON(C): ${printParseErrorCode(first.error)} at offset ${first.offset}`
        );
    }
    return value ?? {};
}

// Detect an existing Turborepo in `cwd`. Requires turbo.json and a root
// package.json whose workspaces list includes "apps/*" or "packages/*".
export function detectTurborepo(cwd) {
    const pkgPath = path.join(cwd, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return { ok: false, reason: 'no package.json in the current directory' };
    }

    let pkg;
    try {
        pkg = fs.readJsonSync(pkgPath);
    } catch (err) {
        return { ok: false, reason: `package.json is not valid JSON (${err.message})` };
    }

    const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
    if (!Array.isArray(workspaces) || !(workspaces.includes('apps/*') || workspaces.includes('packages/*'))) {
        return { ok: false, reason: 'workspaces includes neither "apps/*" nor "packages/*"' };
    }

    if (!fs.existsSync(path.join(cwd, 'turbo.json'))) {
        return { ok: false, reason: 'no turbo.json in the current directory' };
    }

    return { ok: true, workspaces };
}

// Scan <cwd>/apps/*/package.json and <cwd>/packages/*/package.json and return
// the manifest path when `name` is already used by another workspace package.
export function findWorkspaceNameCollision(cwd, name) {
    for (const dir of ['apps', 'packages']) {
        const dirPath = path.join(cwd, dir);
        if (!fs.existsSync(dirPath)) continue;

        for (const entry of fs.readdirSync(dirPath)) {
            const pkgPath = path.join(dirPath, entry, 'package.json');
            if (!fs.existsSync(pkgPath)) continue;

            try {
                const pkg = fs.readJsonSync(pkgPath);
                if (pkg.name === name) return path.join(dir, entry, 'package.json');
            } catch {
                // Ignore workspace manifests that cannot be parsed.
            }
        }
    }
    return null;
}

// Append `glob` (e.g. "apps/*") to root workspaces when it is missing.
// Handles both `workspaces: [...]` and `workspaces: { packages: [...] }`.
// Preserves indentation, key order and existing entries (jsonc-parser edits).
export function ensureWorkspaceGlob(pkgPath, glob) {
    const text = fs.readFileSync(pkgPath, 'utf8');
    const pkg = parseJsonc(text, pkgPath);
    const ws = pkg.workspaces;
    const list = Array.isArray(ws) ? ws : ws && Array.isArray(ws.packages) ? ws.packages : null;
    if (list && list.includes(glob)) return { added: false };

    let next;
    if (Array.isArray(ws)) {
        next = applyEdits(text, modify(text, ['workspaces', ws.length], glob, FORMAT_OPTIONS));
    } else if (ws && typeof ws === 'object') {
        if (ws.packages === undefined) {
            next = applyEdits(text, modify(text, ['workspaces', 'packages'], [glob], FORMAT_OPTIONS));
        } else if (Array.isArray(ws.packages)) {
            next = applyEdits(text, modify(text, ['workspaces', 'packages', ws.packages.length], glob, FORMAT_OPTIONS));
        } else {
            throw new Error(`${pkgPath}: "workspaces.packages" is not an array`);
        }
    } else if (ws === undefined || ws === null) {
        next = applyEdits(text, modify(text, ['workspaces'], [glob], FORMAT_OPTIONS));
    } else {
        throw new Error(`${pkgPath}: "workspaces" is neither an array nor { packages: [...] }`);
    }

    if (next !== text) fs.writeFileSync(pkgPath, next);
    return { added: true };
}

// Append missing `entries` ({ key, value, comment? }) to an env file.
// Existing keys are never touched or duplicated. With `create: false` a missing
// file is left alone (secrets stay the user's responsibility).
export function patchEnvFile(filePath, entries, { create = false } = {}) {
    if (!fs.existsSync(filePath)) {
        if (!create) return { added: [], skipped: entries.map((entry) => entry.key), missing: true };
        fs.writeFileSync(filePath, '');
    }

    const existing = fs.readFileSync(filePath, 'utf8');
    const lines = existing.split(/\r?\n/);
    const added = [];
    const skipped = [];
    let block = '';

    for (const { key, value, comment } of entries) {
        const isSet = lines.some((line) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line));
        if (isSet) {
            skipped.push(key);
            continue;
        }
        if (comment) block += `# ${comment}\n`;
        block += `${key}=${value}\n`;
        added.push(key);
    }

    if (added.length) {
        let next = existing;
        if (next && !next.endsWith('\n')) next += '\n';
        const needsHeader = !next.includes(ENV_BLOCK_HEADER);
        if (next) next += '\n';
        if (needsHeader) next += `${ENV_BLOCK_HEADER}\n`;
        next += block;
        fs.writeFileSync(filePath, next);
    }

    return { added, skipped };
}

// Idempotently add `globalEnv` entries and `tasks` definitions to turbo.json.
// Uses jsonc-parser so comments, indentation and key order survive; plain JSON
// files take the same path. On a parse error the file is left byte-identical.
export function patchTurboConfig(filePath, { globalEnv = [], tasks = {} } = {}) {
    const original = fs.readFileSync(filePath, 'utf8');
    let text = original;
    const globalEnvAdded = [];
    const taskAdded = [];

    for (const key of globalEnv) {
        const config = parseJsonc(text, filePath);
        const list = Array.isArray(config.globalEnv) ? config.globalEnv : null;
        if (list && list.includes(key)) continue;

        if (list) {
            text = applyEdits(text, modify(text, ['globalEnv', list.length], key, FORMAT_OPTIONS));
        } else if (config.globalEnv === undefined || config.globalEnv === null) {
            text = applyEdits(text, modify(text, ['globalEnv'], [key], FORMAT_OPTIONS));
        } else {
            throw new Error(`${filePath}: "globalEnv" is not an array`);
        }
        globalEnvAdded.push(key);
    }

    for (const [name, definition] of Object.entries(tasks)) {
        const config = parseJsonc(text, filePath);
        if (config.tasks !== undefined && config.tasks !== null) {
            if (typeof config.tasks !== 'object' || Array.isArray(config.tasks)) {
                throw new Error(`${filePath}: "tasks" is not an object`);
            }
            if (Object.prototype.hasOwnProperty.call(config.tasks, name)) continue;
            text = applyEdits(text, modify(text, ['tasks', name], definition, FORMAT_OPTIONS));
        } else {
            text = applyEdits(text, modify(text, ['tasks'], { [name]: definition }, FORMAT_OPTIONS));
        }
        taskAdded.push(name);
    }

    if (text !== original) fs.writeFileSync(filePath, text);
    return { globalEnvAdded, taskAdded };
}
