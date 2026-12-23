import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import workspaceMetadata from '../../../../package.json';
import { packSdkArtifact } from '../../../../test/fixtures/pack-sdk-artifact.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { verifyRequirementsTraceConsumer } from './fixtures/requirements-trace-consumer.ts';
import { verifyTaskBodyDocumentConsumer } from './fixtures/task-body-document-consumer.ts';
import { verifyTaskCategoryConsumer } from './fixtures/task-category-consumer.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const ROOT = resolve(import.meta.dir, '..');

const tempRoot = temporaryRoots();

async function run(
  command: readonly [string, ...string[]],
  cwd: string,
): Promise<{ exitCode: number; output: string }> {
  const { exitCode, stdout, stderr } = await runProcess(command, cwd, {
    timeoutMs: 100_000,
  });

  return { exitCode, output: `${stdout}${stderr}` };
}

async function createTemporaryDirectory(): Promise<string> {
  // Biome validates every nested root it can see beneath the repository. A parallel
  // self-enforcement test therefore observed this consumer's independent biome.json
  // while it was still being exercised. The consumer is intentionally external to
  // the package workspace, just like a real packed-artifact installation.
  return await tempRoot('devkit-quality-portability-');
}

describe('package portability', () => {
  test('repository-content reads use the single artifact without application dependencies', async () => {
    const artifactsRoot = await createTemporaryDirectory();
    const consumer = await createTemporaryDirectory();
    const artifact = await packSdkArtifact(resolve(ROOT, '..'), artifactsRoot);
    await writeFile(
      resolve(consumer, 'package.json'),
      JSON.stringify({
        name: 'content-reader-fixture',
        private: true,
        dependencies: {
          stitchdevkit: `file:${artifact.archivePath}`,
        },
      }),
    );
    const install = await run(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
      consumer,
    );
    if (install.exitCode !== 0) throw new Error(install.output);
    await mkdir(resolve(consumer, 'checkout/docs'), { recursive: true });
    await writeFile(resolve(consumer, 'checkout/index.ts'), 'export {};');
    await writeFile(
      resolve(consumer, 'inspect.ts'),
      `
      import { inspectRepositoryContent, verifyRepositoryContentReceipt } from 'stitchdevkit/quality/policy';
      import { ProjectPresentationSchema } from 'stitchdevkit/quality/passport';
      import { validateProjectPresentationAsset } from 'stitchdevkit/quality/passport';
      const manifest = await Bun.file('package.json').json();
      if (JSON.stringify(Object.keys(manifest.dependencies)) !== JSON.stringify(['stitchdevkit'])) throw new Error('Content reader required application dependencies');
      const presentation = ProjectPresentationSchema.parse({ version: 1, icon: 'lucide:rocket' });
      await validateProjectPresentationAsset({ root: './checkout', presentation });
      const input = { root: './checkout', budget: { bytes: 128 * 1024 * 1024 }, declaration: {
        schemaVersion: 1,
        identity: { repositoryId: 'example', policy: 'public-source' },
        layout: {
          documentationRoots: { values: ['docs'], reason: 'the receipt pins this scope' }, backlogRoots: [], surfaces: [
            { path: 'docs', classification: 'deliverable' }, { path: 'index.ts', classification: 'deliverable' }
          ]
        }
      } };
      const receipt = await inspectRepositoryContent(input);
      await verifyRepositoryContentReceipt(input, receipt);
      if (receipt.observations.contentBoundary.status !== 'conforms') throw new Error(JSON.stringify(receipt));
      if (receipt.limits?.bytes !== input.budget.bytes) throw new Error('Packed reader lost its effective byte limit');
      console.log('packed-content-reader-ok');
    `,
    );
    const check = await run(['bun', 'inspect.ts'], consumer);
    if (check.exitCode !== 0) throw new Error(check.output);
    expect(check.output).toContain('packed-content-reader-ok');
    await verifyTaskCategoryConsumer(consumer);
    await verifyRequirementsTraceConsumer(consumer);
    await verifyTaskBodyDocumentConsumer(consumer);
    /* After the consumers above, which typecheck single files and refuse a tsconfig.json beside them. */
    await typecheckedBy(consumer, ['checkout/**/*.ts']);
    await writeFile(
      resolve(consumer, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/fixture' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['checkout'] } },
      }),
    );
    const report = await run(
      ['bun', 'node_modules/.bin/devkit', 'quality', 'check'],
      consumer,
    );
    expect(report.exitCode, report.output).toBe(0);
    expect(report.output).toContain('no blocking findings');
  }, 120_000);

  test('installs as an immutable artifact and runs from a clean consumer', async () => {
    const artifactDirectory = await createTemporaryDirectory();
    const consumerDirectory = await createTemporaryDirectory();
    const artifact = await packSdkArtifact(resolve(ROOT, '..'), artifactDirectory);

    await writeFile(
      resolve(consumerDirectory, 'package.json'),
      JSON.stringify({
        name: 'quality-consumer-fixture',
        private: true,
        devDependencies: {
          '@biomejs/biome': workspaceMetadata.devDependencies['@biomejs/biome'],
          stitchdevkit: `file:${artifact.archivePath}`,
        },
      }),
    );
    await writeFile(
      resolve(consumerDirectory, 'biome.json'),
      JSON.stringify({
        $schema: `https://biomejs.dev/schemas/${workspaceMetadata.devDependencies['@biomejs/biome']}/schema.json`,
        extends: ['stitchdevkit/quality/biome', 'stitchdevkit/quality/biome-tailwind'],
        plugins: [
          './node_modules/stitchdevkit/quality/plugins/no-useless-type-alias.grit',
        ],
      }),
    );
    await writeFile(
      resolve(consumerDirectory, 'fixture.ts'),
      'type Duplicate = Canonical;',
    );
    await writeFile(
      resolve(consumerDirectory, 'silent.ts'),
      'async function run() { try { await work(); } catch {} }',
    );

    const install = await run(['bun', 'install', '--prefer-offline'], consumerDirectory);
    expect(install.output).toBeTruthy();
    if (install.exitCode !== 0) throw new Error(install.output);

    const frontmatter = [
      '---',
      'title: Formatter control',
      'participants:',
      '  - role: implemented',
      '    at: 2026-10-23 10:00 +00:00',
      'type: decision',
      '---',
      '',
      '# Formatter control',
      '',
      '| Key | Action |',
      '|---|---|',
      '| short | A long description keeps its compact source layout |',
      '',
      'One manually wrapped paragraph.',
      'Its second line stays on this line.',
      '',
      '```ts',
      'const   example={value:"authored"}',
      '```',
      '',
    ].join('\n');
    const metadata = (text: string) => Bun.YAML.parse(text.split('---\n')[1] ?? '');
    const document = resolve(consumerDirectory, 'document.md');
    const configuration = resolve(consumerDirectory, 'biome.json');
    const declared = JSON.parse(await readFile(configuration, 'utf8'));
    const checkDocument = () =>
      run(['bunx', 'biome', 'check', '--write', 'document.md'], consumerDirectory);
    const format = () =>
      run(['bunx', 'biome', 'format', '--write', 'document.md'], consumerDirectory);
    for (const profile of ['biome', 'biome-core']) {
      const profileConfiguration = {
        ...declared,
        extends: [
          `stitchdevkit/quality/${profile}`,
          'stitchdevkit/quality/biome-tailwind',
        ],
      };
      await writeFile(configuration, JSON.stringify(profileConfiguration));
      await writeFile(document, frontmatter);
      const checked = await checkDocument();
      expect(checked.exitCode, `${profile}: ${checked.output}`).toBe(0);
      // The installed presets name no schema version, so the project's Biome has nothing to say about them.
      expect(checked.output, profile).not.toContain('deserialize');
      expect(await readFile(document, 'utf8')).toBe(frontmatter);
      expect(metadata(await readFile(document, 'utf8'))).toEqual(metadata(frontmatter));
      expect((await checkDocument()).exitCode).toBe(0);
      expect(await readFile(document, 'utf8')).toBe(frontmatter);

      const unformatted = 'export const formatted={value:"keep"}\n';
      const typescript = resolve(consumerDirectory, 'formatting.ts');
      await writeFile(typescript, unformatted);
      const formatted = await run(
        ['bunx', 'biome', 'check', '--write', 'formatting.ts'],
        consumerDirectory,
      );
      expect(formatted.exitCode, formatted.output).toBe(0);
      expect(await readFile(typescript, 'utf8')).not.toBe(unformatted);
      expect(await readFile(typescript, 'utf8')).toContain('formatted = ');

      // Core opts into structural rules explicitly; disabling format must not disable lint.
      await writeFile(
        configuration,
        JSON.stringify({
          ...profileConfiguration,
          linter: { rules: { nursery: { useConsistentHeadingLevel: 'error' } } },
        }),
      );
      await writeFile(
        resolve(consumerDirectory, 'bad-heading.md'),
        '# First\n\n### Skipped level\n',
      );
      const heading = await run(
        ['bunx', 'biome', 'lint', 'bad-heading.md'],
        consumerDirectory,
      );
      expect(heading.exitCode).not.toBe(0);
      expect(heading.output).toContain('lint/nursery/useConsistentHeadingLevel');
      expect(heading.output).toContain('This heading skipped a level');

      await writeFile(
        configuration,
        JSON.stringify({
          ...profileConfiguration,
          markdown: { formatter: { enabled: true } },
        }),
      );
      expect((await format()).exitCode).toBe(0);
      const rewritten = await readFile(document, 'utf8');
      expect(rewritten).not.toBe(frontmatter);
      expect(metadata(rewritten)).toEqual(metadata(frontmatter));
    }

    await writeFile(configuration, JSON.stringify(declared));

    const lint = await run(
      ['bunx', 'biome', 'lint', '--only=plugin', 'fixture.ts'],
      consumerDirectory,
    );
    expect(lint.exitCode).not.toBe(0);
    expect(lint.output).toContain('Use the canonical type directly');

    const semantic = await run(
      ['bun', 'node_modules/.bin/devkit', 'quality', 'scan', 'silent.ts'],
      consumerDirectory,
    );
    expect(semantic.exitCode).not.toBe(0);
    expect(semantic.output).toContain('blocking finding');
    expect(semantic.output).toContain('rethrow the error');

    // Negative control: parsing the YAML as ordinary Markdown corrupts the owning fields.
    await writeFile(
      configuration,
      JSON.stringify({
        ...declared,
        markdown: {
          parser: { frontmatter: false },
          formatter: { enabled: true },
        },
      }),
    );
    await writeFile(document, frontmatter);
    expect((await format()).exitCode).toBe(0);
    expect(metadata(await readFile(document, 'utf8'))).not.toEqual(metadata(frontmatter));
    /* Network install of a packed artifact; 5s default is CI-flaky. */
  }, 240_000);

  test('published policy contains no consumer paths or URLs', async () => {
    const policyFiles = [
      'configs/biome.json',
      ...(await readdir(resolve(ROOT, 'plugins'))).map((file) => `plugins/${file}`),
    ];
    const content = (
      await Promise.all(policyFiles.map((file) => readFile(resolve(ROOT, file), 'utf8')))
    ).join('\n');

    expect(content).not.toMatch(/\/home\/[^/]+\//);
    expect(content).not.toMatch(/https?:\/\/(?!biomejs\.dev\/)/);
  });

  test('exports an optional Tailwind preset without changing the base preset', async () => {
    const base = JSON.parse(await readFile(resolve(ROOT, 'configs/biome.json'), 'utf8'));
    const tailwind = JSON.parse(
      await readFile(resolve(ROOT, 'configs/biome-tailwind.json'), 'utf8'),
    );

    expect(base.css?.parser?.tailwindDirectives).toBeUndefined();
    expect(base.linter.rules.nursery.useTailwindSortedClasses).toBe('off');
    expect(tailwind.css.parser.tailwindDirectives).toBe(true);
    expect(tailwind.linter).toBeUndefined();
  });
});
