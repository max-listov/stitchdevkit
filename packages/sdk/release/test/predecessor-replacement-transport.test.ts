import { describe, expect, test } from 'bun:test';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, fileSha256 } from 'stitchdevkit';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { PreparedProductReleaseSchema } from '../src/deployment/candidate.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import {
  deployProject,
  prewarmProject,
  resolveRequestedPlan,
} from '../src/runner/auto-deploy.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import { parseDatabaseMaintenanceRecoveryArguments } from '../src/runner/runner-database-maintenance-recovery.ts';
import { parseDeploymentReservationRecoveryArguments } from '../src/runner/runner-deployment-reservation-recovery.ts';
import {
  Pm2PredecessorReplacementRequestSchema,
  Pm2PredecessorReplacementRequestsSchema,
} from '../src/supervisor/pm2-predecessor-replacement-contract.ts';
import { prewarmDeployTransport, runLocal } from '../src/transports/local-transport.ts';
import {
  preparePortableArtifact,
  runDirect,
} from '../src/transports/portable-transport.ts';
import { parseDeployRequest } from '../src/transports/schemas.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import { attestGate, declareGate } from './fixtures/attested-gate.ts';
import { configureCalendarCandidateFixture } from './fixtures/calendar-candidate.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();
const InvocationSchema = z.strictObject({
  args: z.array(z.string()),
  file: z.string(),
  contents: Pm2PredecessorReplacementRequestsSchema,
  checksums: z.string(),
  fileSha256: z.string(),
});

async function request(candidateSha: string) {
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed')
    throw new Error('Transport fixture cannot observe its native process instance');
  return Pm2PredecessorReplacementRequestSchema.parse({
    candidateSha,
    processName: 'service-api',
    sha: 'a'.repeat(40),
    generationDigest: 'b'.repeat(64),
    pid: process.pid,
    instance: observed.instance,
    instanceDigest: 'c'.repeat(64),
    acceptsDisruptiveInterruption: true,
    reason: 'One exact known faulty shutdown in a transport fixture',
  });
}

describe('predecessor replacement invocation transport', () => {
  test('the operator validates the complete request array before building or launching', async () => {
    const host = await createLoopbackDeployFixture();
    const root = await tempRoot('devkit-predecessor-grants-');
    const file = path.join(root, 'grants.json');
    const valid = await request(host.sha);
    const { instance: _instance, ...withoutInstance } = valid;
    const malformed: unknown[] = [
      valid,
      [],
      [valid, valid],
      [withoutInstance],
      [{ ...valid, acceptsDisruptiveInterruption: false }],
      [{ ...valid, allowNonZero: true }],
      [{ ...valid, instanceDigest: 'not-a-digest' }],
      Array.from({ length: 257 }, (_, index) => ({
        ...valid,
        processName: `fixture-${index}`,
      })),
    ];
    for (const content of malformed) {
      await writeFile(file, JSON.stringify(content));
      await expect(
        deployProject(
          host.config,
          parseDeployRequest(['--local', '--predecessor-replacements-file', file]),
          host.executables,
        ),
      ).rejects.toThrow();
      expect(await Bun.file(host.artifactRoot).exists()).toBe(false);
      expect(await Bun.file(path.join(host.runtimeRoot, 'current')).exists()).toBe(false);
    }
    await writeFile(file, '[invalid JSON');
    await expect(
      deployProject(
        host.config,
        parseDeployRequest(['--local', '--predecessor-replacements-file', file]),
        host.executables,
      ),
    ).rejects.toThrow();
    for (const replacement of [
      { ...valid, candidateSha: 'd'.repeat(40) },
      { ...valid, sha: host.sha },
    ]) {
      await writeFile(file, JSON.stringify([replacement]));
      await expect(
        deployProject(
          host.config,
          parseDeployRequest(['--local', '--predecessor-replacements-file', file]),
          host.executables,
        ),
      ).rejects.toThrow('exact forward SHA');
      expect(await Bun.file(host.artifactRoot).exists()).toBe(false);
    }
    expect(Pm2PredecessorReplacementRequestsSchema.parse([valid])).toEqual([valid]);
  }, 120_000);

  test('unsupported programmatic modes and recovery refuse grants before transport work', async () => {
    const host = await createLoopbackDeployFixture();
    const replacements = [await request(host.sha)];
    const transport = {
      config: host.config,
      sha: host.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      predecessorReplacements: replacements,
      executables: host.executables,
    };
    for (const mode of ['actions', 'dispatched']) {
      await expect(
        executeDeployTransport({
          ...transport,
          mode: z.enum(['actions', 'dispatched']).parse(mode),
          startedAt: new Date(),
          orchestration: [],
        }),
      ).rejects.toThrow('direct or local forward deploy');
    }
    await expect(
      executeDeployTransport({
        ...transport,
        mode: 'local',
        plan: { ...transport.plan, kind: 'no-op' },
        startedAt: new Date(),
        orchestration: [],
      }),
    ).rejects.toThrow('direct or local forward deploy');
    await expect(prewarmDeployTransport(transport)).rejects.toThrow(
      'Prewarm does not accept predecessor replacements',
    );
    await expect(
      runDirect({
        ...transport,
        lifecycleMode: 'prewarm',
        withGateEvidence: false,
        transportRunId: 'prewarm-fixture',
      }),
    ).rejects.toThrow('Prewarm does not accept predecessor replacements');
    const operator = parseDeployRequest([
      '--predecessor-replacements-file',
      'absent.json',
    ]);
    await expect(prewarmProject(host.config, operator, host.executables)).rejects.toThrow(
      'Prewarm does not accept predecessor replacements',
    );
    await expect(
      resolveRequestedPlan(host.config, operator, host.executables),
    ).rejects.toThrow('Planning does not accept predecessor replacements');
    await expect(
      runDeployCli(host.config, [
        'plan',
        '--local',
        '--predecessor-replacements-file',
        'grants.json',
      ]),
    ).rejects.toThrow('Unknown plan option');
    for (const native of [false, true]) {
      expect(() =>
        parseDatabaseMaintenanceRecoveryArguments(
          ['--predecessor-replacements-file', 'grants.json'],
          native,
        ),
      ).toThrow('Usage: recover-database-maintenance');
      expect(() =>
        parseDeploymentReservationRecoveryArguments(
          ['--predecessor-replacements-file', 'grants.json'],
          native,
        ),
      ).toThrow('Usage: recover-deployment-reservations');
    }
    expect(await Bun.file(host.artifactRoot).exists()).toBe(false);
  }, 120_000);

  for (const calendar of [false, true]) {
    for (const mode of ['direct', 'local']) {
      test(`the public clean ${calendar ? 'calendar ' : ''}${mode} CLI carries the operator file to its checksummed runner`, async () => {
        const host = await createLoopbackDeployFixture();
        if (calendar) {
          await configureCalendarCandidateFixture(host);
          await declareGate(host.projectRoot);
        }
        const output = path.join(host.root, 'delivered-grants.json');
        const runner = host.config.runnerEntrypoint;
        // Observe the real launcher boundary, then refuse before any application activation.
        await writeFile(
          runner,
          `import { createHash } from 'node:crypto';
if (Bun.argv[2] === 'auto') {
  const args = Bun.argv.slice(2);
  const index = args.indexOf('--predecessor-replacements-file');
  const file = index >= 0 ? args[index + 1] : undefined;
  if (!file) throw new Error('Fixture runner did not receive the invocation grants');
  const text = await Bun.file(file).text();
  await Bun.write(${JSON.stringify(output)}, JSON.stringify({
    args, file, contents: JSON.parse(text),
    checksums: await Bun.file(file.slice(0, file.lastIndexOf('/')) + '/checksums.sha256').text(),
    fileSha256: createHash('sha256').update(text).digest('hex'),
  }));
  throw new Error('Fixture observed invocation grants before activation');
}
${await readFile(runner, 'utf8')}`,
        );
        // Only this fixture repository is committed; the shared source index is untouched.
        await git(
          host.projectRoot,
          'add',
          'scripts/runner.ts',
          ...(calendar
            ? [
                'scripts/project.ts',
                'package.json',
                'CHANGELOG.md',
                '.devkit/gate.json',
                '.gitignore',
              ]
            : []),
        );
        await git(
          host.projectRoot,
          'commit',
          '-m',
          'Observe invocation grants at runner',
        );
        await mkdir(host.artifactRoot, { recursive: true });
        const operatorFile = path.join(host.artifactRoot, 'operator grants.json');
        const cliFile = path.join(host.root, 'public-deploy-cli.ts');
        const resultFile = path.join(host.root, 'public-deploy-result.json');
        await writeFile(
          cliFile,
          `import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(Bun.resolveSync('stitchdevkit/release', import.meta.dir))};
import { project } from ${JSON.stringify(path.join(host.projectRoot, 'scripts/project.ts'))};
const releaseDeployConfig = defineReleaseDeployConfig({ ...${JSON.stringify(host.config)}, project });
await runReleaseProjectCommand({
  declaration: {
    releaseDeployConfig,
    deployObserver: {
      terminal: async (result) => {
        await Bun.write(${JSON.stringify(resultFile)}, JSON.stringify(result));
      },
    },
  },
  projectRoot: releaseDeployConfig.projectRoot,
  args: ['deploy', ...Bun.argv.slice(2)],
});
`,
        );
        const selected = calendar ? ['--component', 'backend', '--component', 'web'] : [];
        const environmentWith = {
          PATH: `${path.join(host.root, 'bin')}:${Bun.env.PATH}`,
          HOME: host.root,
          XDG_CONFIG_HOME: path.join(host.root, 'config'),
        };
        if (calendar) {
          const initialSha = await git(host.projectRoot, 'rev-parse', 'HEAD');
          await git(
            host.projectRoot,
            'tag',
            '-a',
            'v2026.09.24.1',
            '-m',
            'Initial calendar release',
          );
          // The consumer's own gate proved the commit the release is named for.
          await attestGate(host.projectRoot);
          const preparedFile = path.join(host.artifactRoot, 'prepared.json');
          for (const iteration of [0, 1]) {
            const prepared = await runProcess(
              [
                process.execPath,
                cliFile,
                'prepare',
                '--local',
                ...selected,
                '--out',
                preparedFile,
              ],
              host.projectRoot,
              { timeoutMs: 120_000, environmentWith },
            );
            if (prepared.exitCode !== 0)
              throw new Error(prepared.stdout + prepared.stderr);
            expect(prepared.exitCode).toBe(0);
            const named = PreparedProductReleaseSchema.parse(
              await Bun.file(preparedFile).json(),
            );
            expect(named.components).toEqual(['backend', 'web']);
            expect(named.sha).not.toBe(initialSha);
            expect(named.status).toBe(iteration === 0 ? 'bumped' : 'current');
            expect(
              await git(host.projectRoot, 'rev-parse', `${named.tag}^{commit}`),
            ).toBe(named.sha);
          }
        }
        const sha = await git(host.projectRoot, 'rev-parse', 'HEAD');
        const replacements = [await request(sha)];
        if (calendar) {
          for (const invalid of [
            {
              contents: [{ ...replacements[0], candidateSha: 'd'.repeat(40) }],
              selected,
              reason: 'exact forward SHA',
            },
            { contents: [{}], selected, reason: undefined },
            {
              contents: replacements,
              selected: ['--component', 'backend'],
              reason: 'product-candidate-not-prepared',
            },
          ]) {
            await writeFile(operatorFile, canonicalJson(invalid.contents));
            const refused = await runProcess(
              [
                process.execPath,
                cliFile,
                `--${mode}`,
                '--json',
                ...invalid.selected,
                '--predecessor-replacements-file',
                operatorFile,
              ],
              host.projectRoot,
              { timeoutMs: 120_000, environmentWith },
            );
            expect(refused.exitCode).toBe(1);
            const failed = ReleaseCommandResultSchema.parse(
              await Bun.file(resultFile).json(),
            );
            expect(failed.status).toBe('failed');
            if (invalid.reason) expect(failed.failure?.detail).toContain(invalid.reason);
            expect(await git(host.projectRoot, 'rev-parse', 'HEAD')).toBe(sha);
            expect(await Bun.file(output).exists()).toBe(false);
          }
        }
        await writeFile(operatorFile, `${canonicalJson(replacements)}\n`);
        const cli = await runProcess(
          [
            process.execPath,
            cliFile,
            `--${mode}`,
            '--json',
            ...selected,
            '--predecessor-replacements-file',
            operatorFile,
          ],
          host.projectRoot,
          {
            timeoutMs: 120_000,
            environmentWith: {
              PATH: `${path.join(host.root, 'bin')}:${Bun.env.PATH}`,
              HOME: host.root,
              XDG_CONFIG_HOME: path.join(host.root, 'config'),
            },
          },
        );
        // The fixture deliberately fails after it receives the grant; the public CLI records that failure.
        expect(cli.exitCode).toBe(1);
        const result = ReleaseCommandResultSchema.parse(
          await Bun.file(resultFile).json(),
        );
        expect(result).toMatchObject({
          command: 'deploy',
          status: 'failed',
          sha,
          transport: mode,
        });
        expect(await git(host.projectRoot, 'rev-parse', 'HEAD')).toBe(sha);
        expect(result.failure?.detail).not.toContain('product-candidate-not-prepared');
        expect(result.failure?.detail).not.toContain(
          'Planning does not accept predecessor replacements',
        );
        const delivered = InvocationSchema.parse(await Bun.file(output).json());
        expect(delivered.contents).toEqual(replacements);
        expect(delivered.args[0]).toBe('auto');
        expect(delivered.args).toContain(sha);
        expect(
          delivered.args[delivered.args.indexOf('--predecessor-replacements-file') + 1],
        ).toBe(delivered.file);
        expect(delivered.file).toMatch(
          /^\/tmp\/stitchdevkit-release-\d+-\d+\/predecessor-replacements\.json$/,
        );
        expect(delivered.file).not.toBe(operatorFile);
        expect(delivered.checksums).toContain(
          `${delivered.fileSha256}  predecessor-replacements.json\n`,
        );
        expect(await Bun.file(operatorFile).exists()).toBe(false);
        expect(await Bun.file(path.join(host.runtimeRoot, 'current')).exists()).toBe(
          false,
        );
      }, 180_000);
    }
  }

  test('the native launcher refuses foreign, unlisted, symlinked and prewarm grants', async () => {
    const host = await createLoopbackDeployFixture();
    const marker = path.join(host.root, 'boundary-must-not-run');
    await writeFile(
      host.config.runnerEntrypoint,
      `await Bun.write(${JSON.stringify(marker)}, 'runner executed');\n${await readFile(host.config.runnerEntrypoint, 'utf8')}`,
    );
    const replacements = [await request(host.sha)];
    await preparePortableArtifact({
      config: host.config,
      sha: host.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      predecessorReplacements: replacements,
    });
    const foreignFile = path.join(host.root, 'foreign-grants.json');
    await writeFile(foreignFile, `${canonicalJson(replacements)}\n`);
    for (const refusal of ['foreign', 'unlisted', 'symlink', 'prewarm']) {
      const staged = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
      await cp(host.artifactRoot, staged, { recursive: true });
      const grantFile = path.join(staged, 'predecessor-replacements.json');
      if (refusal === 'unlisted') {
        const manifest = path.join(staged, 'checksums.sha256');
        await writeFile(
          manifest,
          (await readFile(manifest, 'utf8'))
            .split('\n')
            .filter((line) => !line.endsWith('  predecessor-replacements.json'))
            .join('\n'),
        );
      } else if (refusal === 'symlink') {
        await rm(grantFile);
        await symlink(foreignFile, grantFile);
      }
      const checked = await runProcess(
        ['sha256sum', '--check', 'checksums.sha256'],
        staged,
      );
      expect(checked.exitCode).toBe(0);
      const result = await runProcess(
        [
          'bash',
          path.join(staged, 'release-launcher.sh'),
          '--sha',
          host.sha,
          '--mode',
          refusal === 'prewarm' ? 'prewarm' : 'auto',
          '--predecessor-replacements-file',
          refusal === 'foreign' ? foreignFile : grantFile,
        ],
        host.projectRoot,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(
        refusal === 'prewarm'
          ? 'Predecessor replacement is available only for an auto release'
          : 'Predecessor replacements must belong to the checksummed verified artifact',
      );
      expect(await Bun.file(marker).exists()).toBe(false);
    }
  }, 180_000);

  test('checksum tampering refuses the staged grant before the local runner executes', async () => {
    const host = await createLoopbackDeployFixture();
    const output = path.join(host.root, 'must-not-run');
    await writeFile(
      host.config.runnerEntrypoint,
      `if (Bun.argv[2] === 'auto') await Bun.write(${JSON.stringify(output)}, 'ran');\n${await readFile(host.config.runnerEntrypoint, 'utf8')}`,
    );
    const predecessorReplacements = [await request(host.sha)];
    const input = {
      config: host.config,
      sha: host.sha,
      activeSha: null,
      plan: loopbackReleasePlan,
      predecessorReplacements,
    };
    await preparePortableArtifact(input);
    const grantFile = path.join(host.artifactRoot, 'predecessor-replacements.json');
    const checksum = await readFile(
      path.join(host.artifactRoot, 'checksums.sha256'),
      'utf8',
    );
    expect(checksum).toContain(
      `${await fileSha256(grantFile)}  predecessor-replacements.json\n`,
    );
    await writeFile(grantFile, '[]\n');
    const checked = await runProcess(
      ['sha256sum', '--check', 'checksums.sha256'],
      host.artifactRoot,
    );
    expect(checked.exitCode).toBe(1);
    expect(checked.stdout).toContain('predecessor-replacements.json: FAILED');
    await expect(
      runLocal({
        ...input,
        invocationId: '10000000-0000-4000-8000-000000000999',
        executables: host.executables,
      }),
    ).rejects.toThrow();
    expect(await Bun.file(output).exists()).toBe(false);
    await preparePortableArtifact({ ...input, predecessorReplacements: undefined });
    expect(await Bun.file(grantFile).exists()).toBe(false);
    expect(
      await readFile(path.join(host.artifactRoot, 'checksums.sha256'), 'utf8'),
    ).not.toContain('predecessor-replacements.json');
  }, 180_000);
});
