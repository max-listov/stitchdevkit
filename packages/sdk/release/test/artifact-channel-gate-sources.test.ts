import { describe, expect, test } from 'bun:test';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runArtifactPublicationGate } from '../src/artifact-channel/gate.ts';
import {
  changedPathsSince,
  componentShippingPaths,
} from '../src/artifact-channel/sources.ts';
import type { ComponentGraph } from '../src/plan/component-plan.ts';
import {
  initGitRepo,
  makeChannel,
  SHA_C,
  sampleManifest,
  TEST_KEYS,
} from './artifact-channel-gate-helpers.ts';

const temp = temporaryRoots();

describe('changedPathsSince and componentShippingPaths', () => {
  test('detects staged, unstaged and untracked files, excludes gitignored and leaves .git/index intact', async () => {
    const repo = await temp('artifact-channel-git-');
    const baseSha = await initGitRepo(repo);

    // Stage a new file, edit a tracked file unstaged, add an untracked file and an ignored file
    await writeFile(path.join(repo, 'packages/cli/staged.ts'), 'export const s = 1;\n');
    await requireProcess(['git', 'add', 'packages/cli/staged.ts'], repo);
    await writeFile(path.join(repo, 'packages/cli/index.ts'), 'export const v = 2;\n');
    await writeFile(
      path.join(repo, 'packages/cli/untracked.ts'),
      'export const u = 1;\n',
    );
    await writeFile(path.join(repo, 'packages/cli/skip.ignored'), 'ignored\n');
    await writeFile(path.join(repo, 'packages/other/readme.txt'), 'changed outside\n');

    const indexPath = path.join(repo, '.git/index');
    const indexBeforeBytes = await readFile(indexPath);
    const indexBeforeMtime = (await stat(indexPath)).mtimeMs;

    const changed = await changedPathsSince(repo, baseSha, ['packages/cli']);
    expect(changed).toEqual([
      'packages/cli/index.ts',
      'packages/cli/staged.ts',
      'packages/cli/untracked.ts',
    ]);

    const indexAfterBytes = await readFile(indexPath);
    const indexAfterMtime = (await stat(indexPath)).mtimeMs;
    expect(indexAfterBytes).toEqual(indexBeforeBytes);
    expect(indexAfterMtime).toBe(indexBeforeMtime);

    // Fail closed on missing commit (shallow/unknown SHA)
    await expect(changedPathsSince(repo, SHA_C, ['packages/cli'])).rejects.toThrow();

    // Non-commit SHA (tree object) is refused via ^{commit}
    const treeSha = (
      await requireProcess(['git', 'rev-parse', 'HEAD^{tree}'], repo)
    ).trim();
    await expect(changedPathsSince(repo, treeSha, ['packages/cli'])).rejects.toThrow();

    // diff.external cannot hijack or break changedPathsSince (--no-ext-diff)
    await requireProcess(['git', 'config', 'diff.external', '/bin/false'], repo);
    expect(await changedPathsSince(repo, baseSha, ['packages/cli'])).toEqual([
      'packages/cli/index.ts',
      'packages/cli/staged.ts',
      'packages/cli/untracked.ts',
    ]);
  });

  test('a changed test asks for no new version, unless the program names it', async () => {
    const repo = await temp('artifact-channel-tests-');
    const baseSha = await initGitRepo(repo);
    const write = (file: string, text: string) =>
      writeFile(path.join(repo, 'packages/cli', file), text);
    const changed = () => changedPathsSince(repo, baseSha, ['packages/cli']);
    await write('localize.test.ts', "import './index.ts';\n");
    await write('upload_spec.tsx', "import './localize.test.ts';\n");
    expect(await changed()).toEqual([]);

    /* A file beside them is what ships, and it is named alone. A comment about a test takes nothing. */
    await write('index.ts', '// held by localize.test.ts\nexport const v = 2;\n');
    expect(await changed()).toEqual(['packages/cli/index.ts']);

    /* An import takes the test into the program, with the extension or without it. */
    for (const specifier of ['./localize.test.ts', './localize.test']) {
      await write('index.ts', `export * from '${specifier}';\n`);
      expect(await changed()).toEqual([
        'packages/cli/index.ts',
        'packages/cli/localize.test.ts',
      ]);
    }
  });

  test('changedPathsSince and runArtifactPublicationGate ignore poisoned GIT_DIR/GIT_WORK_TREE and refuse unsafe pathspecs', async () => {
    const repo = await temp('artifact-channel-git-real-');
    const baseSha = await initGitRepo(repo);
    await writeFile(path.join(repo, 'packages/cli/index.ts'), 'export const v = 2;\n');

    const decoy = await temp('artifact-channel-git-decoy-');
    await initGitRepo(decoy);

    const poisonedEnv: Record<string, string | undefined> = {
      ...Bun.env,
      GIT_DIR: path.join(decoy, '.git'),
      GIT_WORK_TREE: decoy,
      GIT_INDEX_FILE: path.join(decoy, '.git/index'),
    };

    // Despite poisoned GIT_* env pointing at a clean decoy repo, real changes in `repo` are seen
    const changed = await changedPathsSince(repo, baseSha, ['packages/cli'], {
      env: poisonedEnv,
    });
    expect(changed).toEqual(['packages/cli/index.ts']);

    // runArtifactPublicationGate also ignores poisoned GIT_* env when resolving HEAD
    const gateResult = await runArtifactPublicationGate(
      makeChannel({
        readDeployedCommit: async () => baseSha,
        versionAt: async () => '1.2.0',
        changedSincePublished: (publishedCommit, root) =>
          changedPathsSince(root, publishedCommit, ['packages/cli'], {
            env: poisonedEnv,
          }),
      }),
      {
        repositoryRoot: repo,
        env: poisonedEnv,
        fetch: async () =>
          new Response(
            JSON.stringify(sampleManifest({ version: '1.2.0', commit: baseSha })),
            { status: 200 },
          ),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(gateResult.ok).toBe(false);
    expect(gateResult.channels[0]?.message).toContain('packages/cli/index.ts');

    // Subdirectory repositoryRoot is refused so relative shipping paths cannot silently evaluate to []
    await expect(
      changedPathsSince(path.join(repo, 'packages/cli'), baseSha, ['packages/cli']),
    ).rejects.toThrow(/received subdirectory/);
    // Empty paths still verifies repository root and commit SHA
    await expect(changedPathsSince(repo, SHA_C, [])).rejects.toThrow();

    // Magic pathspecs, leading dashes, trailing slashes, dot/dotdot, braces, negation, absolute paths, and control chars are refused
    for (const unsafe of [
      ':(exclude)packages/cli',
      ':(top)packages/cli',
      '-packages/cli',
      'packages/cli/',
      './packages/cli',
      'packages/{cli,shared}',
      '!packages/cli',
      '/etc/passwd',
      '../outside',
      'packages/cli//index.ts',
      'packages\\cli',
      'packages/cli\u0000x',
      '  ',
    ]) {
      await expect(changedPathsSince(repo, baseSha, [unsafe])).rejects.toThrow(
        /Shipping path/,
      );
    }

    // runArtifactPublicationGate refuses subdirectory repositoryRoot and duplicate channel IDs
    const subdirGate = await runArtifactPublicationGate(
      makeChannel({ readDeployedCommit: async () => baseSha }),
      {
        repositoryRoot: path.join(repo, 'packages/cli'),
        fetch: async () => new Response('not found', { status: 404 }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(subdirGate.ok).toBe(false);
    expect(subdirGate.channels[0]?.message).toContain('received subdirectory');

    await expect(
      runArtifactPublicationGate(
        [makeChannel({ id: 'dup' }), makeChannel({ id: 'dup' })],
        {
          repositoryRoot: repo,
        },
      ),
    ).rejects.toThrow(/Duplicate release artifact channel id: dup/);

    // runArtifactPublicationGate enforces channel.trust against a forged live manifest
    const forgedGate = await runArtifactPublicationGate(
      makeChannel({
        readDeployedCommit: async () => baseSha,
        trust: TEST_KEYS.trust,
      }),
      {
        repositoryRoot: repo,
        fetch: async () =>
          new Response(
            JSON.stringify({ ...sampleManifest({ commit: baseSha }), version: '9.9.9' }),
            { status: 200 },
          ),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(forgedGate.ok).toBe(false);
    expect(forgedGate.channels[0]?.message).toContain('manifest signature rejected');
  });

  test('componentShippingPaths resolves transitive inputs and throws on unknown component', () => {
    const graph: ComponentGraph = {
      schemaVersion: 2,
      ignoredPaths: [],
      universalGates: [],
      universalProbes: ['health'],
      databaseInputs: [],
      components: [
        {
          id: 'shared',
          inputs: ['packages/shared/**', 'package.json'],
          dependencies: [],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
        {
          id: 'contract',
          inputs: ['packages/contract/**'],
          dependencies: ['shared'],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
        {
          id: 'cli',
          inputs: ['packages/cli/**'],
          dependencies: ['contract'],
          gates: [],
          builds: [],
          outputs: [],
          processes: [],
          probes: [],
        },
      ],
    };

    expect(componentShippingPaths(graph, 'cli')).toEqual([
      'package.json',
      'packages/cli',
      'packages/contract',
      'packages/shared',
    ]);
    expect(() => componentShippingPaths(graph, 'unknown')).toThrow(/Unknown component/);
    const baseComponent = graph.components[0];
    if (!baseComponent) throw new Error('Expected base component');
    for (const rootWildcard of ['/**', '**', '*', '**/', '*/']) {
      expect(() =>
        componentShippingPaths(
          {
            ...graph,
            components: [{ ...baseComponent, id: 'bad', inputs: [rootWildcard] }],
          },
          'bad',
        ),
      ).toThrow(/empty or root-wildcard/);
    }
    expect(() =>
      componentShippingPaths(
        {
          ...graph,
          components: [{ ...baseComponent, id: 'braces', inputs: ['packages/{a,b}/**'] }],
        },
        'braces',
      ),
    ).toThrow(/Shipping path/);
  });
});
