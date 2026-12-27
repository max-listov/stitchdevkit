import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { AI_PROVIDER_TEST_GLOBS } from '../src/ai-provider-boundary.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { parsePassport, parsePassportForCatalog } from '../src/passport.ts';
import { readPolicyDeclaration } from '../src/policy-declaration.ts';
import { materialiseRestrictedImports } from '../src/policy-restricted-imports.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const WORKSPACE = path.resolve(devkitPackageRoot, '../..');

async function createRepo(rules: Record<string, unknown>): Promise<string> {
  const root = await tempRoot('devkit-ai-providers-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
  await symlink(
    path.join(WORKSPACE, 'node_modules/.bin/biome'),
    path.join(root, 'node_modules/.bin/biome'),
  );
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        identity: { repositoryId: 'acme/ai-sample' },
        rules: { scan: { roots: ['src'] }, ...rules },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(root, 'src/index.ts'), 'export const ok = true;\n');
  await requireProcess(['git', 'init', '--quiet'], root);
  return root;
}

async function runCli(root: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(args, {
    cwd: root,
    packageRoot: PACKAGE_ROOT,
    environment: {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function writeSource(
  root: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const full = path.join(root, relativePath);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  return full;
}

async function lintFiles(root: string, files: readonly string[]) {
  const { exitCode, stdout, stderr } = await runProcess(
    [
      path.join(root, 'node_modules/.bin/biome'),
      'lint',
      '--reporter=github',
      '--max-diagnostics=none',
      '--only=plugin',
      '--only=style/noRestrictedImports',
      ...files,
    ],
    root,
  );
  const output = `${stdout}${stderr}`;
  const diagnostics = output
    .split('\n')
    .filter((line) => line.startsWith('::error ') || line.startsWith('::warning '));
  return { exitCode, output, diagnostics };
}

describe('rules.aiProviders schema validation', () => {
  const passportWith = (aiProviders: unknown) =>
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'acme/ai-sample' },
      rules: { biomeProfile: 'strict', aiProviders },
    });

  test('accepts concrete gatewayPaths (with or without /**), test override, and extra restrictions', () => {
    const valid = passportWith({
      gatewayPaths: ['src/ai/**', 'packages/worker/src/ai', 'src/gateway.ts'],
      allowDirectInTests: true,
      extraPackages: ['@custom-ai/*'],
      extraProviderUrls: ['api.custom-ai.example', 'https://proxy.example.com/v1/'],
    });
    expect(parsePassport({ text: valid, root: '/repo' }).rules?.aiProviders).toEqual({
      gatewayPaths: ['src/ai/**', 'packages/worker/src/ai', 'src/gateway.ts'],
      allowDirectInTests: true,
      extraPackages: ['@custom-ai/*'],
      extraProviderUrls: ['api.custom-ai.example', 'https://proxy.example.com/v1/'],
    });
    expect(
      parsePassportForCatalog({ text: valid, root: '/repo' }).rules?.aiProviders,
    ).toBeDefined();
  });

  test('refuses root wildcards, traversal, empty gatewayPaths, unknown keys, and wildcard URLs', () => {
    const rejected: unknown[] = [
      { gatewayPaths: [] },
      { gatewayPaths: ['**'] },
      { gatewayPaths: ['./**'] },
      { gatewayPaths: ['.'] },
      { gatewayPaths: ['/abs/ai'] },
      { gatewayPaths: ['../ai'] },
      { gatewayPaths: ['src/**/ai'] },
      { gatewayPaths: ['src/ai'], extraProviderUrls: ['not-a-host'] },
      { gatewayPaths: ['src/ai'], extraProviderUrls: ['.*'] },
      { gatewayPaths: ['src/ai'], unknownKey: true },
    ];
    for (const candidate of rejected) {
      expect(() =>
        parsePassport({ text: passportWith(candidate), root: '/repo' }),
      ).toThrow();
    }
  });

  test('refuses declaring rules.aiProviders without rules.biomeProfile', async () => {
    const root = await createRepo({ aiProviders: { gatewayPaths: ['src/ai/**'] } });
    await expect(readPolicyDeclaration(root)).rejects.toThrow(
      /without rules\.biomeProfile/,
    );
  });
});

describe('rules.aiProviders physical gate', () => {
  test('projects without rules.aiProviders incur zero findings (opt-in without breaking existing repos)', async () => {
    const root = await createRepo({});
    expect((await runCli(root, 'connect')).code).toBe(0);
    const domain = await writeSource(
      root,
      'src/domain/legacy.ts',
      `import OpenAI from 'openai';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
export async function run(model: string) {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  return { OpenAI, createOpenRouterProvider, ok: model.includes('gpt-4o-mini-tts') };
}
`,
    );
    const result = await lintFiles(root, [domain]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.diagnostics).toEqual([]);
  });

  test('blocks direct provider imports, raw URLs, and model heuristics outside gatewayPaths while allowing them inside', async () => {
    const root = await createRepo({
      aiProviders: {
        gatewayPaths: ['src/ai/**'],
        extraPackages: ['@custom-ai/*'],
        extraProviderUrls: ['api.custom-ai.example'],
      },
    });
    const connected = await runCli(root, 'connect');
    expect(connected.err).toBe('');
    expect(connected.code).toBe(0);
    expect((await runCli(root, 'policy')).code).toBe(0);

    // Violations outside gatewayPaths: all 3 classes must fail with actionable diagnostics.
    const badImports = await writeSource(
      root,
      'src/domain/bad-imports.ts',
      `import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { createOpenAI } from '@ai-sdk/openai';
import { OpenRouter } from '@openrouter/sdk';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
import { createElevenLabs } from 'stitchkit/voice/elevenlabs';
import { createCustom } from '@custom-ai/client';
const legacy = require('elevenlabs');
const leaf = require('stitchkit/agent-runtime/anthropic');
export { OpenAI, Anthropic, createOpenAI, OpenRouter, createOpenRouterProvider, createElevenLabs, createCustom, legacy, leaf };
`,
    );
    const badUrls = await writeSource(
      root,
      'src/domain/bad-urls.ts',
      `export async function callRaw(voiceId: string) {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  await fetch(\`https://api.elevenlabs.io/v1/text-to-speech/\${voiceId}\`);
  await fetch('https://api.openai.com/v1/audio/speech');
  await fetch('https://api.anthropic.com/v1/messages');
  await fetch('https://api.replicate.com/v1/predictions');
  await fetch('https://queue.fal.run/fal-ai/flux');
  await fetch('https://generativelanguage.googleapis.com/v1/models');
  await fetch('https://api.custom-ai.example/v1/generate');
}
`,
    );
    const badHeuristics = await writeSource(
      root,
      'src/domain/bad-heuristics.ts',
      `export function supportsInstructions(model: string, cfg: { modelId: string; modelName: string }) {
  const a = model.includes('gpt-4o-mini-tts');
  const b = cfg.modelId.startsWith('claude-');
  const c = model.toLowerCase().includes('gemini');
  const d = cfg.modelName.endsWith('-tts');
  return a || b || c || d;
}
`,
    );

    // Clean domain module: neutral StitchKit contracts, plural array `.includes`, non-URL text, and format delimiter checks.
    const cleanDomain = await writeSource(
      root,
      'src/domain/clean.ts',
      `import { createAiRouter } from 'stitchkit/ai';
import { createRuntime } from 'stitchkit/agent-runtime';
import { createVoice } from 'stitchkit/voice';
import { createSpend } from 'stitchkit/spend';
export async function ok(model: string, models: string[], query: string) {
  await fetch('https://example.com/health');
  const docNote = 'configure openrouter.ai/api inside gateway';
  const inCatalog = models.includes(model);
  const hasProvider = model.includes('/');
  const matchesQuery = model.toLowerCase().includes(query);
  // biome-ignore lint/plugin: deliberate single-line suppression when matching a known model prefix
  const allowedOverride = model.startsWith('gpt-');
  return { createAiRouter, createRuntime, createVoice, createSpend, docNote, inCatalog, hasProvider, matchesQuery, allowedOverride };
}
`,
    );

    // Gateway module inside declared `gatewayPaths`: all 3 classes are permitted here.
    const insideGateway = await writeSource(
      root,
      'src/ai/providers/openrouter.ts',
      `import OpenAI from 'openai';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
const legacy = require('replicate');
export async function invoke(model: string, voiceId: string) {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  await fetch(\`https://api.elevenlabs.io/v1/text-to-speech/\${voiceId}\`);
  const tts = model.includes('gpt-4o-mini-tts') || model.startsWith('claude-');
  return { OpenAI, createOpenRouterProvider, legacy, tts };
}
`,
    );

    const badImportResult = await lintFiles(root, [badImports]);
    expect(badImportResult.exitCode).not.toBe(0);
    expect(badImportResult.diagnostics).toHaveLength(9);
    expect(badImportResult.output).toContain('rules.aiProviders.gatewayPaths');

    const badUrlResult = await lintFiles(root, [badUrls]);
    expect(badUrlResult.exitCode).not.toBe(0);
    expect(badUrlResult.diagnostics).toHaveLength(8);
    expect(badUrlResult.output).toContain('hardcoding provider API URLs');

    const badHeuristicResult = await lintFiles(root, [badHeuristics]);
    expect(badHeuristicResult.exitCode).not.toBe(0);
    expect(badHeuristicResult.diagnostics).toHaveLength(4);
    expect(badHeuristicResult.output).toContain('branching on model name substrings');

    const cleanResult = await lintFiles(root, [cleanDomain, insideGateway]);
    expect(cleanResult.exitCode, cleanResult.output).toBe(0);
    expect(cleanResult.diagnostics).toEqual([]);
  });

  test('allowDirectInTests lifts AI provider bans in tests while preserving MCP and product-code boundaries', async () => {
    const root = await createRepo({
      boundaries: {
        uiPrimitives: [],
        mcpAdapter: ['src/adapters/mcp'],
        apiPathPrefix: null,
      },
      aiProviders: {
        gatewayPaths: ['src/ai/**'],
        allowDirectInTests: true,
      },
    });
    expect((await runCli(root, 'connect')).code).toBe(0);

    const domainTest = await writeSource(
      root,
      'src/domain/feature.test.ts',
      `import OpenAI from 'openai';
export async function testHelper(model: string) {
  await fetch('https://api.openai.com/v1/responses');
  return { OpenAI, flag: model.startsWith('gpt-') };
}
`,
    );
    // Test file inside mcpAdapter must keep BOTH its MCP exemption AND its allowDirectInTests AI exemption.
    const mcpTest = await writeSource(
      root,
      'src/adapters/mcp/client.test.ts',
      `import { Server } from '@modelcontextprotocol/sdk';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
export { Server, createOpenRouterProvider };
`,
    );
    // Non-test file inside mcpAdapter still cannot import AI providers.
    const mcpProd = await writeSource(
      root,
      'src/adapters/mcp/server.ts',
      `import { Server } from '@modelcontextprotocol/sdk';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
export { Server, createOpenRouterProvider };
`,
    );

    const allowed = await lintFiles(root, [domainTest, mcpTest]);
    expect(allowed.exitCode, allowed.output).toBe(0);
    expect(allowed.diagnostics).toEqual([]);

    const refused = await lintFiles(root, [mcpProd]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.diagnostics).toHaveLength(1);
    expect(refused.output).toContain('rules.aiProviders.gatewayPaths');
  });

  test('adding rules.aiProviders without regenerating plugins is caught immediately by devkit quality policy', async () => {
    const root = await createRepo({});
    expect((await runCli(root, 'connect')).code).toBe(0);
    expect((await runCli(root, 'policy')).code).toBe(0);

    // Enable aiProviders in .passport.json without regenerating .devkit/plugins.
    await writeFile(
      path.join(root, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: { repositoryId: 'acme/ai-sample' },
          rules: {
            scan: { roots: ['src'] },
            biomeProfile: 'strict',
            aiProviders: { gatewayPaths: ['src/ai/**'] },
          },
        },
        null,
        2,
      )}\n`,
    );
    const stale = await runCli(root, 'policy');
    expect(stale.code).toBe(1);
    expect(stale.err).toContain('restricted-imports.json');
    expect(stale.err).toContain('stitchkit-consumer-contract.grit');

    // Re-running `devkit quality connect` regenerates both and restores green policy.
    expect((await runCli(root, 'connect')).code).toBe(0);
    expect((await runCli(root, 'policy')).code).toBe(0);
  });

  test('devkit quality check fails on an AI provider violation outside gatewayPaths and passes when moved inside', async () => {
    const root = await createRepo({
      aiProviders: { gatewayPaths: ['src/ai/**'] },
    });
    await symlink(
      path.join(WORKSPACE, 'node_modules/.bin/tsc'),
      path.join(root, 'node_modules/.bin/tsc'),
    );
    await symlink(
      path.join(WORKSPACE, 'node_modules/typescript'),
      path.join(root, 'node_modules/typescript'),
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'ai-sample', private: true, exports: { '.': './src/index.ts' } }, null, 2)}\n`,
    );
    await writeFile(
      path.join(root, 'tsconfig.json'),
      '{\n  "compilerOptions": {\n    "noEmit": true,\n    "strict": true\n  },\n  "include": ["src"]\n}\n',
    );
    await writeSource(
      root,
      'src/domain/feature.ts',
      `export function checkModel(model: string): boolean {
  return model.includes('gpt-4o-mini-tts');
}
`,
    );
    await writeSource(
      root,
      'src/index.ts',
      `import { checkModel } from './domain/feature.ts';

export function runEntry(model: string): boolean {
  return checkModel(model);
}
`,
    );
    expect((await runCli(root, 'connect')).code).toBe(0);

    const failing = await runCli(root, 'check');
    expect(failing.code).toBe(1);
    expect(`${failing.out}\n${failing.err}`).toContain('❌ quality: biome failed');
    expect(`${failing.out}\n${failing.err}`).toContain(
      'branching on model name substrings',
    );

    // Moving the provider-specific check inside declared gatewayPaths turns `devkit quality check` green.
    await writeSource(
      root,
      'src/ai/catalog.ts',
      `export function checkModel(model: string): boolean {
  return model.includes('gpt-4o-mini-tts');
}
`,
    );
    await writeSource(
      root,
      'src/domain/feature.ts',
      `import { checkModel } from '../ai/catalog.ts';

export function runCheck(model: string): boolean {
  return checkModel(model);
}
`,
    );
    await writeSource(
      root,
      'src/index.ts',
      `import { runCheck } from './domain/feature.ts';

export function runEntry(model: string): boolean {
  return runCheck(model);
}
`,
    );
    const passing = await runCli(root, 'check');
    expect(passing.code, `${passing.out}\n${passing.err}`).toBe(0);
    expect(passing.out).toContain('✅ quality:');
  });

  test('allowDirectInTests composes with restrictedImports test globs (*.test.ts and **/*.test.ts) and all 5 test patterns under directories', async () => {
    for (const testGlob of ['*.test.ts', '**/*.test.ts'] as const) {
      // Unit check on override ordering and union exemptions.
      const MaterialisedSchema = z.object({
        overrides: z.array(
          z.object({
            includes: z.array(z.string()),
            linter: z.object({
              rules: z.object({
                style: z.object({
                  noRestrictedImports: z.object({
                    options: z.object({
                      patterns: z.array(z.object({ group: z.array(z.string()) })),
                    }),
                  }),
                }),
              }),
            }),
          }),
        ),
      });
      const materialised = MaterialisedSchema.parse(
        materialiseRestrictedImports({
          biomeProfile: 'strict',
          deferred: {},
          boundaries: {
            uiPrimitives: [],
            mcpAdapter: [],
            apiPathPrefix: null,
            restrictedImports: [
              {
                group: ['@/lib/db'],
                message: 'Import the database only inside services.',
                except: ['packages/backend/src/services', testGlob],
              },
            ],
          },
          aiProviders: {
            gatewayPaths: ['packages/backend/src/services/ai/providers/**'],
            allowDirectInTests: true,
          },
        }),
      );
      const broadIdx = materialised.overrides.findIndex((o) =>
        o.includes.includes('**/*.test.*'),
      );
      const narrowIdx = materialised.overrides.findIndex((o) =>
        o.includes.includes('**/*.test.ts'),
      );
      expect(broadIdx).toBeGreaterThanOrEqual(0);
      expect(narrowIdx).toBeGreaterThan(broadIdx);
      const narrowGroups =
        materialised.overrides[
          narrowIdx
        ]?.linter.rules.style.noRestrictedImports.options.patterns.flatMap(
          (p) => p.group,
        ) ?? [];
      expect(narrowGroups).not.toContain('@/lib/db');
      expect(narrowGroups).not.toContain('openai');
      const serviceTests = materialised.overrides.find((o) =>
        o.includes.includes('**/packages/backend/src/services/**/test/**'),
      );
      expect(serviceTests?.includes).toEqual(
        AI_PROVIDER_TEST_GLOBS.map((glob) => `**/packages/backend/src/services/${glob}`),
      );

      // Real Biome execution against nested and root test files plus product-code red controls.
      const root = await createRepo({
        boundaries: {
          uiPrimitives: [],
          mcpAdapter: [],
          apiPathPrefix: null,
          restrictedImports: [
            {
              group: ['@/lib/db'],
              message: 'Import the database only inside services.',
              except: ['packages/backend/src/services', testGlob],
            },
          ],
        },
        aiProviders: {
          gatewayPaths: ['packages/backend/src/services/ai/providers/**'],
          allowDirectInTests: true,
        },
      });
      expect((await runCli(root, 'connect')).code).toBe(0);

      const nestedIntegrationTest = await writeSource(
        root,
        'packages/backend/src/transport/api.integration.test.ts',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
import { createOpenRouterProvider } from 'stitchkit/ai/openrouter';
export { prisma, OpenAI, createOpenRouterProvider };
`,
      );
      const rootTest = await writeSource(
        root,
        'root.test.ts',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
export { prisma, OpenAI };
`,
      );
      const serviceTestDir = await writeSource(
        root,
        'packages/backend/src/services/test/helper.ts',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
export { prisma, OpenAI };
`,
      );
      const serviceTestsDir = await writeSource(
        root,
        'packages/backend/src/services/tests/helper.ts',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
export { prisma, OpenAI };
`,
      );
      const prodTransport = await writeSource(
        root,
        'packages/backend/src/transport/api.ts',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
export { prisma, OpenAI };
`,
      );
      const tsxTest = await writeSource(
        root,
        'packages/backend/src/transport/widget.test.tsx',
        `import { prisma } from '@/lib/db';
import OpenAI from 'openai';
export { prisma, OpenAI };
`,
      );

      const allowed = await lintFiles(root, [
        nestedIntegrationTest,
        rootTest,
        serviceTestDir,
        serviceTestsDir,
      ]);
      expect(allowed.exitCode, allowed.output).toBe(0);
      expect(allowed.diagnostics).toEqual([]);

      // Red control 1: non-test transport file still fails on BOTH @/lib/db and openai.
      const prodResult = await lintFiles(root, [prodTransport]);
      expect(prodResult.exitCode).not.toBe(0);
      expect(prodResult.diagnostics).toHaveLength(2);
      expect(prodResult.output).toContain('Import the database only inside services.');
      expect(prodResult.output).toContain('rules.aiProviders.gatewayPaths');

      // Red control 2: .test.tsx exempts AI (via **/*.test.*) but still enforces @/lib/db (only *.test.ts was exempted).
      const tsxResult = await lintFiles(root, [tsxTest]);
      expect(tsxResult.exitCode).not.toBe(0);
      expect(tsxResult.diagnostics).toHaveLength(1);
      expect(tsxResult.output).toContain('Import the database only inside services.');
    }
  });

  test('allowDirectInTests exempts *.test-support.* and *.fixture.* helpers without listing them in gatewayPaths', async () => {
    const rootAllowed = await createRepo({
      aiProviders: {
        gatewayPaths: ['src/ai/**'],
        allowDirectInTests: true,
      },
    });
    expect((await runCli(rootAllowed, 'connect')).code).toBe(0);

    const testSupport = await writeSource(
      rootAllowed,
      'packages/hub/src/agent-chat/runtime.test-support.ts',
      `import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';
import OpenAI from 'openai';
export async function makeRuntime(model: string) {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  return { createAiSdkAgent, OpenAI, flag: model.includes('gpt-4o') };
}
`,
    );
    const fixtureFile = await writeSource(
      rootAllowed,
      'packages/hub/src/voice/agent.fixture.ts',
      `import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';
const legacy = require('elevenlabs');
export async function makeFixture(modelId: string) {
  await fetch('https://api.elevenlabs.io/v1/text-to-speech/demo');
  return { createAiSdkAgent, legacy, fast: modelId.startsWith('claude-') };
}
`,
    );
    // Red control 1: non-helper product modules with similar words stay forbidden even when allowDirectInTests is true.
    const prodSupport = await writeSource(
      rootAllowed,
      'packages/hub/src/agent-chat/runtime.support.ts',
      `import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';
export async function call(model: string) {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  return { createAiSdkAgent, flag: model.includes('gpt-4o') };
}
`,
    );
    const prodFixtureWord = await writeSource(
      rootAllowed,
      'packages/hub/src/voice/fixture-loader.ts',
      `import OpenAI from 'openai';
export { OpenAI };
`,
    );

    const allowedResult = await lintFiles(rootAllowed, [testSupport, fixtureFile]);
    expect(allowedResult.exitCode, allowedResult.output).toBe(0);
    expect(allowedResult.diagnostics).toEqual([]);

    const refusedSupport = await lintFiles(rootAllowed, [prodSupport]);
    expect(refusedSupport.exitCode).not.toBe(0);
    expect(refusedSupport.diagnostics).toHaveLength(3);

    const refusedLoader = await lintFiles(rootAllowed, [prodFixtureWord]);
    expect(refusedLoader.exitCode).not.toBe(0);
    expect(refusedLoader.diagnostics).toHaveLength(1);

    // Red control 2: without allowDirectInTests, both *.test-support.ts and *.fixture.ts are refused.
    const rootStrict = await createRepo({
      aiProviders: { gatewayPaths: ['src/ai/**'] },
    });
    expect((await runCli(rootStrict, 'connect')).code).toBe(0);
    const strictSupport = await writeSource(
      rootStrict,
      'packages/hub/src/agent-chat/runtime.test-support.ts',
      `import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';
export { createAiSdkAgent };
`,
    );
    const strictFixture = await writeSource(
      rootStrict,
      'packages/hub/src/voice/agent.fixture.ts',
      `import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';
export { createAiSdkAgent };
`,
    );
    const strictResult = await lintFiles(rootStrict, [strictSupport, strictFixture]);
    expect(strictResult.exitCode).not.toBe(0);
    expect(strictResult.diagnostics).toHaveLength(2);
  });

  test('rules.scan.outside paths are excluded from aiProviders checks without weakening product code or repos without aiProviders', async () => {
    // Opt-in control: rules.scan.outside does not alter restricted-imports when rules.aiProviders is absent.
    const withoutAi = materialiseRestrictedImports({
      biomeProfile: 'strict',
      deferred: {},
      boundaries: {
        uiPrimitives: [],
        mcpAdapter: [],
        apiPathPrefix: null,
      },
      scanOutside: ['data/projects/frozen'],
    });
    expect(JSON.stringify(withoutAi)).not.toContain('data/projects/frozen');

    // End-to-end devkit quality check with rules.scan.outside + rules.aiProviders.
    const root = await createRepo({
      scan: {
        roots: ['src'],
        outside: [{ path: 'data/projects/frozen', reason: 'frozen archival copy' }],
      },
      aiProviders: {
        gatewayPaths: ['src/ai/**'],
        allowDirectInTests: true,
      },
    });
    await symlink(
      path.join(WORKSPACE, 'node_modules/.bin/tsc'),
      path.join(root, 'node_modules/.bin/tsc'),
    );
    await symlink(
      path.join(WORKSPACE, 'node_modules/typescript'),
      path.join(root, 'node_modules/typescript'),
    );
    await writeFile(
      path.join(root, 'package.json'),
      `${JSON.stringify(
        {
          name: 'ai-outside-sample',
          private: true,
          exports: { '.': './src/index.ts' },
          dependencies: { openai: '1.0.0', stitchkit: '1.0.0' },
        },
        null,
        2,
      )}\n`,
    );
    await writeFile(
      path.join(root, 'tsconfig.json'),
      '{\n  "compilerOptions": {\n    "noEmit": true,\n    "strict": true\n  },\n  "include": ["src"]\n}\n',
    );
    await writeSource(
      root,
      'data/projects/frozen/legacy.ts',
      `import OpenAI from 'openai';
import { createAiSdkAgent } from 'stitchkit/agent-runtime/ai-sdk';

export async function frozenLegacy(model: string): Promise<{
  OpenAI: typeof OpenAI;
  createAiSdkAgent: typeof createAiSdkAgent;
  flag: boolean;
}> {
  await fetch('https://openrouter.ai/api/v1/chat/completions');
  return { OpenAI, createAiSdkAgent, flag: model.includes('gpt-4o') };
}
`,
    );
    expect((await runCli(root, 'connect')).code).toBe(0);
    expect((await runCli(root, 'policy')).code).toBe(0);

    const passing = await runCli(root, 'check');
    expect(passing.code, `${passing.out}\n${passing.err}`).toBe(0);
    expect(passing.out).toContain('✅ quality:');

    // Red control: a product file outside both rules.scan.outside and gatewayPaths still fails devkit quality check.
    await writeSource(
      root,
      'src/domain/leak.ts',
      `export function leakedCheck(model: string): boolean {
  return model.includes('gpt-4o-mini-tts');
}
`,
    );
    await writeSource(
      root,
      'src/index.ts',
      `import { leakedCheck } from './domain/leak.ts';

export function runEntry(model: string): boolean {
  return leakedCheck(model);
}
`,
    );
    const failing = await runCli(root, 'check');
    expect(failing.code).toBe(1);
    expect(`${failing.out}\n${failing.err}`).toContain('❌ quality: biome failed');
    expect(`${failing.out}\n${failing.err}`).toContain(
      'branching on model name substrings',
    );
  });

  test('does not trigger false positives on JWT claim namespaces, delimiter checks, free-tier suffixes, or neutral UI labels', async () => {
    const root = await createRepo({
      aiProviders: { gatewayPaths: ['src/ai/**'] },
    });
    expect((await runCli(root, 'connect')).code).toBe(0);

    // 4 real-world negative regressions plus word-boundary controls: all must produce zero diagnostics.
    const cleanRegressions = await writeSource(
      root,
      'src/domain/regressions.ts',
      `const OPENAI_JWT_AUTH_CLAIM = 'https://api.openai.com/auth';

export function inspectTokenAndLabels(
  claims: Record<string, unknown>,
  model: string,
  input: { model: string },
  query: string,
) {
  const auth = claims['https://api.openai.com/auth'] ?? claims[OPENAI_JWT_AUTH_CLAIM];
  const lacksSlash = !model.includes('/');
  const freeTier = model.endsWith('-free');
  const nonSynthetic = !model.startsWith('<');
  const isDefaultPicker = input.model.startsWith('Default');
  const profileWord = model.includes('profile') || model.includes('minimal');
  const dynamicFilter = model.toLowerCase().includes(query);
  return {
    auth,
    lacksSlash,
    freeTier,
    nonSynthetic,
    isDefaultPicker,
    profileWord,
    dynamicFilter,
  };
}
`,
    );

    // Red control beside the regressions: real API endpoint and vendor/model/capability sniffing still fail.
    const realSniffing = await writeSource(
      root,
      'src/domain/real-sniffing.ts',
      `export async function badSniffing(model: string, input: { model: string }) {
  await fetch('https://api.openai.com/v1/responses');
  return [
    model.includes('gpt'),
    model.startsWith('claude-'),
    model.includes('sonnet'),
    model.includes('opus'),
    model.includes('haiku'),
    model.includes('gemini'),
    model.includes('whisper'),
    model.includes('elevenlabs'),
    model.includes('mistral'),
    model.includes('llama'),
    model.includes('qwen'),
    model.includes('deepseek'),
    model.includes('grok'),
    model.includes('reasoning'),
    model.includes('vision'),
    model.endsWith('-mini'),
    model.endsWith('-pro'),
    model.includes('flash'),
    input.model.startsWith('o3-'),
  ];
}
`,
    );

    const cleanResult = await lintFiles(root, [cleanRegressions]);
    expect(cleanResult.exitCode, cleanResult.output).toBe(0);
    expect(cleanResult.diagnostics).toEqual([]);

    const badResult = await lintFiles(root, [realSniffing]);
    expect(badResult.exitCode).not.toBe(0);
    expect(badResult.diagnostics).toHaveLength(20);
  });
});
