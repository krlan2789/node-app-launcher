import { downloadTemplate } from 'giget';
import fs from 'fs-extra';
import path from 'path';
import ora from 'ora';
import prompts from 'prompts';
import { cyan, yellow, green, blue, red } from 'kolorist';
import runCommand from '../common/runCommand.js';
import {
    detectTurborepo,
    findWorkspaceNameCollision,
    ensureWorkspaceGlob,
    patchEnvFile,
    patchTurboConfig,
} from '../common/turborepo.js';
import { detectElysiaApps, ensureAppDependency, patchElysiaEntry } from '../common/elysia.js';

export const AI_GATEWAY_TEMPLATE_SOURCE = 'github:krlan2789/lan-ai-gateway-template';
export const TEMPLATE_SOURCE_ENV = 'LAN_AI_GATEWAY_TEMPLATE';

// giget source shapes accepted besides an existing local directory / http(s) URL.
const SOURCE_PATTERN = /^(github|gitlab|bitbucket|sourcehut):[^/]+\/[^/#]+/;
const SOURCE_FORMAT_HELP =
    'an existing local directory, a giget source like "github:<owner>/<repo>" ' +
    '(gitlab/bitbucket/sourcehut also work), or an http(s) URL';

const ENV_ENTRIES = [
    { key: 'GATEWAY_PORT', value: '3002', comment: 'AI Gateway server port' },
    {
        key: 'AI_GATEWAY_ENCRYPTION_KEY',
        value: '""',
        comment: '32-byte base64 key for AES-GCM — generate with: openssl rand -base64 32',
    },
];

const TURBO_GLOBAL_ENV = ['GATEWAY_PORT', 'AI_GATEWAY_ENCRYPTION_KEY'];
const TURBO_TASKS = { 'db:migrate': { dependsOn: ['^db:migrate'] } };

// Install artefacts a template may ship by mistake. The host root owns the
// lockfile and node_modules: a nested copy installs a second Elysia instance
// next to the host's one, which breaks `.use(createAiGateway(...))` typing.
const TEMPLATE_INSTALL_ARTIFACTS = ['bun.lock', 'node_modules', '.turbo'];

// Remove template-owned install artefacts from a freshly copied target dir.
// Returns the entries that were present and removed, in a stable order.
export async function removeTemplateInstallArtifacts(targetDir) {
    const removed = [];
    for (const entry of TEMPLATE_INSTALL_ARTIFACTS) {
        const full = path.join(targetDir, entry);
        if (await fs.pathExists(full)) {
            await fs.remove(full);
            removed.push(entry);
        }
    }
    return removed;
}

function validateProjectName(name) {
    if (!name || !name.trim()) return 'project name is empty';
    if (path.isAbsolute(name)) return 'project name must not be an absolute path';
    if (name.includes('/') || name.includes('\\')) return 'project name must not contain path separators';
    if (name.includes('..')) return 'project name must not contain ".."';
    if (name.startsWith('.')) return 'project name must not start with "."';
    return null;
}

// Resolve and validate the template source before anything is downloaded.
// LAN_AI_GATEWAY_TEMPLATE overrides the default constant; a source that is an
// existing directory is copied with fs.copy (offline testing), anything else
// must be a well-formed giget source or an http(s) URL.
export function resolveTemplateSource(rawSource) {
    const raw = rawSource !== undefined ? rawSource : process.env[TEMPLATE_SOURCE_ENV];
    const source = String(raw ?? AI_GATEWAY_TEMPLATE_SOURCE).trim();

    if (!source) return { ok: false, source, reason: 'template source is empty' };

    let localDir = null;
    try {
        const resolved = path.resolve(source);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) localDir = resolved;
    } catch {
        // Unreadable path — fall through to the format check below.
    }

    if (localDir) return { ok: true, source, localDir };
    if (SOURCE_PATTERN.test(source) || source.startsWith('http')) return { ok: true, source, localDir: null };

    return { ok: false, source, reason: `unexpected format "${source}" — expected ${SOURCE_FORMAT_HELP}` };
}

function printManualSnippet(projectName) {
    console.log(blue('\nManual integration — add this to your Elysia app:\n'));
    console.log(
        [
            `  import { createAiGateway } from "${projectName}";`,
            '  // add to the Elysia chain:',
            '  app.use(createAiGateway({',
            '    jwtSecret: process.env.JWT_SECRET!,',
            '    encryptionKey: process.env.AI_GATEWAY_ENCRYPTION_KEY!,',
            '    prisma: prisma as never, // or: databaseUrl: process.env.DATABASE_URL!',
            '  }));',
        ].join('\n')
    );
    console.log(blue(`\nAlso add this to the app's package.json dependencies:`));
    console.log(`  "${projectName}": "*"`);
}

// packages/ placement: offer auto-configuration of a detected Elysia app or a
// printed manual snippet. The entry file is patched first and the dependency
// only afterwards, so a manual fallback never leaves the host app modified.
async function integrateWithElysia(projectName, cwd, promptFn, step) {
    console.log(cyan(`\n${step}. Integrating with an Elysia app...`));

    const { mode } = await promptFn({
        type: 'select',
        name: 'mode',
        message: 'How should the AI Gateway be integrated?',
        choices: [
            { title: 'Auto-configure into an Elysia app', value: 'auto' },
            { title: 'Manual (print snippet)', value: 'manual' },
        ],
    });

    if (mode !== 'auto') {
        printManualSnippet(projectName);
        return { mode: 'manual' };
    }

    const apps = detectElysiaApps(cwd);
    if (apps.length === 0) {
        console.log(yellow('\n⚠ No Elysia app with a resolvable entry file was found under apps/'));
        console.log(yellow('  (each app must list "elysia" in dependencies and expose src/index.ts or module/main).'));
        console.log(yellow('  Falling back to manual instructions.'));
        printManualSnippet(projectName);
        return { mode: 'manual', fallback: true };
    }

    let selected = apps[0];
    if (apps.length === 1) {
        console.log(green(`   Detected Elysia app: ${selected.name} → ${path.relative(cwd, selected.entry)}`));
    } else {
        const { appName } = await promptFn({
            type: 'select',
            name: 'appName',
            message: 'Which Elysia app should mount the AI Gateway?',
            choices: apps.map((app) => ({
                title: `${app.name} — ${path.relative(cwd, app.entry)}`,
                value: app.name,
            })),
        });
        const match = apps.find((app) => app.name === appName);
        if (!match) {
            printManualSnippet(projectName);
            return { mode: 'manual', fallback: true };
        }
        selected = match;
    }

    const relEntry = path.relative(cwd, selected.entry);
    const relPkg = path.relative(cwd, selected.pkgPath);

    let patch;
    try {
        patch = patchElysiaEntry(selected.entry, projectName);
    } catch (err) {
        console.error(red(`   ❌ Could not patch ${relEntry}: ${err.message}`));
        printManualSnippet(projectName);
        return { mode: 'manual', fallback: true };
    }

    if (patch.status === 'no-elysia') {
        console.log(yellow(`   ⚠ ${relEntry} has no "new Elysia(" call — the file was left untouched.`));
        printManualSnippet(projectName);
        return { mode: 'manual', fallback: true };
    }

    if (patch.status === 'already') {
        console.log(`   ${relEntry} already calls createAiGateway — left untouched.`);
    }

    let depAdded = false;
    try {
        depAdded = ensureAppDependency(selected.pkgPath, projectName).added;
        console.log(
            depAdded
                ? green(`   Added "${projectName}": "*" to ${relPkg}`)
                : `   ${relPkg} already lists "${projectName}"`
        );
    } catch (err) {
        console.error(red(`   ❌ Could not update ${relPkg}: ${err.message}`));
        console.error(yellow(`   Add it manually: "${projectName}": "*"`));
    }

    if (patch.status === 'patched') {
        const relBackup = path.relative(cwd, patch.backup);
        console.log(green(`\n   ✅ Patched ${relEntry}`));
        console.log(`      backup: ${relBackup}`);
        console.log('      verify: the app still boots and mounts createAiGateway exactly once');
        console.log(`      revert: copy ${relBackup} over ${relEntry}`);
    }

    return {
        mode: 'auto',
        status: patch.status,
        entry: relEntry,
        backup: patch.backup ? path.relative(cwd, patch.backup) : null,
        depAdded,
    };
}

function printNextSteps(projectName, placement, integration) {
    const targetDir = `${placement}/${projectName}`;

    console.log(green(`\n✅ AI Gateway added at ${targetDir}!\n`));
    console.log(blue('Next steps:'));

    if (placement === 'apps') {
        console.log(`  1. cd ${targetDir}`);
        console.log('  2. bun run start        # serves the AI Gateway on http://localhost:3002');
        console.log('     (or mount the plugin in another app — see the packages/ mode)');
    } else if (integration?.mode === 'auto' && integration.status === 'patched') {
        console.log(`  1. Review the patched entry: ${integration.entry}`);
        console.log(`     (backup: ${integration.backup} — copy it back to revert)`);
        console.log('  2. Restart the app — its Elysia chain now mounts createAiGateway.');
    } else if (integration?.mode === 'auto') {
        console.log(`  1. ${integration.entry} already mounts createAiGateway — nothing else to change.`);
        console.log('  2. Restart the app to pick up the new workspace package.');
    } else {
        console.log('  1. Follow the manual snippet printed above:');
        console.log(`       import { createAiGateway } from "${projectName}";`);
        console.log('       app.use(createAiGateway({ jwtSecret, encryptionKey, prisma }));');
        console.log(`  2. Add "${projectName}": "*" to the target app's package.json dependencies.`);
    }

    console.log(blue('\nOne-time host setup (repo root):'));
    console.log('  cp .env.example .env                                # fill JWT_SECRET + AI_GATEWAY_ENCRYPTION_KEY');
    console.log('  openssl rand -base64 32                             # value for AI_GATEWAY_ENCRYPTION_KEY');
    console.log('  bunx prisma@7.8.0 migrate deploy                    # against a dedicated "ai_gateway" database');
}

// Add the AI Gateway package to the Turborepo in `cwd` at `<cwd>/<placement>/<projectName>`.
// `options.prompt` is injectable for tests; it defaults to `prompts`.
export default async function createAiGateway(projectName, cwd, placement, options = {}) {
    const promptFn = typeof options.prompt === 'function' ? options.prompt : prompts;

    // 1. Preflight — abort with zero writes when this is not a Turborepo.
    const check = detectTurborepo(cwd);
    if (!check.ok) {
        console.error(red(`\n❌ AI Gateway requires an existing Turborepo: ${check.reason}\n`));
        return;
    }

    // 2. Validate the project name before any path is built.
    const nameError = validateProjectName(projectName);
    if (nameError) {
        console.error(red(`\n❌ Invalid project name "${projectName}": ${nameError}\n`));
        return;
    }

    // 3. Placement must be exactly "apps" or "packages".
    if (placement !== 'apps' && placement !== 'packages') {
        console.error(red(`\n❌ Invalid placement "${placement}" — expected "apps" or "packages".\n`));
        return;
    }

    // 4. A duplicate workspace name would make `bun install` fail later.
    const collision = findWorkspaceNameCollision(cwd, projectName);
    if (collision) {
        console.error(red(`\n❌ Workspace name "${projectName}" is already used by ${collision}\n`));
        return;
    }

    // 5. Never overwrite an existing folder.
    const targetDir = path.join(cwd, placement, projectName);
    if (await fs.pathExists(targetDir)) {
        console.error(red(`\n❌ ${targetDir} already exists — refusing to overwrite it.\n`));
        return;
    }

    // 6. Resolve and validate the template source before any write happens.
    const sourceCheck = resolveTemplateSource();
    if (!sourceCheck.ok) {
        console.error(red(`\n❌ Invalid template source: ${sourceCheck.reason}`));
        console.error(red(`   Set ${TEMPLATE_SOURCE_ENV} to one of:`));
        console.error(red(`     - ${SOURCE_FORMAT_HELP}`));
        console.error(red(`   Default: ${AI_GATEWAY_TEMPLATE_SOURCE}\n`));
        process.exitCode = 1;
        return;
    }

    console.log(cyan(`\n🤖 Adding AI Gateway to ${placement}/${projectName}...\n`));

    // 7. Fetch the template (repository root — no subdir).
    const source = sourceCheck.source;
    const isLocal = Boolean(sourceCheck.localDir);
    let step = 0;
    let spinner = ora(yellow(`${++step}. ${isLocal ? 'Copying' : 'Downloading'} AI Gateway template...`)).start();
    try {
        if (isLocal) {
            await fs.copy(sourceCheck.localDir, targetDir);
        } else {
            await downloadTemplate(source, { dir: targetDir, force: true });
        }
    } catch (err) {
        await fs.remove(targetDir); // never leave a partial tree behind
        spinner.fail(red(`${step}. Template ${isLocal ? 'copy' : 'download'} failed.`));
        console.error(red(`\n❌ Could not fetch the template from: ${source}`));
        console.error(red('   The GitHub repository must exist and be public (or giget must be authenticated).'));
        console.error(red(`   Reason: ${err.message}`));
        process.exitCode = 1;
        return;
    }

    // 8. The template must ship a package.json at its root — otherwise the
    //    repository is missing/private/the path is wrong. Clean up instead of
    //    failing later with a misleading ENOENT on package.json.
    const pkgPath = path.join(targetDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        let entries = [];
        try {
            entries = fs.readdirSync(targetDir);
        } catch {
            entries = [];
        }
        await fs.remove(targetDir);

        spinner.fail(red(`${step}. Template has no package.json — removed the partial copy.`));
        console.error(red('\n❌ The template did not yield a package.json — the repository is missing,'));
        console.error(red('   private, or the path is wrong.'));
        console.error(red(`   Resolved source: ${source}`));
        console.error(red(`   Override it with the ${TEMPLATE_SOURCE_ENV} env var (local directory or another source).`));
        console.error(red(`   Top-level entries found: ${entries.length ? entries.join(', ') : '(empty)'}`));
        process.exitCode = 1;
        return;
    }
    spinner.succeed(green(`${step}. Template ${isLocal ? 'copied' : 'downloaded'}!`));

    try {
        // Template-owned install artefacts are stripped before anything else:
        // a nested bun.lock / node_modules would install a second Elysia copy.
        spinner = ora(yellow(`${++step}. Removing template lockfile and caches...`)).start();
        const removedArtifacts = await removeTemplateInstallArtifacts(targetDir);
        spinner.succeed(
            green(
                `${step}. Removed template lockfile and caches${
                    removedArtifacts.length ? ` (${removedArtifacts.join(', ')})` : ' (none shipped by the template)'
                }!`
            )
        );

        // 9. Rename the package; nothing else in the manifest is touched.
        spinner = ora(yellow(`${++step}. Renaming package...`)).start();
        const pkg = await fs.readJson(pkgPath);
        pkg.name = projectName;
        await fs.writeJson(pkgPath, pkg, { spaces: 2 });
        spinner.succeed(green(`${step}. Package renamed!`));

        // 10. Make sure the root workspaces list contains the placement glob.
        spinner = ora(yellow(`${++step}. Ensuring workspace glob...`)).start();
        const glob = `${placement}/*`;
        const globResult = ensureWorkspaceGlob(path.join(cwd, 'package.json'), glob);
        spinner.succeed(
            globResult.added
                ? green(`${step}. Added "${glob}" to root workspaces!`)
                : green(`${step}. "${glob}" already present in root workspaces!`)
        );

        // 11. Patch root env files: .env.example is created, .env only if present.
        spinner = ora(yellow(`${++step}. Patching root environment files...`)).start();
        const exampleResult = patchEnvFile(path.join(cwd, '.env.example'), ENV_ENTRIES, { create: true });
        const envResult = patchEnvFile(path.join(cwd, '.env'), ENV_ENTRIES, { create: false });
        const envParts = [
            `.env.example: ${exampleResult.added.length ? `added ${exampleResult.added.join(', ')}` : 'unchanged'}`,
            envResult.missing
                ? '.env: not present (left untouched)'
                : `.env: ${envResult.added.length ? `added ${envResult.added.join(', ')}` : 'unchanged'}`,
        ];
        spinner.succeed(green(`${step}. Root env files patched (${envParts.join('; ')})!`));

        // 12. Patch turbo.json (JSONC-preserving).
        spinner = ora(yellow(`${++step}. Patching turbo.json...`)).start();
        const turboResult = patchTurboConfig(path.join(cwd, 'turbo.json'), {
            globalEnv: TURBO_GLOBAL_ENV,
            tasks: TURBO_TASKS,
        });
        const turboParts = [
            turboResult.globalEnvAdded.length ? `globalEnv +${turboResult.globalEnvAdded.join(', ')}` : 'globalEnv unchanged',
            turboResult.taskAdded.length ? `task +${turboResult.taskAdded.join(', ')}` : 'tasks unchanged',
        ];
        spinner.succeed(green(`${step}. turbo.json patched (${turboParts.join('; ')})!`));

        // 13. packages/ only: wire the plugin into an Elysia app (auto or manual).
        let integration = null;
        if (placement === 'packages') {
            integration = await integrateWithElysia(projectName, cwd, promptFn, ++step);
        }

        // 14. Install at the repo root, then generate the Prisma client in the package.
        let failedCommands = [];

        spinner = ora(yellow(`${++step}. Installing workspace dependencies with Bun...`)).start();
        try {
            await runCommand('bun', ['install'], { cwd, silent: true });
            spinner.succeed(green(`${step}. Dependencies installed!`));
        } catch {
            spinner.warn(yellow(`${step}. bun install failed — the copied files were kept.`));
            console.log(yellow('   Recover with: bun install   (at the repo root)'));
            failedCommands.push('bun install');
        }

        spinner = ora(yellow(`${++step}. Generating Prisma client...`)).start();
        try {
            await runCommand('bunx', ['prisma@7.8.0', 'generate'], { cwd: targetDir, silent: true });
            spinner.succeed(green(`${step}. Prisma client generated!`));
        } catch {
            spinner.warn(yellow(`${step}. prisma generate failed — the copied files were kept.`));
            console.log(yellow(`   Recover with: cd ${placement}/${projectName} && bunx prisma@7.8.0 generate`));
            failedCommands.push('bunx prisma@7.8.0 generate');
        }

        printNextSteps(projectName, placement, integration);

        if (failedCommands.length) {
            console.log(yellow(`\n⚠ Finished with warnings — run these commands manually: ${failedCommands.join(', ')}`));
        }
    } catch (err) {
        spinner.fail(red('AI Gateway setup failed.'));
        console.error(red('\n❌ Error:'), err.message);
        console.error(yellow(`   Copied files remain at: ${targetDir}`));
        console.error(yellow('   Root config files were only patched up to the failing step.'));
        process.exitCode = 1;
    }
}
