import { describe, expect, test } from 'bun:test';
import { chmod, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileSha256 } from 'stitchdevkit';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readWorkflow, shellOf, stringsIn } from '../../../../test/fixtures/workflow.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { formatReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';
import {
  assertPlanExecutedAsRequested,
  getWorkflowRunDisplayName,
  requireDeclaredWorkflow,
} from '../src/transports/actions.ts';
import {
  deployPlanIntentArgument,
  parseDeployRequest,
  parsePlanRequest,
} from '../src/transports/schemas.ts';
import { parseWorkflowRunId, watchWorkflowRun } from '../src/transports/workflow-run.ts';
import { addLauncherGuardian } from './fixtures/launcher-artifact.ts';

const tempRoot = temporaryRoots();

describe('single-command deploy transports', () => {
  test('parses the three explicit modes from one command surface', () => {
    expect(parseDeployRequest([])).toEqual({
      mode: 'direct',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    });
    expect(parseDeployRequest(['--actions'])).toEqual({
      mode: 'actions',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    });
    expect(parseDeployRequest(['--direct', '--component', 'backend'])).toEqual({
      mode: 'direct',
      forceFull: false,
      components: ['backend'],
      dirty: false,
      repairHistory: false,
      json: false,
    });
    expect(parseDeployRequest(['--local', '--force-full', '--json'])).toEqual({
      mode: 'local',
      forceFull: true,
      dirty: false,
      repairHistory: false,
      json: true,
    });
  });

  test('a history repair combines with nothing else', () => {
    expect(parseDeployRequest(['--local', '--repair-history'])).toMatchObject({
      mode: 'local',
      repairHistory: true,
    });
    for (const conflicting of [
      ['--repair-history', '--dirty'],
      ['--repair-history', '--force-full'],
      ['--repair-history', '--rollback', 'f'.repeat(40)],
      ['--actions', '--repair-history'],
    ]) {
      expect(() => parseDeployRequest(conflicting)).toThrow('combines with nothing else');
    }
  });

  test('a snapshot deploy is explicit and stays on a working-tree transport', () => {
    expect(parseDeployRequest(['--local', '--dirty'])).toMatchObject({
      mode: 'local',
      dirty: true,
    });
    expect(parsePlanRequest(['--dirty'])).toMatchObject({ dirty: true });
    /*
     * The dispatcher runs on the operator's machine and holds the same tree
     * `direct` snapshots, so it may snapshot too. It used to be refused with a
     * sentence belonging to `dispatched`, which closed the hosted path for the
     * one operator who needs it: after an update leaves the tree dirty,
     * `--dirty` existed only on `direct`, so a machine that could not reach
     * production had no escape on either path.
     */
    expect(parseDeployRequest(['--actions', '--dirty'])).toMatchObject({
      mode: 'actions',
      dirty: true,
    });
    /* The run itself has no working tree, and that refusal is the real one. */
    expect(() => parseDeployRequest(['--dispatched', '--dirty'])).toThrow(
      'no working tree to snapshot',
    );
    expect(() => parseDeployRequest(['--dirty', '--rollback', 'f'.repeat(40)])).toThrow(
      'the working tree is not involved',
    );
  });

  test('rejects lifecycle choreography and conflicting transports', () => {
    expect(() => parseDeployRequest(['rehearse'])).toThrow(
      'Unknown deploy option: rehearse',
    );
    expect(() => parseDeployRequest(['--candidate-digest', 'a'.repeat(64)])).toThrow(
      'Unknown deploy option: --candidate-digest',
    );
    expect(() => parseDeployRequest(['--direct', '--local'])).toThrow(
      'Deploy accepts one transport mode',
    );
  });

  test('a transport declaration makes the bare command take the declared default', () => {
    expect(parseDeployRequest([], 'actions')).toEqual({
      mode: 'actions',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    });
    expect(parseDeployRequest(['--local'], 'actions')).toEqual({
      mode: 'local',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    });
  });

  test('exact predecessor grants accompany only a direct or local forward deploy', () => {
    for (const mode of ['--direct', '--local']) {
      expect(
        parseDeployRequest([
          mode,
          '--predecessor-replacements-file',
          '/operator/exact grants.json',
        ]),
      ).toMatchObject({ predecessorReplacementsFile: '/operator/exact grants.json' });
    }
    for (const mode of ['--actions', '--dispatched']) {
      expect(() =>
        parseDeployRequest([mode, '--predecessor-replacements-file', 'grants.json']),
      ).toThrow('direct or local forward deploy');
    }
    expect(() =>
      parseDeployRequest(['--predecessor-replacements-file', 'grants.json'], 'actions'),
    ).toThrow('direct or local forward deploy');
    expect(() =>
      parseDeployRequest([
        '--rollback',
        'a'.repeat(40),
        '--predecessor-replacements-file',
        'grants.json',
      ]),
    ).toThrow('direct or local forward deploy');
    for (const maintenance of [
      ['--repair-history'],
      ['--reanchor-equivalent-history', `${'a'.repeat(40)}:${'b'.repeat(40)}`],
    ]) {
      expect(() =>
        parseDeployRequest([
          ...maintenance,
          '--predecessor-replacements-file',
          'grants.json',
        ]),
      ).toThrow('combines with nothing else');
    }
    expect(() =>
      parsePlanRequest(['--predecessor-replacements-file', 'grants.json']),
    ).toThrow('Unknown plan option');
    expect(() => parseDeployRequest(['--predecessor-replacements-file'])).toThrow(
      'requires a file path',
    );
    expect(() =>
      parseDeployRequest(['--predecessor-replacements-file', '--local']),
    ).toThrow('requires a file path');
  });

  test('the plan subcommand accepts deploy intent flags and an output file', () => {
    expect(parsePlanRequest([])).toEqual({
      mode: 'direct',
      forceFull: false,
      dirty: false,
    });
    expect(
      parsePlanRequest(['--force-full', '--out', '.release-artifacts/plan.json']),
    ).toEqual({
      mode: 'direct',
      forceFull: true,
      dirty: false,
      out: '.release-artifacts/plan.json',
    });
    expect(parsePlanRequest(['--component', 'backend', '--local'])).toEqual({
      mode: 'local',
      forceFull: false,
      components: ['backend'],
      dirty: false,
    });
    expect(() => parsePlanRequest(['--dispatched'])).toThrow('Unknown plan option');
  });

  test('the operator plan intent survives the dispatch boundary verbatim', () => {
    expect(deployPlanIntentArgument({ forceFull: false })).toBe('');
    expect(deployPlanIntentArgument({ forceFull: true })).toBe('--force-full');
    expect(deployPlanIntentArgument({ forceFull: false, components: ['backend'] })).toBe(
      '--component backend',
    );
  });

  test('gate evidence accompanies only a dispatched deploy', () => {
    expect(
      parseDeployRequest([
        '--dispatched',
        '--gate-evidence',
        '.release-artifacts/gate-evidence.json',
        '--result-file',
        'release-result.json',
      ]),
    ).toEqual({
      mode: 'dispatched',
      gateEvidencePath: '.release-artifacts/gate-evidence.json',
      resultFile: 'release-result.json',
      forceFull: false,
      dirty: false,
      repairHistory: false,
      json: false,
    });
    expect(() =>
      parseDeployRequest(['--direct', '--gate-evidence', 'evidence.json']),
    ).toThrow('gate evidence accompanies only a dispatched deploy');
    expect(
      parseDeployRequest([
        '--dispatched',
        '--prewarm-evidence',
        '.release-artifacts/prewarm-evidence.json',
      ]),
    ).toMatchObject({
      mode: 'dispatched',
      prewarmEvidencePath: '.release-artifacts/prewarm-evidence.json',
    });
    expect(() =>
      parseDeployRequest(['--direct', '--prewarm-evidence', 'prewarm.json']),
    ).toThrow('prewarm evidence accompanies only a dispatched deploy');
    expect(
      parseDeployRequest(['--direct', '--release-intent-file', 'release-intent.json']),
    ).toMatchObject({ releaseIntentFile: 'release-intent.json' });
  });

  test('judges the executed plan by execution content, not by its prose', () => {
    const requested = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'forced full release',
      changedPaths: ['package.json'],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: ['service'],
      gates: ['service-gate'],
      builds: ['service-build'],
      outputs: ['build-output'],
      reusedOutputs: [],
      processes: ['service-api'],
      processOutputs: { 'service-api': ['build-output'] },
      probes: [],
      databaseImpact: false,
    });
    /* One consumer's exact failure shape: same plan, differently explained. */
    expect(() =>
      assertPlanExecutedAsRequested(requested, {
        ...requested,
        reason: 'unclassified path forces a full release: some/path',
      }),
    ).not.toThrow();
    expect(() =>
      assertPlanExecutedAsRequested(requested, { ...requested, gates: [] }),
    ).toThrow(/fields: gates.*already activated and verified/s);
  });

  test('correlates the exact GitHub Actions run URL', () => {
    expect(
      parseWorkflowRunId(
        'https://github.com/example/example-service/actions/runs/31246124713',
      ),
    ).toBe(31246124713);
    expect(getWorkflowRunDisplayName('a'.repeat(40), 'Release foundation')).toBe(
      'aaaaaaa · Release foundation',
    );
  });

  test('retries only transient watch failures for the same run', async () => {
    let attempts = 0;
    await watchWorkflowRun({
      runId: 42,
      cwd: process.cwd(),
      backoffMs: 0,
      sleep: async () => undefined,
      execute: async () => {
        attempts += 1;
        return attempts === 1
          ? { exitCode: 1, stdout: '', stderr: 'HTTP 502' }
          : {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 42,
                status: 'completed',
                conclusion: 'success',
              }),
              stderr: '',
            };
      },
    });
    expect(attempts).toBe(2);
  });

  test('auto launcher holds one lock while the orchestrator owns fresh verification', async () => {
    /* Absolute: the launcher runs only from a root it recognises. */
    const root = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
    const sha = 'a'.repeat(40);
    await Bun.write(path.join(root, 'release-runner.js'), 'fixture\n');
    await Bun.write(
      path.join(root, 'runtime-outputs.tsv'),
      `release-runner.js\t${await fileSha256(path.join(root, 'release-runner.js'))}\trelease-runner.js\n`,
    );
    await Bun.write(path.join(root, 'release-sha'), `${sha}\n`);
    await Bun.write(
      path.join(root, 'release-launcher.sh'),
      await Bun.file(
        path.resolve(import.meta.dir, '../src/artifact/release-launcher.sh'),
      ).text(),
    );
    await chmod(path.join(root, 'release-launcher.sh'), 0o755);
    await Bun.write(path.join(root, 'source.bundle'), 'source\n');
    await Bun.write(path.join(root, 'release-plan.json'), '{}\n');
    const checksumNames = [
      'runtime-outputs.tsv',
      'release-runner.js',
      'release-launcher.sh',
      'release-sha',
      'source.bundle',
      'release-plan.json',
    ];
    const checksumLines = await Promise.all(
      checksumNames.map(
        async (name) => `${await fileSha256(path.join(root, name))}  ${name}`,
      ),
    );
    await Bun.write(path.join(root, 'checksums.sha256'), `${checksumLines.join('\n')}\n`);
    await Bun.write(
      path.join(root, 'fake-bun'),
      '#!/usr/bin/env bash\ncase "$2" in lock-file) echo "$OUTPUT.lock";; lock-wait-seconds) echo 5;; runtime-root) echo "$RUNTIME_ROOT";; launcher-settings) printf \'%s\\n5\\n%s\\n\' "$OUTPUT.lock" "$RUNTIME_ROOT";; *) printf "%s " "$@" >> "$OUTPUT"; printf "\\n" >> "$OUTPUT";; esac\n',
    );
    await chmod(path.join(root, 'fake-bun'), 0o755);
    await Bun.write(
      path.join(root, 'bun'),
      '#!/usr/bin/env bash\nexec "$FAKE_BUN" "$@"\n',
    );
    await chmod(path.join(root, 'bun'), 0o755);
    await Bun.write(
      path.join(root, 'systemd-run'),
      '#!/usr/bin/env bash\nprintf "%s " "$@" >> "$OUTPUT.systemd"\nprintf "\\n" >> "$OUTPUT.systemd"\n',
    );
    await chmod(path.join(root, 'systemd-run'), 0o755);
    const output = `${root}.args`;
    /*
     * The launcher writes siblings of its root, not children, so each one is
     * named here. `${output}.systemd` was missing and survived every run —
     * small, and it accumulated one file per test forever.
     */
    tempRoot.adopt(output, `${output}.lock`, `${output}.systemd`, `${root}.runtime`);
    const processPath = Bun.env.PATH;
    if (!processPath) throw new Error('PATH is required for launcher test');
    const { exitCode, stderr } = await runProcess(
      [
        'bash',
        path.join(root, 'release-launcher.sh'),
        '--sha',
        sha,
        '--plan-file',
        path.join(root, 'release-plan.json'),
        '--source-bundle',
        path.join(root, 'source.bundle'),
      ],
      process.cwd(),
      {
        exact: true,
        environment: {
          PATH: `${root}:${processPath}`,
          OUTPUT: output,
          RUNTIME_ROOT: `${root}.runtime`,
          FAKE_BUN: path.join(root, 'fake-bun'),
        },
      },
    );
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    const calls = await readFile(output, 'utf8');
    expect(calls).toContain('release-runner.js auto --sha');
    expect(calls).not.toContain('release-runner.js verify --sha');
    expect(await readFile(`${output}.systemd`, 'utf8')).toContain(
      'release-runner.js gc --sha',
    );
    const persistedChecksums = await readFile(
      path.join(`${root}.runtime`, 'state/runtime/runners', sha, 'checksums.sha256'),
      'utf8',
    );
    expect(persistedChecksums).not.toContain('source.bundle');
    expect(persistedChecksums).not.toContain('release-plan.json');
  });

  test('production owns a detached launcher after the client command returns', async () => {
    /* Absolute: the launcher runs only from a root it recognises. */
    const root = await tempRoot.under('/tmp', 'stitchdevkit-release-detached-');
    const sha = 'b'.repeat(40);
    const invocationId = '10000000-0000-4000-8000-000000000777';
    const output = `${root}.state`;
    const runtimeRoot = `${root}.runtime`;
    tempRoot.adopt(
      `${output}.started`,
      `${output}.finished`,
      `${output}.args`,
      `${output}.lock`,
      `${output}.home`,
      `${output}.scope`,
      runtimeRoot,
    );
    await Bun.write(path.join(root, 'release-runner.js'), 'fixture\n');
    await Bun.write(path.join(root, 'release-sha'), `${sha}\n`);
    await Bun.write(
      path.join(root, 'release-launcher.sh'),
      await Bun.file(
        path.resolve(import.meta.dir, '../src/artifact/release-launcher.sh'),
      ).text(),
    );
    await chmod(path.join(root, 'release-launcher.sh'), 0o755);
    await Bun.write(path.join(root, 'source.bundle'), 'source\n');
    await Bun.write(path.join(root, 'release-plan.json'), '{}\n');
    await Bun.write(path.join(root, 'publication.json'), '{"fixture":true}\n');
    await Bun.write(path.join(root, 'release-intent.json'), '{"schemaVersion":1}\n');
    await addLauncherGuardian(root, runtimeRoot);
    const checksumNames = [
      'release-launcher-guardian.js',
      'release-launcher-context.json',
      'release-runner.js',
      'release-launcher.sh',
      'release-sha',
      'source.bundle',
      'release-plan.json',
      'publication.json',
      'release-intent.json',
    ];
    const checksumLines = await Promise.all(
      checksumNames.map(
        async (name) => `${await fileSha256(path.join(root, name))}  ${name}`,
      ),
    );
    await Bun.write(path.join(root, 'checksums.sha256'), `${checksumLines.join('\n')}\n`);
    await Bun.write(
      path.join(root, 'bun'),
      `#!/usr/bin/env bash
case "$1" in
  */release-launcher-guardian.js|*/observer.js) exec ${JSON.stringify(process.execPath)} "$@" ;;
esac
case "$2" in
  lock-file) echo "$OUTPUT.lock" ;;
  lock-wait-seconds) echo 5 ;;
  runtime-root) echo "$RUNTIME_ROOT" ;;
  launcher-settings) printf '%s\\n5\\n%s\\n' "$OUTPUT.lock" "$RUNTIME_ROOT" ;;
  auto) printf '%s\n' "$*" > "$OUTPUT.args"; printf '%s' "\${HOME:-}" > "$OUTPUT.home"; printf '%s|%s' "\${DEVKIT_NODE_ROOT:-}" "\${PM2_HOME:-}" > "$OUTPUT.scope"; touch "$OUTPUT.started"; sleep 3; touch "$OUTPUT.finished" ;;
esac
`,
    );
    await chmod(path.join(root, 'bun'), 0o755);
    await Bun.write(
      path.join(root, 'systemd-run'),
      `#!/usr/bin/env bash
set -euo pipefail
unit=""
unitEnv=()
while [ $# -gt 0 ]; do
  case "$1" in
    --quiet|--collect|--property=*) shift ;;
    --unit) unit="$2"; shift 2 ;;
    --setenv=*) unitEnv+=("\${1#--setenv=}"); shift ;;
    *) break ;;
  esac
done
[[ "$unit" == stitchdevkit-release-gc-* ]] && exit 0
# A transient unit owns its own process group and gets only what --setenv gives it, as the
# real systemd-run does; OUTPUT and RUNTIME_ROOT are the bun stub's own.
setsid nohup env -i "\${unitEnv[@]}" "OUTPUT=$OUTPUT" "RUNTIME_ROOT=$RUNTIME_ROOT" "$@" >/dev/null 2>&1 &
`,
    );
    await chmod(path.join(root, 'systemd-run'), 0o755);
    const processPath = Bun.env.PATH;
    if (!processPath) throw new Error('PATH is required for launcher test');
    const detached = await runProcess(
      [
        'bash',
        path.join(root, 'release-launcher.sh'),
        '--detach',
        '--sha',
        sha,
        '--transport-run-id',
        'direct-test',
        '--invocation-id',
        invocationId,
        '--plan-file',
        path.join(root, 'release-plan.json'),
        '--publication-file',
        path.join(root, 'publication.json'),
        '--release-intent-file',
        path.join(root, 'release-intent.json'),
        '--source-bundle',
        path.join(root, 'source.bundle'),
      ],
      process.cwd(),
      {
        leaves: 'the detached release run outlives the launcher',
        drainTimeoutMs: 2_000,
        environment: {
          PATH: `${root}:${processPath}`,
          OUTPUT: output,
          RUNTIME_ROOT: runtimeRoot,
          DEVKIT_NODE_ROOT: `${root}.node`,
          PM2_HOME: `${root}.pm2`,
        },
      },
    );
    expect(detached.exitCode).toBe(0);
    /*
     * Detachment is proved causally, not by a clock. This asserted that the
     * client returned within 400ms, which is not the property — it is a
     * machine fast enough that day. It reddened a whole release run at 581ms
     * while the launcher was behaving exactly as designed, and a gate that
     * fails from someone else's load teaches re-running instead of reading.
     *
     * The work the fixture performs takes three seconds. A client that waited
     * for it could not have returned before it finished, so the absence of the
     * finish marker at the moment the command returns is the same statement
     * with nothing borrowed from the host.
     */
    expect(await Bun.file(`${output}.finished`).exists()).toBe(false);
    await until(() => Bun.file(`${output}.finished`).exists(), 15_000);
    expect(await Bun.file(`${output}.started`).exists()).toBe(true);
    expect(await Bun.file(`${output}.finished`).exists()).toBe(true);
    // The JSON evidence reaches the engine as the verified files, never as argument values.
    const args = await readFile(`${output}.args`, 'utf8');
    expect(args).toMatch(/--publication-file \S+\/publication\.json/);
    expect(args).toMatch(/--release-intent-file \S+\/release-intent\.json/);
    expect(args).not.toContain('{"fixture":true}');
    // The guardian owns this scratch and can remove it as soon as the detached work ends.
    await until(async () => !(await stat(root).catch(() => null)), 15_000);
    expect(await stat(root).catch(() => null)).toBeNull();
    // The launcher runs here without HOME; the engine still gets the account's home directory.
    // The account's home from passwd, which a run's own HOME (a gate home) does not change.
    const account = await runProcess(
      ['getent', 'passwd', String(process.getuid?.())],
      process.cwd(),
    );
    expect(await readFile(`${output}.home`, 'utf8')).toBe(
      account.stdout.split(':')[5] ?? '',
    );
    /* The unit gets nothing of the caller's environment but what is set: the node scope is. */
    expect(await readFile(`${output}.scope`, 'utf8')).toBe(`${root}.node|${root}.pm2`);
    /*
     * The guardian files the attempt after the launcher has gone; this test's teardown must
     * not run first, or the late write recreates the runtime root in the real /tmp.
     */
    const attempts = path.join(runtimeRoot, 'state/runtime/attempts');
    await until(
      async () =>
        // tolerates: an attempts directory the guardian has not made yet; the wait goes on.
        (await readdir(attempts).catch(() => [])).some((name) =>
          name.startsWith(`${sha}-`),
        ),
      15_000,
      'the guardian filed the attempt',
    );
  });

  /*
   * Both refusals fire during bootstrap, on a host where production is already
   * stopped and the operator cannot look the contract up. Each therefore has to
   * state the rule, not only that it was broken.
   */
  test('states the contract when a launcher call breaks it', async () => {
    /* Absolute, and deliberately outside the set the launcher accepts. */
    const outside = await tempRoot.under('/tmp', 'devkit-bootstrap-');
    const launcher = path.join(outside, 'release-launcher.sh');
    await Bun.write(
      launcher,
      await Bun.file(
        path.resolve(import.meta.dir, '../src/artifact/release-launcher.sh'),
      ).text(),
    );
    await chmod(launcher, 0o755);

    const {
      exitCode: directoryExit,
      stdout: directoryStdout,
      stderr: directoryError,
    } = await runProcess(['bash', launcher], process.cwd(), { exact: true });
    const directoryOutput = directoryError || directoryStdout;
    expect(directoryExit).not.toBe(0);
    expect(directoryOutput).toContain('/tmp/release-*');
    expect(directoryOutput).toContain('state/runtime/runners');

    /* Absolute, and deliberately inside it. */
    const accepted = await tempRoot.under('/tmp', 'release-contract-');
    const acceptedLauncher = path.join(accepted, 'release-launcher.sh');
    await Bun.write(acceptedLauncher, await Bun.file(launcher).text());
    await chmod(acceptedLauncher, 0o755);
    await Bun.write(path.join(accepted, 'release-sha'), `${'a'.repeat(40)}\n`);
    await Bun.write(
      path.join(accepted, 'checksums.sha256'),
      `${await fileSha256(acceptedLauncher)}  release-launcher.sh\n${await fileSha256(path.join(accepted, 'release-sha'))}  release-sha\n`,
    );

    const {
      exitCode: argumentExit,
      stdout: argumentStdout,
      stderr: argumentError,
    } = await runProcess(
      ['bash', acceptedLauncher, '--command', 'bootstrap'],
      process.cwd(),
      { exact: true },
    );
    const argumentOutput = argumentError || argumentStdout;
    expect(argumentExit).not.toBe(0);
    expect(argumentOutput).toContain('--sha');
    expect(argumentOutput).toContain('--mode auto|prewarm');
  });

  test('keeps the Actions job thin and returns a compact stable result', async () => {
    const workflow = await readWorkflow(
      path.resolve(
        devkitPackageRoot,
        'release/templates/github-actions/devkit-release.yml',
      ),
    );
    const jobs = Object.values(workflow.jobs);
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs) expect(job['runs-on']).toBe('ubuntu-latest');
    const shell = shellOf(workflow);
    expect(shell).toContain('cd scripts/release && bun install --frozen-lockfile');
    expect(shell).toContain('--plan-file');
    const text = stringsIn(workflow);
    for (const refused of [
      'self-hosted',
      'ssh-keyscan',
      'upload-artifact',
      'download-artifact',
    ])
      expect(
        text.filter((value) => value.includes(refused)),
        refused,
      ).toEqual([]);

    const result = ReleaseCommandResultSchema.parse({
      schemaVersion: 4,
      command: 'deploy',
      status: 'succeeded',
      sha: 'a'.repeat(40),
      transport: 'actions',
      runId: '42',
      startedAt: '2026-08-10T00:00:00.000Z',
      finishedAt: '2026-08-10T00:00:42.000Z',
      durationMs: 42_000,
      orchestration: [
        {
          id: 'repository',
          startedAt: '2026-08-10T00:00:00.000Z',
          finishedAt: '2026-08-10T00:00:01.000Z',
          durationMs: 1_000,
        },
      ],
      unattributedOrchestration: [
        {
          startedAt: '2026-08-10T00:00:01.000Z',
          finishedAt: '2026-08-10T00:00:42.000Z',
          durationMs: 41_000,
        },
      ],
      stages: [
        {
          id: 'prepare',
          startedAt: '2026-08-10T00:00:01.000Z',
          finishedAt: '2026-08-10T00:00:19.400Z',
          durationMs: 18_400,
        },
        {
          id: 'activate',
          startedAt: '2026-08-10T00:00:19.400Z',
          finishedAt: '2026-08-10T00:00:26.500Z',
          durationMs: 7_100,
        },
        {
          id: 'verify',
          startedAt: '2026-08-10T00:00:26.500Z',
          finishedAt: '2026-08-10T00:00:35.500Z',
          durationMs: 9_000,
        },
      ],
      cleanup: {
        mode: 'deferred',
        intentId: '00000000-0000-4000-8000-000000000000',
        evidenceReference: null,
        inspectedReleases: 0,
        retainedReleases: 0,
        removedReleases: 0,
        interruptedCandidatesRemoved: 0,
        temporaryLinkRemoved: false,
        operations: [
          { id: 'inventory', durationMs: 0 },
          { id: 'release-removal', durationMs: 0 },
          { id: 'interrupted-candidates', durationMs: 0 },
          { id: 'temporary-link', durationMs: 0 },
        ],
      },
      freshVerification: {
        sha: 'a'.repeat(40),
        startedAt: '2026-08-10T00:00:35.500Z',
        finishedAt: '2026-08-10T00:00:42.000Z',
        durationMs: 6_500,
      },
      verificationOperations: [],
      activationOperations: [],
      plan: {
        schemaVersion: 5,
        kind: 'selective',
        reason: 'backend changed',
        changedPaths: ['packages/backend/index.ts'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: ['backend'],
        gates: ['backend-check'],
        builds: ['backend-build'],
        outputs: ['packages/backend/dist'],
        reusedOutputs: ['packages/frontend/.next'],
        processes: ['backend'],
        processOutputs: { backend: ['packages/backend/dist'] },
        probes: ['backend-ready'],
        databaseImpact: false,
      },
      candidate: { digest: 'b'.repeat(64), reused: false },
      processActions: { backend: 'reconcile', frontend: 'skip' },
      processDecisions: {
        backend: { action: 'reconcile', reason: 'target-binding-change' },
        frontend: { action: 'skip', reason: 'unselected' },
      },
      serviceAvailability: {
        status: 'not-measured',
        targetBindingStrategy: 'disruptive',
        interruptionMs: null,
      },
      publication: {
        status: 'published',
        targetRef: 'refs/heads/main',
        publishDeferred: false,
        failure: null,
      },
      probes: { 'backend-ready': 'passed' },
      reportPaths: ['/srv/example/state/runtime/receipts/a.json'],
      slo: {
        budget: 'selective',
        limitMs: 60_000,
        durationMs: 42_000,
        breached: false,
      },
      failure: null,
    });
    expect(formatReleaseResult(result)).toBe(
      [
        '✓ deployed aaaaaaa',
        '  scope       backend',
        '  local       repository=1.0s',
        '  remote      prepare=18.4s · activate=7.1s · verify=9.0s',
        '  activate-ops ',
        '  parallel    cleanup=0.0s · fresh-verify=6.5s',
        '  cleanup     inventory=0.0s · release-removal=0.0s · interrupted-candidates=0.0s · temporary-link=0.0s',
        '  verify      1/1 passed',
        '  verify-ops  ',
        '  unattributed 41.000s',
        '  service policy disruptive · downtime not measured: no availability probe measured this release and no process activation was recorded',
        '  total       42.0s',
        '  slo         within the 60s warm-cached-release/selective budget',
      ].join('\n'),
    );
  });
});

test('the hosted transport names the workflow a project declares and refuses one that declares none', () => {
  expect(requireDeclaredWorkflow({ githubWorkflow: 'deploy.yml' })).toBe('deploy.yml');
  expect(() => requireDeclaredWorkflow({})).toThrow('actions-workflow-undeclared');
});
