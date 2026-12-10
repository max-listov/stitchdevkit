import { afterEach, beforeAll, expect } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcessBytes,
  runProcess,
  spawnUnderTest,
} from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { readRunAdmissions, releaseRun } from '../../src/run/admission.ts';
import {
  type WorkloadLaunchRequest,
  WorkloadLaunchResultSchema,
} from '../../src/run/workload/launch-contract.ts';
import { cachedCompilation } from './compiled-binary.ts';
import { installPackedWorkloadFixture } from './packed-workload-installer.ts';
import { writePublicWorkloadConsumer } from './public-workload-consumer.ts';

/** One actual packed CLI and its owned invocations per test file. */
export function publicWorkloadLaunchFixture() {
  const tempRoot = temporaryRoots({ lifetime: 'file' });
  const paths = { root: '', entry: '', consumer: '' };
  const contexts: Array<Awaited<ReturnType<typeof fixture>>> = [];

  beforeAll(async () => {
    paths.root = await tempRoot('public-workload-launch-');
    const targetRoot = path.join(paths.root, 'installed');
    await installPackedWorkloadFixture(paths.root, targetRoot);
    paths.entry =
      hostAppsPlatformPaths({ targetRoot }).nodeReleaseExecutables.workloadRun ?? '';
    expect(paths.entry.endsWith('/node-workload-run')).toBe(true);
    const source = path.join(paths.root, 'public-consumer.ts');
    paths.consumer = path.join(paths.root, 'public-consumer');
    await writePublicWorkloadConsumer(source);
    const sourceDigest = sha256Hex(
      `${Bun.version}\0${await readFile(source, 'utf8')}`,
    ).slice(0, 16);
    await cachedCompilation({
      name: `public-workload-consumer-${sourceDigest}`,
      destination: paths.consumer,
      compileInto: async (staged, scratch) => {
        const build = await runProcess(
          [process.execPath, 'build', '--compile', source, '--outfile', staged],
          scratch,
          { timeoutMs: 120_000 },
        );
        if (build.exitCode !== 0 || build.stderr !== '')
          throw new Error(
            `public-consumer compile failed (exit ${build.exitCode}): ${build.stderr}`,
          );
      },
    });
    expect(() =>
      Bun.resolveSync('@stitchdevkit/release/run-workload', paths.root),
    ).toThrow();
  }, 180000);

  afterEach(async () => {
    for (const context of contexts.splice(0)) {
      for (const held of (await readRunAdmissions(context.stateRoot)).admissions)
        await releaseRun({ stateRoot: context.stateRoot, admissionId: held.admissionId });
      await rm(context.root, { recursive: true, force: true });
    }
  });

  async function fixture() {
    const directory = await tempRoot.under(paths.root, 'invocation-');
    const scratchRoot = path.join(directory, 'scratch');
    const stateRoot = path.join(directory, 'state');
    await mkdir(scratchRoot);
    const profileFile = path.join(directory, 'profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'finite-example',
        environment: 'production',
        stateRoot,
      }),
    );
    await writeFile(
      path.join(directory, 'run-envelope.json'),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          budget: { memoryMb: 256, cpuPercent: 100, scratchMb: 8 },
          concurrentRuns: 1,
          placement: { manager: 'system', slice: 'system.slice' },
        },
      }),
    );
    return { root: directory, scratchRoot, stateRoot, profileFile };
  }
  async function context() {
    const value = await fixture();
    contexts.push(value);
    return value;
  }
  function request(value: Awaited<ReturnType<typeof fixture>>): WorkloadLaunchRequest {
    return {
      schema: 'node-workload-request/v1',
      label: 'public-launch-fixture',
      mode: 'disposable',
      profileFile: value.profileFile,
      executable: '/bin/cat',
      args: [],
      cwd: value.root,
      scratchRoot: value.scratchRoot,
      timeoutMs: 10000,
      maxOutputBytes: 65536,
      maxStdinBytes: 65536,
    };
  }
  async function launch(value: WorkloadLaunchRequest, stdin = new Uint8Array()) {
    const directory = await tempRoot.under(paths.root, 'consumer-');
    const requestFile = path.join(directory, 'request.json');
    const resultFile = path.join(directory, 'result.json');
    const pidFile = path.join(directory, 'launcher.pid');
    await writeFile(requestFile, JSON.stringify(value));
    const child = spawnUnderTest(
      [paths.consumer, paths.entry, requestFile, resultFile, pidFile],
      {
        cwd: directory,
        stdin,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const collected = collectProcessBytes(child);
    return {
      child,
      resultFile,
      pidFile,
      async complete() {
        const { stdout, stderr, exitCode } = await collected;
        const result = WorkloadLaunchResultSchema.parse(
          JSON.parse(await readFile(resultFile, 'utf8')),
        );
        return { stdout, stderr, exitCode, result };
      },
    };
  }

  return { paths, context, request, launch };
}
