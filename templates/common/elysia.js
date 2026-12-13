import fs from 'fs-extra';
import path from 'path';
import { parse, modify, applyEdits, printParseErrorCode } from 'jsonc-parser';

// --- HELPERS: Elysia app detection and idempotent host-app patching ---

const JSONC_PARSE_OPTIONS = { allowTrailingComma: true };
const FORMAT_OPTIONS = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
const ENTRY_CANDIDATES = ['src/index.ts', 'src/app.ts', 'src/server.ts', 'src/index.js'];
const ELYSIA_MARKER = 'new Elysia(';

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

// ---------------------------------------------------------------------------
// Token scanning — keeps comment/string contents out of bracket matching.
// ---------------------------------------------------------------------------

function skipLineComment(text, i) {
    const end = text.indexOf('\n', i);
    return end === -1 ? text.length : end;
}

function skipBlockComment(text, i) {
    const end = text.indexOf('*/', i + 2);
    return end === -1 ? text.length : end + 2;
}

// i points at the opening quote. Returns the index right after the closing
// quote (or the end of the text). Template literals honour escapes and skip
// their ${ ... } interpolations.
function skipString(text, i) {
    const quote = text[i];
    i++;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === quote) return i + 1;
        if (quote === '`' && ch === '$' && text[i + 1] === '{') {
            i = skipBraced(text, i + 1);
            continue;
        }
        i++;
    }
    return i;
}

// i points at the opening "{". Returns the index right after the matching "}".
function skipBraced(text, i) {
    let depth = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            i = skipString(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '/') {
            i = skipLineComment(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i = skipBlockComment(text, i);
            continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return i + 1;
        }
        i++;
    }
    return i;
}

// i points at the opening "(". Returns the index of its matching ")" or -1.
function matchParen(text, i) {
    let depth = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            i = skipString(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '/') {
            i = skipLineComment(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i = skipBlockComment(text, i);
            continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    return -1;
}

// First code-level `new Elysia(` (occurrences inside strings/comments are
// ignored) plus the indentation of the line it starts on. Returns null when
// there is no complete call to patch.
function findNewElysia(text) {
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === "'" || ch === '"' || ch === '`') {
            i = skipString(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '/') {
            i = skipLineComment(text, i);
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            i = skipBlockComment(text, i);
            continue;
        }
        if (text.startsWith(ELYSIA_MARKER, i)) {
            const openIdx = i + ELYSIA_MARKER.length - 1;
            const closeIdx = matchParen(text, openIdx);
            if (closeIdx === -1) return null;
            const lineStart = text.lastIndexOf('\n', i) + 1;
            const lineIndent = /^[ \t]*/.exec(text.slice(lineStart, i))[0];
            return { closeIndex: closeIdx, lineIndent };
        }
        i++;
    }
    return null;
}

// Insertion point for the new import: after any shebang, before the first
// existing import statement (dynamic `import(...)` expressions are skipped),
// or right after the shebang / at the top of the file.
function importInsertIndex(text) {
    let base = 0;
    if (text.startsWith('#!')) {
        const lineEnd = text.indexOf('\n');
        base = lineEnd === -1 ? text.length : lineEnd + 1;
    }

    const re = /^[ \t]*import\b/gm;
    re.lastIndex = base;
    let match;
    while ((match = re.exec(text))) {
        const after = match.index + match[0].length;
        const spaces = /^[ \t]*/.exec(text.slice(after))[0];
        if (text[after + spaces.length] === '(') continue; // dynamic import
        return match.index;
    }
    return base;
}

// `const <var> = new PrismaClient` in the entry file, when present.
function detectPrismaVar(text) {
    const match = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+PrismaClient\b/.exec(text);
    return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

// Resolve the entry file of an app: pkg.module / pkg.main when they point at
// an existing .ts/.js file, otherwise the first existing conventional
// candidate (src/index.ts, src/app.ts, src/server.ts, src/index.js).
export function pickEntryFile(appDir, pkg) {
    for (const key of ['module', 'main']) {
        const value = pkg?.[key];
        if (typeof value !== 'string' || !/\.(ts|js)$/.test(value)) continue;
        const candidate = path.resolve(appDir, value);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    for (const rel of ENTRY_CANDIDATES) {
        const candidate = path.join(appDir, rel);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
}

// Scan <hostDir>/apps/* for workspace apps that depend on "elysia" (in
// dependencies or devDependencies) and expose a resolvable entry file. Apps
// without a manifest or without an entry are skipped.
// Returns [{ name, dir, pkgPath, entry }] sorted by folder name.
export function detectElysiaApps(hostDir) {
    const appsDir = path.join(hostDir, 'apps');
    if (!fs.existsSync(appsDir)) return [];

    const apps = [];
    for (const folder of fs.readdirSync(appsDir).sort()) {
        const dir = path.join(appsDir, folder);
        let stat;
        try {
            stat = fs.statSync(dir);
        } catch {
            continue;
        }
        if (!stat.isDirectory()) continue;

        const pkgPath = path.join(dir, 'package.json');
        if (!fs.existsSync(pkgPath)) continue;

        let pkg;
        try {
            pkg = fs.readJsonSync(pkgPath);
        } catch {
            continue; // ignore manifests that cannot be parsed
        }

        const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
        if (!Object.prototype.hasOwnProperty.call(deps, 'elysia')) continue;

        const entry = pickEntryFile(dir, pkg);
        if (!entry) continue;

        apps.push({ name: pkg.name || folder, dir, pkgPath, entry });
    }
    return apps;
}

// Ensure "<name>": "*" exists in the app's package.json dependencies. An
// existing version is never overwritten, key order is preserved and the file
// is written back as 2-space JSON(C).
export function ensureAppDependency(pkgPath, name) {
    const text = fs.readFileSync(pkgPath, 'utf8');
    const pkg = parseJsonc(text, pkgPath);
    const deps = pkg.dependencies;

    if (deps !== undefined && deps !== null) {
        if (typeof deps !== 'object' || Array.isArray(deps)) {
            throw new Error(`${pkgPath}: "dependencies" is not an object`);
        }
        if (Object.prototype.hasOwnProperty.call(deps, name)) return { added: false };
    }

    const next = applyEdits(text, modify(text, ['dependencies', name], '*', FORMAT_OPTIONS));
    if (next === text) return { added: false };
    fs.writeFileSync(pkgPath, next);
    return { added: true };
}

// Patch an Elysia entry file so it imports and mounts the AI Gateway.
//
// Returns:
//   { status: 'already' }    — the file already mentions createAiGateway;
//                              nothing is written.
//   { status: 'no-elysia' }  — no complete `new Elysia(` call; the file is
//                              left untouched (caller falls back to manual).
//   { status: 'patched' }    — import + `.use(createAiGateway({...}))`
//                              inserted; a backup was written to
//                              `<entry>.ai-gateway.bak` first.
//
// Options: jwtSecret + encryptionKey from the environment, plus either the
// detected PrismaClient variable (`prisma: <var> as never`) or DATABASE_URL.
export function patchElysiaEntry(entryPath, projectName) {
    const original = fs.readFileSync(entryPath, 'utf8');
    if (original.includes('createAiGateway')) return { status: 'already', entry: entryPath };

    const site = findNewElysia(original);
    if (!site) return { status: 'no-elysia', entry: entryPath };

    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const prismaVar = detectPrismaVar(original);

    // TypeScript entries keep the non-null assertions and `as never` cast;
    // JavaScript entries (.js/.mjs/.cjs) must get plain, valid JS instead.
    const isTypeScript = /\.(ts|tsx|mts|cts)$/i.test(entryPath);
    const options = isTypeScript
        ? [
            'jwtSecret: process.env.JWT_SECRET!,',
            'encryptionKey: process.env.AI_GATEWAY_ENCRYPTION_KEY!,',
            prismaVar ? `prisma: ${prismaVar} as never,` : 'databaseUrl: process.env.DATABASE_URL!,',
        ]
        : [
            'jwtSecret: process.env.JWT_SECRET,',
            'encryptionKey: process.env.AI_GATEWAY_ENCRYPTION_KEY,',
            prismaVar ? `prisma: ${prismaVar},` : 'databaseUrl: process.env.DATABASE_URL,',
        ];
    const inner = `${site.lineIndent}  `;
    const useCall =
        '.use(createAiGateway({' +
        newline +
        options.map((line) => inner + line).join(newline) +
        newline +
        `${site.lineIndent}}))`;

    // 1. Mount right after the closing ")" of `new Elysia(...)`.
    let text = original.slice(0, site.closeIndex + 1) + useCall + original.slice(site.closeIndex + 1);

    // 2. Import after any shebang, before the first existing import.
    const importAt = importInsertIndex(text);
    const importLine = `import { createAiGateway } from "${projectName}";`;
    text = text.slice(0, importAt) + importLine + newline + text.slice(importAt);

    const backupPath = `${entryPath}.ai-gateway.bak`;
    fs.writeFileSync(backupPath, original);
    fs.writeFileSync(entryPath, text);

    return { status: 'patched', entry: entryPath, backup: backupPath, prismaVar };
}
