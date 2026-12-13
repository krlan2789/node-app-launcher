#!/usr/bin/env node

import prompts from 'prompts';
import { spawn } from 'cross-spawn';
import { blue, cyan, green, bold, red } from 'kolorist';
import path from 'path';
import createExpressRabbitMQProject from './templates/express-rabbitmq/command.js';
import createExpressPrismaProject from './templates/express-prisma/command.js';
import createNuxtPrimeTailwindFromGithub from './templates/nuxt-prime-tailwind/command.js';
import createTurborepoElysiaNuxtFromGithub from './templates/turborepo-elysia-nuxt/command.js';
import createTurborepoGinNuxtFromGithub from './templates/turborepo-gin-nuxt/command.js';
import createNuxtTailwindVuetifyFromGithub from './templates/nuxt-tailwind-vuetify/command.js';
import createAiGateway from './templates/ai-gateway/command.js';
import { detectTurborepo } from './templates/common/turborepo.js';

async function init() {
    console.log(bold(cyan('\n🛠  LAN Project Launcher (Bun Edition)\n')));

    const response = await prompts([
        {
            type: 'text',
            name: 'projectName',
            message: 'Project name:',
            initial: 'project-name'
        },
        {
            type: 'select',
            name: 'framework',
            message: 'Which generator would you like to use?',
            choices: [
                {
                    title: 'Vue',
                    value: { type: 'spawn', command: 'bun', args: ['create', 'vue@latest'] }
                },
                {
                    title: 'Nuxt',
                    value: { type: 'spawn', command: 'bun', args: ['create', 'nuxt@latest'] }
                },
                {
                    title: 'Vite',
                    value: { type: 'spawn', command: 'bun', args: ['create', 'vite'] }
                },
                {
                    title: 'NestJS CLI (NPM)',
                    value: { type: 'spawn', command: 'npx', args: ['@nestjs/cli', 'new'] }
                },
                {
                    title: 'SvelteKit CLI (NPM)',
                    value: { type: 'spawn', command: 'npx', args: ['sv', 'create'] }
                },
                {
                    title: 'ElysiaJS CLI (Bun)',
                    value: { type: 'spawn', command: 'bun', args: ['create', 'elysia'] }
                },
                {
                    title: 'Express + Prisma ORM (SQLite)',
                    value: { type: 'custom', id: 'express-prisma' }
                },
                {
                    title: 'Express + RabbitMQ',
                    value: { type: 'custom', id: 'express-amq' }
                },
                {
                    title: 'Nuxt 4 + PrimeVue 4 + Tailwind 4',
                    value: { type: 'custom', id: 'nuxt-prime-tailwind' }
                },
                {
                    title: 'Nuxt 4 + Tailwind 4 + Vuetify 4',
                    value: { type: 'custom', id: 'nuxt-tailwind-vuetify' }
                },
                {
                    title: 'TEN (Turborepo + Elysia + Nuxt)',
                    value: { type: 'custom', id: 'turborepo-elysia-nuxt' }
                },
                {
                    title: 'TGN (Turborepo + Gin + Nuxt)',
                    value: { type: 'custom', id: 'turborepo-gin-nuxt' }
                },
                {
                    title: 'AI Gateway (add to current Turborepo)',
                    value: { type: 'custom', id: 'ai-gateway' }
                },
            ],
        }
    ]);

    const { projectName, framework } = response;

    if (!projectName || !framework) {
        console.log('Operation cancelled');
        return;
    }

    const targetDir = path.join(process.cwd(), projectName);

    if (framework.type === 'spawn') {
        console.log(blue(`\n🚀 Launching ${framework.command} ${framework.args.join(' ')}...\n`));
        const fullArgs = [...framework.args, projectName];

        const child = spawn(framework.command, fullArgs, {
            stdio: 'inherit',
            shell: true
        });

        child.on('close', (code) => {
            if (code === 0) console.log(green(`\n✅ ${projectName} initialized successfully!`));
            else console.log(bold(red('\n❌ Generator exited with an error.')));
        });
    }
    else if (framework.type === 'custom') {
        // The AI Gateway is added to an existing Turborepo: it needs its own
        // detection and placement prompt, and never uses targetDir below.
        if (framework.id === 'ai-gateway') {
            const check = detectTurborepo(process.cwd());
            if (!check.ok) {
                console.log(red(`\n❌ AI Gateway requires an existing Turborepo: ${check.reason}\n`));
                return;
            }

            const { placement } = await prompts({
                type: 'select',
                name: 'placement',
                message: 'Where should the AI Gateway be installed?',
                choices: [
                    { title: 'apps/ — run it as a server', value: 'apps' },
                    { title: 'packages/ — import the plugin', value: 'packages' },
                ],
            });

            if (!placement) {
                console.log('Operation cancelled');
                return;
            }

            await createAiGateway(projectName, process.cwd(), placement);
            return;
        }

        switch (framework.id) {
            case 'express-amq':
                await createExpressRabbitMQProject(projectName, targetDir);
                break;
            case 'express-prisma':
                await createExpressPrismaProject(projectName, targetDir);
                break;
            case 'nuxt-prime-tailwind':
                await createNuxtPrimeTailwindFromGithub(projectName, targetDir);
                break;
            case 'nuxt-tailwind-vuetify':
                await createNuxtTailwindVuetifyFromGithub(projectName, targetDir);
                break;
            case 'turborepo-elysia-nuxt':
                await createTurborepoElysiaNuxtFromGithub(projectName, targetDir);
                break;
            case 'turborepo-gin-nuxt':
                await createTurborepoGinNuxtFromGithub(projectName, targetDir);
                break;
        }
    }
}

init().catch(console.error);
