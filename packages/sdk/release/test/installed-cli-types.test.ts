import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import workspaceMetadata from '../../../../package.json';
import { packSdkArtifact } from '../../../../test/fixtures/pack-sdk-artifact.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { withCompilerSlot } from '../../src/compiler-admission.ts';
import { compilerThreadArguments } from '../../src/compiler-threads.ts';

const tempRoot = temporaryRoots();

async function run(command: readonly [string, ...string[]], cwd: string) {
  return runProcess(command, cwd, { exact: true, timeoutMs: 115_000 });
}

async function requireSuccess(command: readonly [string, ...string[]], cwd: string) {
  const result = await run(command, cwd);
  if (result.exitCode !== 0)
    throw new Error(`${command.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result;
}

test('prepared DevKit terminal CLI uses its owned declarations and grammar without application peers', async () => {
  const root = await tempRoot('devkit-cli-types-');
  const archives = path.join(root, 'archives');
  const consumer = path.join(root, 'consumer');
  await mkdir(archives);
  await mkdir(consumer);
  const artifact = await packSdkArtifact(
    path.resolve(import.meta.dir, '../..'),
    archives,
  );
  await writeFile(
    path.join(consumer, 'package.json'),
    JSON.stringify({
      name: 'devkit-cli-consumer',
      private: true,
      type: 'module',
      dependencies: { stitchdevkit: `file:${artifact.archivePath}` },
      devDependencies: {
        '@types/bun': workspaceMetadata.devDependencies['@types/bun'],
        '@types/node': '26.6.4',
        typescript: workspaceMetadata.devDependencies.typescript,
      },
    }),
  );
  await requireSuccess(
    [process.execPath, 'install', '--ignore-scripts', '--prefer-offline'],
    consumer,
  );
  const toolRoot = path.join(consumer, 'node_modules/stitchdevkit');
  const verificationEntry = path.join(toolRoot, 'verify.ts');
  expect(Bun.resolveSync('stitchkit/cli', toolRoot)).toBeTruthy();
  expect(Bun.resolveSync('zod', toolRoot)).toBeTruthy();
  // The MCP verifier is a client: the tool owns the client package, not the server-carrying SDK.
  expect(Bun.resolveSync('@modelcontextprotocol/client', toolRoot)).toBeTruthy();
  for (const retired of ['@stitchdevkit/release', '@stitchdevkit/quality'])
    expect(
      await Bun.file(
        path.join(consumer, 'node_modules', retired, 'package.json'),
      ).exists(),
    ).toBe(false);
  for (const unwanted of [
    'stitchkit-tui',
    'ai',
    '@ai-sdk/provider',
    '@modelcontextprotocol/sdk',
    'express',
    'hono',
  ])
    for (const dependencyRoot of [consumer, toolRoot])
      expect(
        await Bun.file(
          path.join(dependencyRoot, 'node_modules', unwanted, 'package.json'),
        ).exists(),
      ).toBe(false);
  await writeFile(
    path.join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2023',
        module: 'Preserve',
        moduleResolution: 'Bundler',
        lib: ['ES2023', 'DOM'],
        strict: true,
        noUncheckedIndexedAccess: true,
        noUnusedLocals: true,
        skipLibCheck: false,
        types: ['bun'],
        noEmit: true,
      },
      include: [verificationEntry],
    }),
  );
  const source = [
    "import { defineCliCommand, type CliConfig } from 'stitchkit/cli';",
    "import { z } from 'zod';",
    "import type { runTerminalCli as TerminalRunner } from './types/release/src/terminal/terminal-cli.js';",
    // The internal probe resolves the tool's ordinary dependencies through their owning export maps.
    "const terminalEntry = './release/src/terminal/terminal-cli.js';",
    'const { runTerminalCli }: { runTerminalCli: typeof TerminalRunner } = await import(terminalEntry);',
    'let calls = 0;',
    'let stdout = "";',
    'let stderr = "";',
    'let exitCode = -1;',
    'const command = defineCliCommand({',
    'name: "read", description: "Read a fixture.",',
    'input: z.strictObject({ target: z.string() }),',
    'output: z.strictObject({ target: z.string() }),',
    'handler: ({ input }) => { calls += 1; return { target: input.target }; },',
    'present: ({ result, options }) => options.json ? JSON.stringify(result) + "\\n" : "Identity · " + result.target + "\\n",',
    'exitCode: () => 3,',
    '});',
    'const config: CliConfig = {',
    'name: "fixture", version: "1.0.0", commands: [command],',
    'commandSettings: { read: { positionals: ["target"] } }, argv: Bun.argv.slice(2),',
    'stdout: (value) => { stdout += value; },',
    'stderr: (value) => { stderr += value; },',
    'exit: (value) => { exitCode = value; },',
    '};',
    'await runTerminalCli(config);',
    'console.log(JSON.stringify({ calls, stdout, stderr, exitCode }));',
  ].join('\n');
  await writeFile(verificationEntry, source);
  const compiler = path.join(consumer, 'node_modules/typescript/bin/tsc');
  const typecheck: [string, ...string[]] = [
    process.execPath,
    compiler,
    '-p',
    'tsconfig.json',
    ...compilerThreadArguments(),
  ];
  await withCompilerSlot(() => requireSuccess(typecheck, consumer));
  const invoke = async (args: string[]) => {
    const result = await requireSuccess(
      [process.execPath, '--no-install', verificationEntry, ...args],
      consumer,
    );
    return JSON.parse(result.stdout);
  };
  expect(await invoke(['read', 'app'])).toEqual({
    calls: 1,
    stdout: 'Identity · app\n',
    stderr: '',
    exitCode: 3,
  });
  expect(await invoke(['read', 'app', '--json'])).toEqual({
    calls: 1,
    stdout: '{"target":"app"}\n',
    stderr: '',
    exitCode: 3,
  });
  for (const args of [['--help'], ['read', '--help'], ['--version']]) {
    const result = await invoke(args);
    expect(result.calls).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(0);
  }
  const invalid = await invoke(['read', 'app', '--unknown']);
  expect(invalid.calls).toBe(0);
  expect(invalid.exitCode).toBe(2);
  expect(invalid.stderr).toContain('unknown');
  await writeFile(
    verificationEntry,
    source.replace('return { target: input.target };', 'return { target: 123 };'),
  );
  const rejected = await run(typecheck, consumer);
  expect([1, 2]).toContain(rejected.exitCode);
  expect(rejected.stdout + rejected.stderr).toContain('verify.ts');
  expect(rejected.stdout + rejected.stderr).toContain('number');
  expect(rejected.stdout + rejected.stderr).toContain('string');
}, 180_000);
