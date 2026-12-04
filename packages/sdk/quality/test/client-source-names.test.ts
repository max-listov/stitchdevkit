import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import {
  derivePrivateSourceNames,
  findPairedSourceCheckout,
  inspectClientSourceNames,
} from '../src/client-source-names.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const QUALITY_CLI = path.resolve(import.meta.dir, '../src/semantic-cli.ts');

async function initGit(root: string, remoteUrl?: string): Promise<void> {
  await requireProcess(['git', 'init', '-q'], root);
  await requireProcess(['git', 'config', 'user.email', 'test@example.com'], root);
  await requireProcess(['git', 'config', 'user.name', 'Test'], root);
  if (remoteUrl !== undefined) {
    await requireProcess(['git', 'remote', 'add', 'origin', remoteUrl], root);
  }
}

async function createPairedFixture(
  options: {
    git?: boolean;
    includePrivatePolicy?: boolean;
    clientPassport?: boolean;
    clientOrigin?: string;
  } = {},
) {
  const workspace = await tempRoot('client-source-names-');
  const privateRoot = path.join(workspace, 'acme-app-dev');
  const clientRoot = path.join(workspace, 'acme-app');
  await mkdir(path.join(privateRoot, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(privateRoot, 'tools'), { recursive: true });
  await mkdir(path.join(privateRoot, 'data'), { recursive: true });
  await mkdir(path.join(clientRoot, 'src'), { recursive: true });
  await mkdir(path.join(clientRoot, 'docs'), { recursive: true });

  await writeFile(
    path.join(privateRoot, '.passport.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'acme/acme-app-dev',
          project: 'acme-app',
          ...(options.includePrivatePolicy === false ? {} : { policy: 'own-private' }),
        },
        source: {
          repositoryId: 'acme/acme-app',
          policy: 'client-source',
          documentationRoot: 'docs',
        },
        pairedRepos: [
          {
            repositoryId: 'acme/internal-hub',
            relation: 'product-companion',
            policy: 'own-private',
          },
        ],
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(privateRoot, 'docs/backlog/inbox/2026-12-04-secret-rollout-plan.md'),
    '---\ntitle: Secret rollout\nstatus: inbox\n---\n',
  );
  await writeFile(path.join(privateRoot, 'tools/check.ts'), 'export const ok = true;\n');
  await writeFile(path.join(privateRoot, 'data/notes.txt'), 'private data\n');

  if (options.clientPassport !== false) {
    await writeFile(
      path.join(clientRoot, '.passport.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'acme/acme-app',
            project: 'acme-app',
          },
          layout: { backlogRoots: [] },
        },
        null,
        2,
      ),
    );
  }
  await writeFile(
    path.join(clientRoot, 'src/index.ts'),
    [
      'export const deployDir = "/srv/acme-app-dev";',
      'export const deployData = "/srv/acme-app-dev/data";',
      'export const otherRepo = "other-acme-app-dev/docs";',
      'export const longerPath = "acme-app-dev/docs-v2";',
      '',
    ].join('\n'),
  );
  await writeFile(path.join(clientRoot, 'docs/README.md'), '# Client App\n');

  if (options.git !== false) {
    await initGit(privateRoot, 'https://github.com/acme/acme-app-dev.git');
    await requireProcess(['git', 'add', '-A'], privateRoot);
    await initGit(
      clientRoot,
      options.clientOrigin ?? 'https://github.com/acme/acme-app.git',
    );
    await requireProcess(['git', 'add', '-A'], clientRoot);
  }

  return { workspace, privateRoot, clientRoot };
}

async function runCli(argv: readonly string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('private-side client-source-names inspection', () => {
  test('derives private keys, repo/top paths, dated docs and passes cleanly without leaking private names', async () => {
    const { privateRoot, clientRoot } = await createPairedFixture({
      includePrivatePolicy: false,
    });
    const derived = await derivePrivateSourceNames({
      privateRoot,
      extraPrivateKeys: ['acme/extra-private'],
    });
    expect(derived.privateRepositoryId).toBe('acme/acme-app-dev');
    expect(derived.sourceRepositoryId).toBe('acme/acme-app');
    expect(derived.repoName).toBe('acme-app-dev');
    expect(derived.privateKeys).toEqual([
      'acme/acme-app-dev',
      'acme/extra-private',
      'acme/internal-hub',
    ]);
    expect(derived.topLevelEntries).toContain('docs');
    expect(derived.topLevelEntries).toContain('tools');
    expect(derived.topLevelEntries).toContain('data');
    expect(derived.datedDocuments).toEqual(['2026-12-04-secret-rollout-plan.md']);

    /* Binary file in client checkout is skipped cleanly without reading full contents. */
    await writeFile(
      path.join(clientRoot, 'src/icon.bin'),
      Buffer.from([0x00, 0x01, 0x02, ...Buffer.from('acme/acme-app-dev')]),
    );

    const report = await inspectClientSourceNames({ privateRoot });
    expect(report.status).toBe('clean');
    expect(report.findings).toEqual([]);
    expect(report.checkedFiles).toBe(3);

    /* Clean CLI output (text and --json) never prints any derived private name. */
    const textRun = await runCli(['client-source-names'], privateRoot);
    expect(textRun.code, textRun.err).toBe(0);
    expect(textRun.out).toContain('clean');
    expect(textRun.out).not.toContain('2026-12-04-secret-rollout-plan.md');
    expect(textRun.out).not.toContain('acme-app-dev/tools');
    expect(textRun.out).not.toContain('acme/internal-hub');

    const jsonRun = await runCli(['client-source-names', '--json'], privateRoot);
    expect(jsonRun.code, jsonRun.err).toBe(0);
    expect(jsonRun.out).not.toContain('acme/acme-app-dev');
    expect(jsonRun.out).not.toContain('2026-12-04-secret-rollout-plan.md');
    expect(jsonRun.out).not.toContain('acme/internal-hub');
    const parsedJson = JSON.parse(jsonRun.out);
    expect(parsedJson.status).toBe('clean');
    expect(parsedJson.privateRepositoryId).toBeUndefined();
    expect(parsedJson.derivedCounts.datedDocuments).toBe(1);

    /* Explicit empty paths array checks 0 files instead of falling back to a full repo scan. */
    const emptyPathsReport = await inspectClientSourceNames({
      privateRoot,
      paths: [],
    });
    expect(emptyPathsReport.status).toBe('clean');
    expect(emptyPathsReport.checkedFiles).toBe(0);

    /* Client tree remains untouched. */
    expect(await readFile(path.join(clientRoot, 'docs/README.md'), 'utf8')).toBe(
      '# Client App\n',
    );
  });

  test('catches leaked private key, repo/top path and dated doc with exact file:line while ignoring /srv/<repo> paths', async () => {
    const { privateRoot, clientRoot } = await createPairedFixture();
    await writeFile(
      path.join(clientRoot, 'src/leaked.ts'),
      [
        'const ok1 = "/srv/acme-app-dev";',
        'const ok2 = "/srv/acme-app-dev/data";',
        'const bad1 = "see acme/acme-app-dev for details";',
        'const bad2 = "../acme-app-dev/docs/backlog";',
        'const bad3 = "task 2026-12-04-secret-rollout-plan.md";',
        'const bad4 = "paired acme/internal-hub:foo.md";',
        'const bad5 = "extra acme/other-private";',
        '',
      ].join('\r\n'),
    );

    const report = await inspectClientSourceNames({
      privateRoot,
      extraPrivateKeys: ['acme/other-private'],
    });
    expect(report.status).toBe('violations');
    expect(report.findings).toEqual([
      {
        file: 'src/leaked.ts',
        line: 3,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/leaked.ts',
        line: 4,
        kind: 'repo-path',
        match: 'acme-app-dev/docs',
      },
      {
        file: 'src/leaked.ts',
        line: 5,
        kind: 'document-name',
        match: '2026-12-04-secret-rollout-plan.md',
      },
      {
        file: 'src/leaked.ts',
        line: 6,
        kind: 'repository-key',
        match: 'acme/internal-hub',
      },
      {
        file: 'src/leaked.ts',
        line: 7,
        kind: 'repository-key',
        match: 'acme/other-private',
      },
    ]);

    /* Path-filtered scan from client cwd via --root checks only the named client paths. */
    const cleanSubset = await runCli(
      ['client-source-names', '--root', privateRoot, '--source', '.', 'src/index.ts'],
      clientRoot,
    );
    expect(cleanSubset.code, cleanSubset.err).toBe(0);

    const dirtySubset = await runCli(
      [
        'client-source-names',
        '--root',
        privateRoot,
        '--source',
        '.',
        '--private-keys',
        'acme/other-private',
        'src/leaked.ts',
      ],
      clientRoot,
    );
    expect(dirtySubset.code).toBe(1);
    expect(dirtySubset.err).toContain('src/leaked.ts:3: repository-key');
    expect(dirtySubset.err).toContain('src/leaked.ts:4: repo-path');
    expect(dirtySubset.err).toContain('src/leaked.ts:5: document-name');

    /* Real subprocess invocation of devkit-quality client-source-names. */
    const sub = await runProcess(
      [
        process.execPath,
        QUALITY_CLI,
        'client-source-names',
        '--root',
        privateRoot,
        '--source',
        clientRoot,
        '--json',
        'src/leaked.ts',
      ],
      clientRoot,
    );
    expect(sub.exitCode).toBe(1);
    expect(JSON.parse(sub.stdout).findings).toHaveLength(4);
  });

  test('works on plain non-git copies when --source is explicit and refuses invalid roots, self-scan, mismatches and path escapes', async () => {
    const { workspace, privateRoot, clientRoot } = await createPairedFixture({
      git: false,
      clientPassport: false,
    });

    /* Auto-discovery refuses an unverified sibling without passport or git origin. */
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
      }),
    ).rejects.toThrow('client-source-checkout-unverified');

    /* Explicit --source works on a plain non-git copy. */
    const plainReport = await inspectClientSourceNames({
      privateRoot,
      sourceRoot: clientRoot,
    });
    expect(plainReport.status).toBe('clean');
    expect(plainReport.checkedFiles).toBe(2);

    /* Self-scan (root or nested subdirectory) and non-directory --source are always refused. */
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: privateRoot,
      }),
    ).rejects.toThrow('client-source-self-scan-refused');
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: path.join(privateRoot, 'tools'),
      }),
    ).rejects.toThrow('client-source-self-scan-refused');
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: path.join(clientRoot, 'src/index.ts'),
      }),
    ).rejects.toThrow('client-source-checkout-not-found');

    /* Missing source checkout is refused. */
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: path.join(workspace, 'does-not-exist'),
      }),
    ).rejects.toThrow('client-source-checkout-not-found');

    /* Mismatched client passport or git origin is refused. */
    const wrongClient = path.join(workspace, 'wrong-client');
    await mkdir(wrongClient, { recursive: true });
    await writeFile(
      path.join(wrongClient, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'acme/other-client' },
      }),
    );
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: wrongClient,
      }),
    ).rejects.toThrow('client-source-identity-mismatch');

    const wrongOrigin = path.join(workspace, 'wrong-origin');
    await mkdir(wrongOrigin, { recursive: true });
    await initGit(wrongOrigin, 'git@github.com:acme/wrong-repo.git');
    await expect(
      findPairedSourceCheckout({
        privateRoot,
        sourceRepositoryId: 'acme/acme-app',
        sourceRoot: wrongOrigin,
      }),
    ).rejects.toThrow('client-source-identity-mismatch');

    /* Path traversal, absolute path, missing path and symlink in explicit paths are refused. */
    await expect(
      inspectClientSourceNames({
        privateRoot,
        sourceRoot: clientRoot,
        paths: ['../acme-app-dev/.passport.json'],
      }),
    ).rejects.toThrow('client-source-path-escape');
    await expect(
      inspectClientSourceNames({
        privateRoot,
        sourceRoot: clientRoot,
        paths: ['/etc/hosts'],
      }),
    ).rejects.toThrow('client-source-invalid-path');
    await expect(
      inspectClientSourceNames({
        privateRoot,
        sourceRoot: clientRoot,
        paths: ['src/missing.ts'],
      }),
    ).rejects.toThrow('client-source-path-missing');
    await symlink(
      path.join(clientRoot, 'src/index.ts'),
      path.join(clientRoot, 'src/link.ts'),
    );
    await expect(
      inspectClientSourceNames({
        privateRoot,
        sourceRoot: clientRoot,
        paths: ['src/link.ts'],
      }),
    ).rejects.toThrow('client-source-path-not-regular');

    /* Non-private or passportless repo and invalid extra private keys are refused. */
    const emptyDir = path.join(workspace, 'empty');
    await mkdir(emptyDir, { recursive: true });
    await expect(derivePrivateSourceNames({ privateRoot: emptyDir })).rejects.toThrow(
      'client-source-passport-missing',
    );
    await expect(derivePrivateSourceNames({ privateRoot: wrongClient })).rejects.toThrow(
      'client-source-private-workspace-required',
    );
    await expect(
      derivePrivateSourceNames({ privateRoot, extraPrivateKeys: ['not-a-key'] }),
    ).rejects.toThrow('client-source-invalid-private-key');

    /* CLI usage / help / unsupported flag / operational error exit codes. */
    const help = await runCli(['client-source-names', '--help'], privateRoot);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: devkit-quality client-source-names');

    const badOpt = await runCli(['client-source-names', '--write'], privateRoot);
    expect(badOpt.code).toBe(2);
    expect(badOpt.err).toContain('does not accept --write');

    const unknownOpt = await runCli(['client-source-names', '--bogus'], privateRoot);
    expect(unknownOpt.code).toBe(2);
    expect(unknownOpt.err).toContain('unknown option --bogus');

    const errRun = await runCli(['client-source-names', '--root', emptyDir], privateRoot);
    expect(errRun.code).toBe(2);
    expect(errRun.err).toContain('no .passport.json');
  });

  test('catches forge URLs and sentence-ending periods while rejecting non-URL prefixes and longer extensions', async () => {
    const { privateRoot, clientRoot } = await createPairedFixture();
    await writeFile(path.join(privateRoot, 'README.md'), '# Private Workspace\n');
    await requireProcess(['git', 'add', 'README.md'], privateRoot);

    await writeFile(
      path.join(clientRoot, 'src/urls-and-periods.ts'),
      [
        'const badUrl1 = "https://github.com/acme/acme-app-dev";',
        'const badUrl2 = "https://github.com/acme/acme-app-dev.git";',
        'const badUrl3 = "https://github.com/acme/acme-app-dev/issues/42";',
        'const badUrl4 = "https://github.com/acme/acme-app-dev/blob/main/docs/plan.md";',
        'const badUrl5 = "ssh://git@github.com/acme/acme-app-dev.git";',
        'const badUrl6 = "git://github.com/acme/acme-app-dev.git";',
        'const badDoc = "Tracked in 2026-12-04-secret-rollout-plan.md.";',
        'const badPath1 = "See acme-app-dev/docs.";',
        'const badPath2 = "See acme-app-dev/README.md.";',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(clientRoot, 'src/negative-controls.ts'),
      [
        'const ok1 = "foo/acme/acme-app-dev";',
        'const ok2 = "other-acme/acme-app-dev";',
        'const ok3 = "https://github.com/other-acme/acme-app-dev";',
        'const ok4 = "https://github.com/foo/acme/acme-app-dev";',
        'const ok5 = "https://github.com/acme/acme-app-dev-fork";',
        'const ok6 = "2026-12-04-secret-rollout-plan.md.bak";',
        'const ok7 = "acme-app-dev/docs.md";',
        'const ok8 = "acme-app-dev/README.md.bak";',
        'const ok9 = "/srv/acme-app-dev/data.";',
        '',
      ].join('\n'),
    );

    const positiveReport = await inspectClientSourceNames({
      privateRoot,
      paths: ['src/urls-and-periods.ts'],
    });
    expect(positiveReport.status).toBe('violations');
    expect(positiveReport.findings).toEqual([
      {
        file: 'src/urls-and-periods.ts',
        line: 1,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 2,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 3,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 4,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 5,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 6,
        kind: 'repository-key',
        match: 'acme/acme-app-dev',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 7,
        kind: 'document-name',
        match: '2026-12-04-secret-rollout-plan.md',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 8,
        kind: 'repo-path',
        match: 'acme-app-dev/docs',
      },
      {
        file: 'src/urls-and-periods.ts',
        line: 9,
        kind: 'repo-path',
        match: 'acme-app-dev/README.md',
      },
    ]);

    const negativeReport = await inspectClientSourceNames({
      privateRoot,
      paths: ['src/negative-controls.ts'],
    });
    expect(negativeReport.status).toBe('clean');
    expect(negativeReport.findings).toEqual([]);
  });

  test('fails closed on >8 MiB non-binary text files while still skipping >8 MiB binary files', async () => {
    const { privateRoot, clientRoot } = await createPairedFixture();
    const oversizedBytes = 8 * 1024 * 1024 + 1;

    const largeBinary = Buffer.alloc(oversizedBytes, 0x61);
    largeBinary[0] = 0x00;
    await writeFile(path.join(clientRoot, 'src/large.bin'), largeBinary);

    const binaryReport = await inspectClientSourceNames({
      privateRoot,
      paths: ['src/large.bin'],
    });
    expect(binaryReport.status).toBe('clean');
    expect(binaryReport.checkedFiles).toBe(0);

    const largeText = Buffer.alloc(oversizedBytes, 0x61);
    await writeFile(path.join(clientRoot, 'src/large.txt'), largeText);

    await expect(
      inspectClientSourceNames({
        privateRoot,
        paths: ['src/large.txt'],
      }),
    ).rejects.toThrow(`client-source-file-too-large: src/large.txt is ${oversizedBytes}`);

    const cliFail = await runCli(
      [
        'client-source-names',
        '--root',
        privateRoot,
        '--source',
        clientRoot,
        'src/large.txt',
      ],
      clientRoot,
    );
    expect(cliFail.code).toBe(2);
    expect(cliFail.err).toContain('client-source-file-too-large');
    expect(cliFail.err).toContain('src/large.txt');
    expect(cliFail.err).not.toContain(privateRoot);
  });

  test('strips ambient GIT_DIR hook variables so git queries stay anchored on each target repository', async () => {
    /* Client pre-commit hook simulation: GIT_DIR points at clientRoot/.git, yet privateRoot's top-level `tools` is still derived and caught. */
    const { privateRoot, clientRoot } = await createPairedFixture();
    await writeFile(
      path.join(clientRoot, 'src/hook-leak.ts'),
      'export const leak = "acme-app-dev/tools";\n',
    );
    const clientHookRun = await runProcess(
      [
        process.execPath,
        QUALITY_CLI,
        'client-source-names',
        '--root',
        privateRoot,
        '--source',
        clientRoot,
        '--json',
        'src/hook-leak.ts',
      ],
      clientRoot,
      {
        environmentWith: {
          GIT_DIR: path.join(clientRoot, '.git'),
          GIT_WORK_TREE: clientRoot,
          GIT_INDEX_FILE: path.join(clientRoot, '.git/index'),
        },
      },
    );
    expect(clientHookRun.exitCode, clientHookRun.stderr).toBe(1);
    const clientHookReport = JSON.parse(clientHookRun.stdout);
    expect(clientHookReport.status).toBe('violations');
    expect(clientHookReport.findings).toEqual([
      {
        file: 'src/hook-leak.ts',
        line: 1,
        kind: 'repo-path',
        match: 'acme-app-dev/tools',
      },
    ]);

    /* Reverse hook simulation: GIT_DIR points at privateRoot/.git while client has no passport, so auto-discovery depends on reading clientRoot's own git origin. */
    const reverse = await createPairedFixture({ clientPassport: false });
    const privateHookRun = await runProcess(
      [
        process.execPath,
        QUALITY_CLI,
        'client-source-names',
        '--root',
        reverse.privateRoot,
        '--json',
      ],
      reverse.privateRoot,
      {
        environmentWith: {
          GIT_DIR: path.join(reverse.privateRoot, '.git'),
          GIT_WORK_TREE: reverse.privateRoot,
          GIT_INDEX_FILE: path.join(reverse.privateRoot, '.git/index'),
        },
      },
    );
    expect(privateHookRun.exitCode, privateHookRun.stderr).toBe(0);
    const privateHookReport = JSON.parse(privateHookRun.stdout);
    expect(privateHookReport.status).toBe('clean');
    expect(privateHookReport.checkedFiles).toBe(2);
  });
});
