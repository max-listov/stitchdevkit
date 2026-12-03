import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { CONSUMER_BREAKING_CHANGES_FILE } from '../src/consumer-update/breaking-changes.ts';
import { startConsumerUpdateChild } from '../src/consumer-update/child.ts';
import { runConsumerUpdate } from '../src/consumer-update/run.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  consumerOwnerAdmissionFixture,
  consumerOwnerOutcomeFixture,
  declareConsumerGates,
} from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();

/** Real child lifetime tests with synthetic authority data; no native proof acceptance. */
async function lifetimeFixture() {
  const root = await tempRoot('consumer-owner-lifetime-');
  await declareConsumerGates(root);
  const fixture = await consumerOwnerAdmissionFixture(root);
  const workerPath = path.join(root, 'worker.ts');
  const settledPath = path.join(root, 'settled');
  await writeFile(
    workerPath,
    `await Bun.sleep(150);
await Bun.write(${JSON.stringify(settledPath)}, 'settled');
console.log(${JSON.stringify(JSON.stringify({ result: consumerOwnerOutcomeFixture('applied') }))});
`,
  );
  let released = false;
  let exited = false;
  let spawned = false;
  let closed = false;
  let cancelled = false;
  const input: Parameters<typeof runConsumerUpdate>[0] = {
    request: { root, issuer: 'issuer-one' },
    readProfile: async () =>
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'historical-local-profile-name',
        environment: 'dev',
        stateRoot: path.join(root, 'host-apps'),
        releaseLifecycleTopic: 'fixture.lifecycle',
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: path.join(root, 'wire.sock'),
        },
      }),
    readController: async () => ({
      schema: 'consumer-update-controller/v1',
      executable: process.execPath,
      digest: 'a'.repeat(64),
      version: '1.2.3',
      workerExecutable: process.execPath,
      workerExecutableDigest: 'a'.repeat(64),
    }),
    /* The machine is an inner node: a test reads no zone off the host it runs on. */
    readZone: async () => ({ zone: 'inner', file: '/fixture/etc/stitch/zone' }),
    wire: () => ({
      status: async () => ({ nodeId: 'peer-one' }),
      invokeService: async () => ({
        v: 7,
        traceId: crypto.randomUUID(),
        outcome: {
          status: 'response',
          delivery: 'received',
          httpStatus: 200,
          payload: JSON.stringify(fixture.response),
        },
      }),
      stream: () => {
        throw new Error('unexpected stream');
      },
      close: () => {
        closed = true;
      },
    }),
    createLaunch: async ({ nodeId }) => {
      expect(nodeId).toBe('peer-one');
      return {
        intent: fixture.response.exactProof.lease.launch,
        staging: root,
        updaterPath: workerPath,
        argv: [process.execPath, workerPath],
        release: async () => {
          expect(!spawned || exited).toBeTrue();
          released = true;
        },
      };
    },
    spawn: async (options) => {
      spawned = true;
      const child = await startConsumerUpdateChild(options);
      return {
        ...child,
        exited: child.exited.then((code) => {
          exited = true;
          return code;
        }),
      };
    },
    readLease: async () => fixture.response.exactProof.lease,
    deliver: async () => {},
    cancel: async () => {
      cancelled = true;
    },
  };
  return {
    input,
    workerPath,
    settledPath,
    state: () => ({ released, exited, spawned, closed, cancelled }),
  };
}

test('failed cancellation and a throwing diagnostic retain the child through exit and cleanup', async () => {
  const fixture = await lifetimeFixture();
  const wire = fixture.input.wire;
  if (!wire) throw new Error('fixture Wire factory missing');
  fixture.input.wire = (options) => ({
    ...wire(options),
    invokeService: async () => {
      throw new Error('fixture-authority-refused');
    },
  });
  fixture.input.cancel = async () => {
    throw new Error('fixture-cancel-sidecar-refused');
  };
  let diagnostics = 0;
  fixture.input.onDiagnostic = () => {
    diagnostics++;
    throw new Error('fixture-stderr-closed');
  };
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('failed');
  expect(result.detail).toBe('fixture-authority-refused');
  expect(diagnostics).toBe(1);
  expect(fixture.state()).toMatchObject({
    spawned: true,
    exited: true,
    released: true,
    closed: true,
  });
  expect(await Bun.file(fixture.settledPath).text()).toBe('settled');
});

test('abort after intent registration prevents launching a worker and releases its runtime', async () => {
  const fixture = await lifetimeFixture();
  const signal = new AbortController();
  const createLaunch = fixture.input.createLaunch;
  if (!createLaunch) throw new Error('fixture launch factory missing');
  fixture.input.signal = signal.signal;
  fixture.input.createLaunch = async (...args) => {
    const launch = await createLaunch(...args);
    signal.abort(new Error('fixture-cancelled-before-spawn'));
    return launch;
  };
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('cancelled');
  expect(result.workerPid).toBeNull();
  expect(fixture.state()).toEqual({
    released: true,
    exited: false,
    spawned: false,
    closed: true,
    cancelled: false,
  });
  expect(await Bun.file(fixture.settledPath).exists()).toBeFalse();
});

test('abort after admission delivery waits for transaction settlement and reports the actual applied result', async () => {
  const fixture = await lifetimeFixture();
  const signal = new AbortController();
  fixture.input.signal = signal.signal;
  fixture.input.deliver = async () => {
    signal.abort(new Error('fixture-parent-cancelled-during-transaction'));
  };
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('applied');
  expect(result.outcome?.mode).toBe('applied');
  expect(fixture.state()).toEqual({
    released: true,
    exited: true,
    spawned: true,
    closed: true,
    cancelled: false,
  });
  expect(await Bun.file(fixture.settledPath).text()).toBe('settled');
});

for (const terminal of [false, true]) {
  test(`early worker ${terminal ? 'refused lease' : 'exit'} preserves the actual bounded refusal`, async () => {
    const fixture = await lifetimeFixture();
    await writeFile(
      fixture.workerPath,
      'console.error("Consumer update legacy writer still running: pid 12345"); process.exit(1);\n',
    );
    const readLease = fixture.input.readLease;
    if (!readLease) throw new Error('fixture lease reader missing');
    fixture.input.readLease = terminal
      ? async (...args) => {
          const lease = await readLease(...args);
          return lease ? { ...lease, phase: 'refused' } : null;
        }
      : async () => null;
    const result = await runConsumerUpdate(fixture.input);
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(1);
    expect(result.detail).toContain(
      'Consumer update legacy writer still running: pid 12345',
    );
    expect(fixture.state()).toMatchObject({ exited: true, released: true, closed: true });
  });
}

test('an origin label that cannot be read leaves the authority refusal as the reported failure', async () => {
  const fixture = await lifetimeFixture();
  const wire = fixture.input.wire;
  if (!wire) throw new Error('fixture Wire factory missing');
  fixture.input.wire = (options) => ({
    ...wire(options),
    invokeService: async () => {
      throw new Error('fixture-authority-refused');
    },
  });
  fixture.input.readOriginHost = async () => {
    throw new Error('EACCES: fixture origin profile unreadable');
  };
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('failed');
  expect(result.detail).toBe('fixture-authority-refused');
});

/** An applied run whose verified target ships a register with one entry, refused by the issuer. */
async function appliedRunWithRegister(installed: string | null) {
  const fixture = await lifetimeFixture();
  const createLaunch = fixture.input.createLaunch;
  if (!createLaunch) throw new Error('fixture launch missing');
  let target = '';
  fixture.input.createLaunch = async (request) => {
    const launch = await createLaunch(request);
    target = launch.intent.suite.version;
    await mkdir(launch.intent.updaterRoot, { recursive: true });
    await writeFile(
      path.join(launch.intent.updaterRoot, CONSUMER_BREAKING_CHANGES_FILE),
      `# Consumer breaking changes\n\n## 0.0.1 → ${target}\n\nRename it.\n`,
    );
    return launch;
  };
  const wire = fixture.input.wire;
  if (!wire) throw new Error('fixture Wire factory missing');
  fixture.input.wire = (options) => ({
    ...wire(options),
    invokeService: async () => {
      throw new Error('fixture-authority-refused');
    },
  });
  if (installed !== null) {
    const root = fixture.input.request.root;
    await mkdir(path.join(root, '.devkit'), { recursive: true });
    await writeFile(
      path.join(root, '.devkit/dependencies.json'),
      JSON.stringify({
        schemaVersion: 6,
        release: { version: installed },
        archive: `.devkit/archives/stitchdevkit-${installed}.tgz`,
        packageFiles: ['package.json'],
      }),
    );
  }
  const result = await runConsumerUpdate(fixture.input);
  return { result, target };
}

test('an applied run the issuer refuses still names its route from the register of the verified target', async () => {
  const first = await appliedRunWithRegister(null);
  expect(first.result.status).toBe('failed');
  /* No receipt: a first installation, which has no route to describe. */
  expect(first.result.changes).toEqual({
    installed: null,
    target: first.target,
    entries: [],
  });
  const update = await appliedRunWithRegister('0.0.1');
  expect(update.result.changes).toEqual({
    installed: '0.0.1',
    target: update.target,
    entries: [{ from: '0.0.1', to: update.target, text: 'Rename it.' }],
  });
});

test('on an outer node an update asks no issuer on another node: refused before a launch or a call', async () => {
  const fixture = await lifetimeFixture();
  const wire = fixture.input.wire;
  if (!wire) throw new Error('fixture Wire factory missing');
  let calls = 0;
  fixture.input.wire = (options) => ({
    ...wire(options),
    invokeService: async () => {
      calls++;
      throw new Error('an outer node called another node');
    },
  });
  let launches = 0;
  fixture.input.createLaunch = async () => {
    launches++;
    throw new Error('an outer node launched an update meant for another node');
  };
  fixture.input.readZone = async () => ({
    zone: 'outer',
    file: '/fixture/etc/stitch/zone',
  });
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('failed');
  expect(result.detail).toBe(
    'consumer-update-outer-node-refused: /fixture/etc/stitch/zone says outer; an outer node answers the inner nodes and publishes its own topic, and calls no other node through the wire',
  );
  expect([calls, launches, fixture.state().spawned]).toEqual([0, 0, false]);
});

test('on an outer node the own node is still its issuer, and asking it reads no zone', async () => {
  const fixture = await lifetimeFixture();
  fixture.input.request = { ...fixture.input.request, issuer: 'peer-one' };
  let zoneReads = 0;
  fixture.input.readZone = async () => {
    zoneReads++;
    return { zone: 'outer', file: '/fixture/etc/stitch/zone' };
  };
  const result = await runConsumerUpdate(fixture.input);
  expect(result.status).toBe('applied');
  expect(result.issuer).toBe('peer-one');
  expect(zoneReads).toBe(0);
});
