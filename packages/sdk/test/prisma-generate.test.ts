import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { DevkitCliOutputSchemas } from '../release/src/cli/schemas.ts';
import { runDevkitCli } from '../release/src/devkit-cli.ts';
import { writeFileExactMode } from '../src/exact-mode-file.ts';
import { generatePrismaClient } from '../src/prisma/generate.ts';
import {
  parsePrismaGenerators,
  resolvePrismaWorkspace,
  stripPrismaComments,
} from '../src/prisma/schema-inspect.ts';
import {
  PRISMA_FINGERPRINT_FILENAME,
  planPrismaClientSync,
} from '../src/prisma/sync-plan.ts';
import { runPrismaCli } from '../src/prisma-cli.ts';

const tempRoot = temporaryRoots();

async function installFakePrismaBinary(input: {
  readonly binDir: string;
  readonly counterFile: string;
}): Promise<void> {
  await mkdir(input.binDir, { recursive: true });
  const scriptPath = path.join(input.binDir, 'prisma');
  const script = `#!/usr/bin/env bun
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const args = Bun.argv.slice(2);
if (args[0] !== 'generate') {
  console.error('unexpected command:', args.join(' '));
  process.exit(1);
}
const configIdx = args.indexOf('--config');
if (configIdx === -1 || !args[configIdx + 1]) {
  console.error('missing --config');
  process.exit(1);
}
const configPath = path.resolve(args[configIdx + 1]);
const mod = await import(configPath);
const schemaRel = mod.default?.schema;
if (typeof schemaRel !== 'string') {
  console.error('config missing schema');
  process.exit(1);
}
const schemaAbs = path.resolve(path.dirname(configPath), schemaRel);
const schemaFiles = [];
const stat = await Bun.file(schemaAbs).exists();
if (stat) {
  schemaFiles.push(schemaAbs);
} else {
  for (const name of (await readdir(schemaAbs)).sort()) {
    if (name.endsWith('.prisma')) schemaFiles.push(path.join(schemaAbs, name));
  }
}

let outputDir = null;
const models = [];
for (const file of schemaFiles) {
  const text = await readFile(file, 'utf8');
  const outMatch = /\\boutput\\s*=\\s*"([^"]+)"/.exec(text);
  if (outMatch?.[1]) outputDir = path.resolve(path.dirname(file), outMatch[1]);
  for (const m of text.matchAll(/^\\s*model\\s+([A-Za-z0-9_]+)/gm)) {
    if (m[1]) models.push(m[1]);
  }
}
if (!outputDir) {
  console.error('no output found in schema');
  process.exit(1);
}

const counterPath = ${JSON.stringify(input.counterFile)};
const prevCount = Number((await readFile(counterPath, 'utf8').catch(() => '0')).trim() || '0');
await writeFile(counterPath, String(prevCount + 1));

await mkdir(path.join(outputDir, 'models'), { recursive: true });
for (const model of models.sort()) {
  await writeFile(
    path.join(outputDir, 'models', model + '.ts'),
    'export interface ' + model + 'Record { id: string; }\\n',
  );
}
await writeFile(
  path.join(outputDir, 'client.ts'),
  models.sort().map((m) => 'export type { ' + m + 'Record } from "./models/' + m + '";').join('\\n') + '\\n',
);
`;
  await writeFile(scriptPath, script, 'utf8');
  await chmod(scriptPath, 0o755);
}

async function seedPrismaPackage(input: {
  readonly root: string;
  readonly pkgRel: string;
  readonly schemaRel?: string;
  readonly schemaContent: string;
  readonly counterFile: string;
  readonly prismaVersion?: string;
  readonly multiFile?: Readonly<Record<string, string>>;
}): Promise<string> {
  const pkgRoot = path.join(input.root, input.pkgRel);
  const schemaRel = input.schemaRel ?? 'schema.prisma';
  await mkdir(path.dirname(path.join(pkgRoot, schemaRel)), { recursive: true });
  await writeFile(path.join(pkgRoot, schemaRel), input.schemaContent, 'utf8');
  if (input.multiFile) {
    for (const [rel, body] of Object.entries(input.multiFile)) {
      const target = path.join(pkgRoot, rel);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body, 'utf8');
    }
  }
  await writeFile(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({ name: '@test/db', type: 'module' }, null, 2),
    'utf8',
  );
  await writeFile(
    path.join(pkgRoot, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
    'utf8',
  );
  const version = input.prismaVersion ?? '7.10.1';
  for (const dep of ['prisma', '@prisma/client']) {
    const depDir = path.join(pkgRoot, 'node_modules', dep);
    await mkdir(depDir, { recursive: true });
    await writeFile(
      path.join(depDir, 'package.json'),
      JSON.stringify({ name: dep, version }),
      'utf8',
    );
  }
  await installFakePrismaBinary({
    binDir: path.join(pkgRoot, 'node_modules/.bin'),
    counterFile: input.counterFile,
  });
  return pkgRoot;
}

describe('Prisma schema inspection and sync planning', () => {
  test('stripPrismaComments and parsePrismaGenerators ignore comments and preserve quoted strings', () => {
    const schema = `
      // generator ignored { provider = "fake" output = "./bad" }
      /* generator blockIgnored { provider = "fake2" output = "./bad2" } */
      generator client {
        provider = "prisma-client" // inline comment
        output   = "./src/generated"
      }
      generator json {
        provider = "prisma-json-types-generator"
      }
      model Note {
        id  String @id
        url String @default("https://example.com//keep")
      }
    `;
    expect(stripPrismaComments(schema)).toContain('https://example.com//keep');
    const parsed = parsePrismaGenerators(schema, 'schema.prisma');
    expect(parsed).toEqual([
      {
        name: 'client',
        provider: 'prisma-client',
        output: './src/generated',
        schemaFile: 'schema.prisma',
      },
      {
        name: 'json',
        provider: 'prisma-json-types-generator',
        output: null,
        schemaFile: 'schema.prisma',
      },
    ]);
  });

  test('planPrismaClientSync skips unchanged files and writes entries after dependencies', () => {
    const enc = (text: string) => new TextEncoder().encode(text);
    const current = new Map<string, Uint8Array>([
      ['models/Same.ts', enc('same')],
      ['models/Edited.ts', enc('v1')],
      ['models/Removed.ts', enc('old')],
      ['client.ts', enc('client-v1')],
    ]);
    const next = new Map<string, Uint8Array>([
      ['models/Same.ts', enc('same')],
      ['models/Edited.ts', enc('v2')],
      ['models/Added.ts', enc('new')],
      ['client.ts', enc('client-v2')],
      ['enums.ts', enc('enums-v1')],
    ]);

    const plan = planPrismaClientSync(current, next);
    expect(plan.unchanged).toBe(1);
    expect(plan.write).toEqual([
      'models/Added.ts',
      'models/Edited.ts',
      'client.ts',
      'enums.ts',
    ]);
    expect(plan.remove).toEqual(['models/Removed.ts']);
  });
});

describe('devkit prisma generate', () => {
  test('generates atomically, skips unchanged runs, detects schema/output/tsconfig drift, and passes --json schema', async () => {
    const root = await tempRoot('prisma-generate-');
    const counterFile = path.join(root, 'prisma-runs.count');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'test-repo', workspaces: ['packages/*'] }),
      'utf8',
    );
    const pkgRoot = await seedPrismaPackage({
      root,
      pkgRel: 'packages/db',
      counterFile,
      schemaContent: `
        generator client {
          provider = "prisma-client"
          output   = "./src/generated"
        }
        model User { id String @id }
      `,
    });

    // 1. Check before generation -> missing.
    const missingCheck = await generatePrismaClient({ cwd: root, check: true });
    expect(missingCheck.status).toBe('missing');
    expect(missingCheck.mode).toBe('check');

    // 2. First generate from monorepo root auto-discovers packages/db.
    const first = await generatePrismaClient({ cwd: root });
    expect(first.status).toBe('generated');
    expect(first.written).toBe(2);
    expect(first.removed).toBe(0);
    expect(first.unchanged).toBe(0);
    expect(DevkitCliOutputSchemas.prisma.parse(first)).toEqual(first);
    expect((await readFile(counterFile, 'utf8')).trim()).toBe('1');
    expect(
      await Bun.file(
        path.join(pkgRoot, 'src/generated', PRISMA_FINGERPRINT_FILENAME),
      ).exists(),
    ).toBe(true);

    // 3. Second generate is a no-op and never spawns Prisma.
    const second = await generatePrismaClient({ cwd: root });
    expect(second.status).toBe('current');
    expect(second.written).toBe(0);
    expect(second.unchanged).toBe(2);
    expect((await readFile(counterFile, 'utf8')).trim()).toBe('1');

    // 4. --check passes on current output.
    const okLines: string[] = [];
    const okExit = await runPrismaCli(['generate', '--check', '--json'], {
      cwd: root,
      stdout: (line) => okLines.push(line),
    });
    expect(okExit).toBe(0);
    expect(
      DevkitCliOutputSchemas.prisma.parse(JSON.parse(okLines.join('\n'))).status,
    ).toBe('current');

    // 5. Tampering with a generated file fails --check via outputDigest.
    await writeFile(
      path.join(pkgRoot, 'src/generated/client.ts'),
      '// tampered\n',
      'utf8',
    );
    const tamperedExit = await runPrismaCli(['generate', '--check'], {
      cwd: root,
      stdout: () => {},
    });
    expect(tamperedExit).toBe(1);
    const repaired = await generatePrismaClient({ cwd: root });
    expect(repaired.status).toBe('generated');
    expect(repaired.written).toBe(1);
    expect(repaired.unchanged).toBe(1);
    expect((await readFile(counterFile, 'utf8')).trim()).toBe('2');

    // 6. Adding a model updates only new model + client.ts, leaving User.ts unchanged.
    await writeFile(
      path.join(pkgRoot, 'schema.prisma'),
      `
        generator client {
          provider = "prisma-client"
          output   = "./src/generated"
        }
        model User { id String @id }
        model Order { id String @id }
      `,
      'utf8',
    );
    const updated = await generatePrismaClient({ cwd: root });
    expect(updated.status).toBe('generated');
    expect(updated.written).toBe(2);
    expect(updated.unchanged).toBe(1);
    expect((await readFile(counterFile, 'utf8')).trim()).toBe('3');

    // 7. Removing a model removes stale file after writing updated client.ts.
    await writeFile(
      path.join(pkgRoot, 'schema.prisma'),
      `
        generator client {
          provider = "prisma-client"
          output   = "./src/generated"
        }
        model User { id String @id }
      `,
      'utf8',
    );
    const pruned = await generatePrismaClient({ cwd: root });
    expect(pruned.status).toBe('generated');
    expect(pruned.written).toBe(1);
    expect(pruned.removed).toBe(1);
    expect(pruned.unchanged).toBe(1);
    expect(
      await Bun.file(path.join(pkgRoot, 'src/generated/models/Order.ts')).exists(),
    ).toBe(false);

    // 8. Changing tsconfig invalidates fingerprint.
    await writeFile(
      path.join(pkgRoot, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, target: 'ES2024' } }, null, 2),
      'utf8',
    );
    const tsconfigCheck = await generatePrismaClient({ cwd: root, check: true });
    expect(tsconfigCheck.status).toBe('stale');

    // 9. Deleting stamp makes --check report missing.
    await rm(path.join(pkgRoot, 'src/generated', PRISMA_FINGERPRINT_FILENAME));
    const stampMissing = await generatePrismaClient({ cwd: root, check: true });
    expect(stampMissing.status).toBe('missing');

    // 10. Dispatches cleanly through top-level `devkit prisma generate --json`.
    const cliOut: string[] = [];
    const cliCode = await runDevkitCli({
      args: ['prisma', 'generate', '--json'],
      cwd: root,
      stdout: (text) => cliOut.push(text),
      stderr: () => {},
    });
    expect(cliCode).toBe(0);
    expect(DevkitCliOutputSchemas.prisma.parse(JSON.parse(cliOut.join(''))).status).toBe(
      'generated',
    );
  });

  test('supports multi-file schema directory via nested prisma.schema.config without DATABASE_URL', async () => {
    const root = await tempRoot('prisma-multifile-');
    const counterFile = path.join(root, 'runs.count');
    const pkgRoot = await seedPrismaPackage({
      root,
      pkgRel: '.',
      schemaRel: 'prisma/schema.prisma',
      counterFile,
      schemaContent: `
        generator client {
          provider = "prisma-client"
          output   = "../src/generated"
        }
      `,
      multiFile: {
        'prisma/billing.prisma': 'model Invoice { id String @id }\n',
        'prisma.schema.config.ts':
          "export default { schema: 'prisma', migrations: { path: 'prisma/migrations' } };\n",
        'prisma.config.ts':
          "import schemaConfig from './prisma.schema.config';\nexport default { ...schemaConfig, datasource: { url: process.env.MISSING_URL! } };\n",
      },
    });

    const result = await generatePrismaClient({ cwd: pkgRoot });
    expect(result.status).toBe('generated');
    expect(
      await Bun.file(path.join(pkgRoot, 'src/generated/models/Invoice.ts')).exists(),
    ).toBe(true);

    // Explicit --config from an ancestor directory resolves the nested package root.
    const nestedRoot = await tempRoot('prisma-explicit-config-');
    const nestedCounter = path.join(nestedRoot, 'runs.count');
    const nestedPkg = await seedPrismaPackage({
      root: nestedRoot,
      pkgRel: 'packages/db',
      schemaRel: 'prisma/schema.prisma',
      counterFile: nestedCounter,
      schemaContent:
        'generator client { provider = "prisma-client" output = "../src/generated" }\nmodel Item { id String @id }\n',
      multiFile: {
        'prisma.schema.config.ts': "export default { schema: 'prisma' };\n",
      },
    });
    const viaConfig = await generatePrismaClient({
      cwd: nestedRoot,
      config: 'packages/db/prisma.schema.config.ts',
    });
    expect(viaConfig.status).toBe('generated');
    expect(viaConfig.packageRoot).toBe(await realpath(nestedPkg));

    const viaSchema = await generatePrismaClient({
      cwd: nestedRoot,
      schema: 'packages/db/prisma/schema.prisma',
      check: true,
    });
    expect(viaSchema.status).toBe('current');

    // Editing a secondary .prisma file invalidates the fingerprint.
    await writeFile(
      path.join(pkgRoot, 'prisma/billing.prisma'),
      'model Invoice { id String @id }\nmodel Payment { id String @id }\n',
      'utf8',
    );
    const stale = await generatePrismaClient({ cwd: pkgRoot, check: true });
    expect(stale.status).toBe('stale');
  });

  test('fails closed on ambiguous multi-workspace Prisma roots and escaping outputs', async () => {
    const root = await tempRoot('prisma-errors-');
    const counterFile = path.join(root, 'runs.count');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'multi', workspaces: ['packages/*'] }),
      'utf8',
    );
    await seedPrismaPackage({
      root,
      pkgRel: 'packages/db-a',
      counterFile,
      schemaContent:
        'generator client { provider = "prisma-client" output = "./src/generated" }\n',
    });
    await seedPrismaPackage({
      root,
      pkgRel: 'packages/db-b',
      counterFile,
      schemaContent:
        'generator client { provider = "prisma-client" output = "./src/generated" }\n',
    });

    await expect(resolvePrismaWorkspace({ cwd: root })).rejects.toThrow(
      /Multiple Prisma workspaces found/,
    );

    const escapeRoot = await tempRoot('prisma-escape-');
    await writeFile(
      path.join(escapeRoot, 'schema.prisma'),
      'generator client { provider = "prisma-client" output = "../../outside" }\n',
      'utf8',
    );
    await expect(resolvePrismaWorkspace({ cwd: escapeRoot })).rejects.toThrow(
      /escapes repository root/,
    );

    const v8Root = await tempRoot('prisma-v8-hint-');
    const v8Counter = path.join(v8Root, 'runs.count');
    const v8Pkg = await seedPrismaPackage({
      root: v8Root,
      pkgRel: '.',
      counterFile: v8Counter,
      schemaContent:
        'generator client { provider = "prisma-client" output = "./src/generated" }\n',
    });
    const fakePrismaBin = path.join(v8Pkg, 'node_modules/.bin/prisma');
    await writeFileExactMode(
      fakePrismaBin,
      '#!/bin/sh\necho "[CLI.V7_COMMAND] The generate command was removed in Prisma 8." >&2\nexit 1\n',
      { mode: 0o755 },
    );
    await expect(generatePrismaClient({ cwd: v8Root })).rejects.toThrow(
      /devkit prisma generate targets Prisma 7 or earlier.*prisma contract emit/,
    );
  });
});
