import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ACTION_REQUIRED_EXIT,
  type ConsumerInstallDeclaration,
  type createConsumerUpdateLaunch,
} from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import { ConsumerUpdateRunResultSchema } from '../src/consumer-update/run-contract.ts';
import { admissionPause } from '../src/consumer-update/run-launch.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  consumerOwnerAdmissionFixture,
  consumerOwnerOutcomeFixture,
  declareConsumerGates,
} from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();

const DECLARATION: ConsumerInstallDeclaration = {
  schemaVersion: 1,
  packages: [
    {
      name: 'stitchdevkit',
      packageFile: 'package.json',
      section: 'devDependencies',
    },
  ],
};

/**
 * `devkit consumer-update` as an operator types it, down to the launch the controller
 * creates. Only the native pieces (controller descriptor, Wire, lease, worker) are
 * stand-ins; the CLI grammar, declaration file and run orchestration are real.
 */
async function adoptThroughCli(
  flags: (declarationFile: string) => string[],
  worker: { stdout: unknown; stderr?: string; exitCode?: number },
  options: {
    /** The repository declares its gates (`invalid`: in a file that is no declaration). */
    gates?: boolean | 'invalid';
    /** The worker waits for its admission before it answers, as a real one does. */
    waitsForAdmission?: boolean;
    /** What the issuer answers, call by call, given the admission it grants; the last repeats. */
    answers?: (granted: unknown) => { httpStatus: number; payload: unknown }[];
  } = {},
) {
  const root = await tempRoot('consumer-first-adoption-');
  if (options.gates === 'invalid') {
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(
      path.join(root, '.devkit/gate.json'),
      '{"schemaVersion":2,"commands":[]}\n',
    );
  } else if (options.gates !== false) await declareConsumerGates(root);
  const fixture = await consumerOwnerAdmissionFixture(root);
  const declarationFile = path.join(root, 'install.json');
  await writeFile(declarationFile, JSON.stringify(DECLARATION));
  const workerPath = path.join(root, 'worker.ts');
  const admittedPath = path.join(root, 'admitted');
  await writeFile(
    workerPath,
    `${options.waitsForAdmission ? `while (!(await Bun.file(${JSON.stringify(admittedPath)}).exists())) await Bun.sleep(20);\n` : ''}${worker.stderr ? `console.error(${JSON.stringify(worker.stderr)});\n` : ''}${
      worker.stdout === undefined
        ? ''
        : `console.log(${JSON.stringify(JSON.stringify({ result: worker.stdout }))});\n`
    }process.exit(${worker.exitCode ?? 0});\n`,
  );
  const launches: Parameters<typeof createConsumerUpdateLaunch>[0][] = [];
  const output: string[] = [];
  const diagnostics: string[] = [];
  const pauses: (AbortSignal | undefined)[] = [];
  let issued = 0;
  const answer = () => {
    const answers = options.answers?.(fixture.response) ?? [
      { httpStatus: 200, payload: fixture.response },
    ];
    const next = answers[Math.min(issued, answers.length - 1)];
    issued++;
    if (!next) throw new Error('the issuer answers');
    return next;
  };
  const code = await runDevkitCli({
    args: [
      'consumer-update',
      root,
      '--issuer',
      'issuer-one',
      '--json',
      ...flags(declarationFile),
    ],
    stdout: (value) => output.push(value),
    stderr: () => {},
    consumerUpdate: (input) =>
      runConsumerUpdate({
        ...input,
        onDiagnostic: (detail) => diagnostics.push(detail),
        pause: async (_ms, signal) => {
          pauses.push(signal);
        },
        readController: async () => ({
          schema: 'consumer-update-controller/v1',
          executable: process.execPath,
          digest: 'a'.repeat(64),
          version: '1.2.3',
          workerExecutable: process.execPath,
          workerExecutableDigest: 'a'.repeat(64),
        }),
        readProfile: async () =>
          HostAppsProfileSchema.parse({
            schema: 'host-apps-profile/v1',
            mode: 'systemd',
            nodeId: 'local-profile-name',
            environment: 'dev',
            stateRoot: path.join(root, 'host-apps'),
            releaseLifecycleTopic: 'fixture.lifecycle',
            releaseLifecycleTransport: {
              kind: 'stitchwire-events/v1',
              socketPath: path.join(root, 'wire.sock'),
            },
          }),
        /* The machine is an inner node: a test reads no zone off the host it runs on. */
        readZone: async () => ({ zone: 'inner', file: '/fixture/etc/stitch/zone' }),
        wire: () => ({
          status: async () => ({ nodeId: 'peer-one' }),
          invokeService: async () => {
            const next = answer();
            return {
              v: 7,
              traceId: crypto.randomUUID(),
              outcome: {
                status: 'response',
                delivery: 'received',
                httpStatus: next.httpStatus,
                payload: JSON.stringify(next.payload),
              },
            };
          },
          stream: () => {
            throw new Error('unexpected stream');
          },
          close: () => {},
        }),
        createLaunch: async (launch) => {
          launches.push(launch);
          return {
            intent: fixture.response.exactProof.lease.launch,
            staging: root,
            updaterPath: workerPath,
            argv: [process.execPath, workerPath],
            release: async () => {},
          };
        },
        readLease: async () => fixture.response.exactProof.lease,
        deliver: async () => {
          await writeFile(admittedPath, 'admitted');
        },
      }),
  });
  return {
    root,
    code,
    launches,
    diagnostics,
    pauses,
    issued,
    result: ConsumerUpdateRunResultSchema.parse(JSON.parse(output.join(''))),
  };
}

test('a first adoption declared with --install reaches the launch and applies', async () => {
  const adopted = await adoptThroughCli((file) => ['--install', file], {
    stdout: consumerOwnerOutcomeFixture('applied'),
  });
  expect(adopted.launches).toHaveLength(1);
  expect(adopted.launches[0]?.install).toEqual(DECLARATION);
  expect(adopted.result.status).toBe('applied');
  expect(adopted.code).toBe(0);
});

/*
 * A repository with one installation boundary needs no declaration file: its first adoption
 * declares DevKit in the root `package.json`, which is what the operator otherwise wrote by hand.
 */
test('an undeclared first adoption declares the ownership of one root', async () => {
  const adopted = await adoptThroughCli(() => [], {
    stdout: consumerOwnerOutcomeFixture('applied'),
  });
  expect(adopted.launches).toHaveLength(1);
  expect(adopted.launches[0]).toHaveProperty('install', {
    schemaVersion: 1,
    packages: [
      { name: 'stitchdevkit', packageFile: 'package.json', section: 'devDependencies' },
    ],
  });
});

/*
 * A first installation is verified by the repository's own gates. Without them it is answered as an
 * update of such a repository is — adoption required, with the command that writes them — and at
 * once, by the controller: before a launch is written or any issuer asked, so an unreachable issuer
 * cannot hide the cause.
 */
test('a first installation without declared gates requires adoption before any launch or issuer', async () => {
  const refused = await adoptThroughCli(
    () => [],
    { stdout: consumerOwnerOutcomeFixture('applied') },
    { gates: false },
  );
  expect(refused.launches).toHaveLength(0);
  expect(refused.issued).toBe(0);
  expect(refused.result.status).toBe('adoption-required');
  expect(refused.result.outcome).toMatchObject({
    mode: 'adoption-required',
    requirement: 'missing-gate-declaration',
  });
  expect(refused.result.detail).toBe(
    `consumer-install-gate-declaration-missing: .devkit/gate.json is absent and package.json is missing; declare .devkit/gate.json or provide package.json with scripts "check" and "test". A first installation is verified by the repository's gates: add the scripts, or write ${refused.root}/.devkit/gate.json, then install again: devkit gate-declaration '${refused.root}' --scripts <script>[,<script>…]`,
  );
});

/* A declaration this DevKit cannot read is answered as an update with it is, before anything runs. */
test('a first installation with a declaration that is no declaration requires adoption before any launch', async () => {
  const refused = await adoptThroughCli(
    () => [],
    { stdout: consumerOwnerOutcomeFixture('applied') },
    { gates: 'invalid' },
  );
  expect(refused.launches).toHaveLength(0);
  expect(refused.issued).toBe(0);
  expect(refused.result.status).toBe('adoption-required');
  expect(refused.result.outcome).toMatchObject({
    mode: 'adoption-required',
    requirement: 'invalid-gate-declaration',
  });
  expect(refused.result.detail).toStartWith(
    `consumer-install-gate-declaration-invalid: ${refused.root}/.devkit/gate.json is not a gate declaration`,
  );
});

/*
 * The issuer says a retry clears its refusal: the controller asks again, says so once however often
 * it asks, pauses under the run's cancellation, and the update applies.
 */
const busy = {
  httpStatus: 409,
  payload: {
    error: {
      code: 'consumer-update-issuer-busy',
      message: "another admission of this consumer holds the issuer's state",
      retryable: true,
    },
  },
};

test('a refusal the issuer marks retryable is asked again, and the installation applies', async () => {
  const adopted = await adoptThroughCli(
    () => [],
    { stdout: consumerOwnerOutcomeFixture('applied') },
    {
      waitsForAdmission: true,
      answers: (granted) => [busy, busy, busy, { httpStatus: 200, payload: granted }],
    },
  );
  expect(adopted.issued).toBe(4);
  expect(
    adopted.diagnostics.filter((line) =>
      line.includes('consumer-update-admission-refused: 409 consumer-update-issuer-busy'),
    ),
  ).toHaveLength(1);
  expect(adopted.pauses).toHaveLength(3);
  expect(adopted.pauses.every((signal) => signal instanceof AbortSignal)).toBeTrue();
  expect(adopted.result.status).toBe('applied');
});

test('an unreadable declaration stops before any launch exists', async () => {
  const adopted = await adoptThroughCli((file) => ['--install', `${file}.missing`], {
    stdout: consumerOwnerOutcomeFixture('applied'),
  });
  expect(adopted.launches).toHaveLength(0);
  expect(adopted.result.status).toBe('failed');
  expect(adopted.result.detail).toContain(
    'consumer-update-install-declaration-unreadable',
  );
});

/**
 * What an applied update tells its operator is decided by the worker's exit code and by what
 * its outcome holds: a pin left in the consumer is an action to take (its own status and exit
 * code), a nonzero exit with nothing left is a failure, and a clean exit says what it did not scan.
 */
const OLD_DIGEST = 'a'.repeat(64);
const NEW_DIGEST = 'c'.repeat(64);
const WITH_A_PIN = {
  ...consumerOwnerOutcomeFixture('applied'),
  historicalReferences: [],
  staleReferences: [
    {
      file: 'scripts/release/parity.test.ts',
      line: 34,
      name: OLD_DIGEST,
      kind: 'digest',
      replacement: NEW_DIGEST,
    },
  ],
  digestScan: 'performed',
};

test('an applied update that leaves a pin is an action to take, with its own exit code', async () => {
  const left = await adoptThroughCli((file) => ['--install', file], {
    stdout: WITH_A_PIN,
    exitCode: ACTION_REQUIRED_EXIT,
  });
  expect(left.result.status).toBe('applied-action-required');
  expect(left.code).toBe(ACTION_REQUIRED_EXIT);
  expect(left.result.detail).toContain('scripts/release/parity.test.ts:34');
  expect(left.result.detail).toContain(NEW_DIGEST);
});

test('the action-required code with no pin to name is a failure, not an action', async () => {
  const empty = await adoptThroughCli((file) => ['--install', file], {
    stdout: consumerOwnerOutcomeFixture('applied'),
    exitCode: ACTION_REQUIRED_EXIT,
  });
  expect(empty.result.status).toBe('failed');
  expect(empty.code).toBe(1);
});

test('a clean update with nothing earlier to scan says so instead of claiming a full scan', async () => {
  const clean = await adoptThroughCli((file) => ['--install', file], {
    stdout: consumerOwnerOutcomeFixture('applied'),
  });
  expect(clean.result.status).toBe('applied');
  expect(clean.code).toBe(0);
  expect(clean.result.detail).toContain('no earlier suite was left');
});

/* The pause before a retry ends the moment the run is cancelled, not when its time is up. */
test('the pause before asking again ends with the cancellation of the run', async () => {
  await expect(admissionPause(60_000, AbortSignal.abort())).rejects.toThrow();
  const cancellation = new AbortController();
  const paused = admissionPause(60_000, cancellation.signal);
  cancellation.abort();
  await expect(paused).rejects.toThrow();
});
