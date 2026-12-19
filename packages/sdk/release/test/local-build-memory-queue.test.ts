import { expect, test } from 'bun:test';
import {
  createLocalBuildMemoryAdmission,
  LocalBuildMemoryRefusedError,
  type LocalMemoryMeasurement,
} from '../src/build/local-build-memory.ts';
import {
  STAGE_COMMAND_CEILING_MS,
  type StageOperatorInput,
} from '../src/engine/command.ts';

const INITIAL = 5318684672;
const RECOVERED = 5767168000;
function measurement(availableMemoryBytes: number): LocalMemoryMeasurement {
  return {
    availableMemoryBytes,
    hostAvailableMemoryBytes: availableMemoryBytes,
    cgroup: { status: 'not-applicable' },
  };
}
function command(
  name: string,
  memoryMb?: number,
  signal?: AbortSignal,
): StageOperatorInput {
  return {
    command: name,
    args: [],
    cwd: process.cwd(),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    ...(memoryMb === undefined ? {} : { buildResourceLimits: { memoryMb } }),
    ...(signal ? { signal } : {}),
  };
}

test('an individually oversized pending build waits for the active group and a fresh probe', async () => {
  const events: string[] = [];
  let probes = 0;
  let frontendSettled = false;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      events.push(`probe:${++probes}`);
      return measurement(probes === 1 ? INITIAL : RECOVERED);
    },
  });
  const backend = admission.run(command('backend', 2048), async () => {
    events.push('backend:start');
    started.resolve();
    await finish.promise;
    events.push('backend:end');
  });
  const frontend = admission.run(command('frontend', 5120), async () => {
    events.push('frontend:start');
  });
  const completed = Promise.allSettled([backend, frontend]);
  void frontend.then(
    () => {
      frontendSettled = true;
    },
    () => {
      frontendSettled = true;
    },
  );
  try {
    await started.promise;
    await Promise.resolve();
    expect(frontendSettled).toBe(false);
    expect(probes).toBe(1);
  } finally {
    finish.resolve();
    await completed;
  }
  expect((await completed).map((v) => v.status)).toEqual(['fulfilled', 'fulfilled']);
  expect(events).toEqual([
    'probe:1',
    'backend:start',
    'backend:end',
    'probe:2',
    'frontend:start',
  ]);
});

async function nextProbe(next: LocalMemoryMeasurement | Error) {
  const events: string[] = [];
  let probes = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      events.push(`probe:${++probes}`);
      if (probes === 1) return measurement(INITIAL);
      if (next instanceof Error) throw next;
      return next;
    },
  });
  const outcomes = await Promise.allSettled([
    admission.run(command('backend', 2048), async () => {
      events.push('backend:end');
    }),
    admission.run(command('frontend', 5120), async () => {
      events.push('frontend:start');
    }),
  ]);
  const refused = outcomes[1];
  if (
    refused?.status !== 'rejected' ||
    !(refused.reason instanceof LocalBuildMemoryRefusedError)
  )
    throw new Error('expected a typed frontend refusal');
  expect(outcomes[0]?.status).toBe('fulfilled');
  expect(events).toEqual(['probe:1', 'backend:end', 'probe:2']);
  return refused.reason;
}

/*
 * What the machine lacks is free memory, not a bound: a command that declares nothing starts in this
 * state, so the one that declares its budget starts too, alone, and the record says why.
 */
test('a fresh measurement short of the budget starts the frontend alone, its exact budget in the record', async () => {
  const events: string[] = [];
  const records: {
    command: string;
    localMemoryAdmission: string;
    requestedBytes: number | null;
  }[] = [];
  let probes = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => measurement(++probes === 1 ? INITIAL : INITIAL - 1),
    report: (record) => records.push(record),
  });
  await Promise.all([
    admission.run(command('backend', 2048), async () => {
      events.push('backend:end');
    }),
    admission.run(command('frontend', 5120), async () => {
      events.push('frontend:start');
    }),
  ]);
  expect(events).toEqual(['backend:end', 'frontend:start']);
  expect(
    records.map((record) => [
      record.command,
      record.localMemoryAdmission,
      record.requestedBytes,
    ]),
  ).toEqual([
    ['backend', 'admitted', 2048 * 1024 * 1024],
    ['frontend', 'alone-short-of-memory', 5368709120],
  ]);
});

test('a machine with no memory free refuses even a command that would run alone', async () => {
  const error = await nextProbe(measurement(0));
  expect(error.detail).toEqual({
    reason: 'headroom-insufficient',
    requiredBytes: 5368709120,
    measurement: measurement(0),
    command: 'frontend',
  });
});

test('a throwing fresh probe refuses pending work with the original cause', async () => {
  const cause = new Error('probe-failed');
  const error = await nextProbe(cause);
  expect(error.detail).toMatchObject({
    reason: 'measurement-unavailable',
    requiredBytes: 5368709120,
    measurement: null,
  });
  expect(error.cause).toBe(cause);
});

test('an unavailable cgroup at the fresh probe never admits the pending command', async () => {
  const unavailable: LocalMemoryMeasurement = {
    ...measurement(RECOVERED),
    cgroup: { status: 'unavailable', path: '/parent', reason: 'hierarchy-unreadable' },
  };
  const error = await nextProbe(unavailable);
  expect(error.detail).toMatchObject({
    reason: 'measurement-unavailable',
    requiredBytes: 5368709120,
    measurement: unavailable,
  });
});

test('a failed command frees its memory at once, and the waiting one still waits for the peer that holds the rest', async () => {
  const events: string[] = [];
  let probes = 0;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const failure = new Error('backend-failed');
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      events.push(`probe:${++probes}`);
      return measurement(probes === 1 ? INITIAL : RECOVERED);
    },
  });
  const completed = Promise.allSettled([
    admission.run(command('backend', 2048), async () => {
      events.push('backend:failed');
      throw failure;
    }),
    admission.run(command('peer', 1024), async () => {
      events.push('peer:start');
      started.resolve();
      await finish.promise;
      events.push('peer:end');
    }),
    admission.run(command('frontend', 5120), async () => {
      events.push('frontend:start');
    }),
  ]);
  try {
    await started.promise;
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    expect(probes).toBe(2);
    expect(events).not.toContain('frontend:start');
  } finally {
    finish.resolve();
    await completed;
  }
  const outcomes = await completed;
  expect(outcomes.map((v) => v.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
  expect(outcomes[0]).toMatchObject({ reason: failure });
  expect(events).toEqual([
    'probe:1',
    'backend:failed',
    'peer:start',
    'probe:2',
    'peer:end',
    'probe:3',
    'frontend:start',
  ]);
});

test('aborting the deferred command leaves the active group and next FIFO peer intact', async () => {
  const events: string[] = [];
  let probes = 0;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error('pending-cancelled');
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      events.push(`probe:${++probes}`);
      return measurement(probes === 1 ? INITIAL : RECOVERED);
    },
  });
  const backend = admission.run(command('backend', 2048), async () => {
    events.push('backend:start');
    started.resolve();
    await finish.promise;
    events.push('backend:end');
  });
  const frontend = admission.run(
    command('frontend', 5120, controller.signal),
    async () => {
      events.push('frontend:start');
    },
  );
  const peer = admission.run(command('peer', 5120), async () => {
    events.push('peer:start');
  });
  const completed = Promise.allSettled([backend, frontend, peer]);
  try {
    await started.promise;
    controller.abort(reason);
    await expect(frontend).rejects.toBe(reason);
    expect(events).not.toContain('peer:start');
  } finally {
    finish.resolve();
    await completed;
  }
  expect((await completed).map((v) => v.status)).toEqual([
    'fulfilled',
    'rejected',
    'fulfilled',
  ]);
  /* The abort asks for a fresh reading; the peer still does not fit beside the backend. */
  expect(events).toEqual([
    'probe:1',
    'backend:start',
    'probe:2',
    'backend:end',
    'probe:3',
    'peer:start',
  ]);
});

test('unbudgeted commands remain exclusive between budgeted groups with fresh probes', async () => {
  const events: string[] = [];
  let probes = 0;
  let active = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      expect(active).toBe(0);
      events.push(`probe:${++probes}`);
      return measurement(probes === 1 ? INITIAL : RECOVERED);
    },
  });
  const inputs = [
    command('backend', 2048),
    command('unknown'),
    command('frontend', 5120),
  ];
  await Promise.all(
    inputs.map((input) =>
      admission.run(input, async () => {
        expect(active).toBe(0);
        active++;
        events.push(input.command);
        await Promise.resolve();
        active--;
      }),
    ),
  );
  expect(events).toEqual([
    'probe:1',
    'backend',
    'probe:2',
    'unknown',
    'probe:3',
    'frontend',
  ]);
});

const GIB = 1024 * 1024 * 1024;

/** An admission over a fixed room, with commands a test ends by name and the peak it reserved. */
function ledgerOf(availableBytes: number) {
  const events: string[] = [];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  let reserved = 0;
  let peak = 0;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => measurement(availableBytes - reserved),
  });
  return {
    events,
    peak: () => peak,
    run(name: string, memoryGib?: number): Promise<void> {
      const gate = Promise.withResolvers<void>();
      gates.set(name, gate);
      const bytes = (memoryGib ?? 0) * GIB;
      return admission.run(
        command(name, memoryGib === undefined ? undefined : memoryGib * 1024),
        async () => {
          events.push(`${name}:start`);
          reserved += bytes;
          peak = Math.max(peak, reserved);
          await gate.promise;
          reserved -= bytes;
          events.push(`${name}:end`);
        },
      );
    },
    end(name: string): void {
      gates.get(name)?.resolve();
    },
    /** Resolves once the admission has measured and decided for everything that arrived. */
    async decided(): Promise<void> {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    },
  };
}

test('a waiting command starts when one running command ends, while another still runs', async () => {
  const ledger = ledgerOf(4 * GIB);
  const long = ledger.run('long', 2);
  const short = ledger.run('short', 2);
  const next = ledger.run('next', 2);
  await ledger.decided();
  expect(ledger.events).toEqual(['long:start', 'short:start']);
  ledger.end('short');
  await short;
  await ledger.decided();
  expect(ledger.events).toEqual(['long:start', 'short:start', 'short:end', 'next:start']);
  ledger.end('long');
  ledger.end('next');
  await Promise.all([long, next]);
  expect(ledger.peak()).toBe(4 * GIB);
});

test('a command that fits passes an older one that does not, once, and the older one is owed the freed memory', async () => {
  const ledger = ledgerOf(10 * GIB);
  const running = ledger.run('running', 4);
  const large = ledger.run('large', 7);
  const small = ledger.run('small', 2);
  await ledger.decided();
  expect(ledger.events).toEqual(['running:start', 'small:start']);
  const late = ledger.run('late', 1);
  await ledger.decided();
  expect(ledger.events).toEqual(['running:start', 'small:start']);
  ledger.end('small');
  await small;
  await ledger.decided();
  expect(ledger.events).not.toContain('late:start');
  ledger.end('running');
  await running;
  await ledger.decided();
  expect(ledger.events.slice(-2)).toEqual(['large:start', 'late:start']);
  ledger.end('large');
  ledger.end('late');
  await Promise.all([large, late]);
  expect(ledger.peak()).toBeLessThanOrEqual(10 * GIB);
});

test('a command that fits alone and not beside the running one waits and starts, and one larger than the machine runs alone once nothing else does', async () => {
  const ledger = ledgerOf(8 * GIB);
  const first = ledger.run('first', 6);
  const second = ledger.run('second', 6);
  const oversized = ledger.run('oversized', 9).catch((error: unknown) => error);
  await ledger.decided();
  expect(ledger.events).toEqual(['first:start']);
  ledger.end('first');
  await first;
  await ledger.decided();
  expect(ledger.events).toEqual(['first:start', 'first:end', 'second:start']);
  ledger.end('second');
  await second;
  await ledger.decided();
  expect(ledger.events.at(-1)).toBe('oversized:start');
  const beside = ledger.run('beside', 1);
  await ledger.decided();
  expect(ledger.events).not.toContain('beside:start');
  ledger.end('oversized');
  expect(await oversized).toBeUndefined();
  await ledger.decided();
  expect(ledger.events.at(-1)).toBe('beside:start');
  ledger.end('beside');
  await beside;
});

test('a command that declares no memory still runs alone', async () => {
  const ledger = ledgerOf(8 * GIB);
  const budgeted = ledger.run('budgeted', 1);
  const undeclared = ledger.run('undeclared');
  const after = ledger.run('after', 1);
  await ledger.decided();
  expect(ledger.events).toEqual(['budgeted:start', 'after:start']);
  ledger.end('budgeted');
  ledger.end('after');
  await Promise.all([budgeted, after]);
  await ledger.decided();
  expect(ledger.events.at(-1)).toBe('undeclared:start');
  const beside = ledger.run('beside', 1);
  await ledger.decided();
  expect(ledger.events).not.toContain('beside:start');
  ledger.end('undeclared');
  await undeclared;
  await ledger.decided();
  expect(ledger.events.at(-1)).toBe('beside:start');
  ledger.end('beside');
  await beside;
});

test('a measurement that began while a command ran is not taken as the idle one', async () => {
  let reserved = 0;
  let measuring: PromiseWithResolvers<void> | null = null;
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => {
      const seen = measurement(10 * GIB - reserved);
      /* The reading is taken at once and returned late, as a slow cgroup walk returns it. */
      await measuring?.promise;
      return seen;
    },
  });
  const ends = Promise.withResolvers<void>();
  const running = admission.run(command('running', 6 * 1024), async () => {
    reserved += 6 * GIB;
    await ends.promise;
    reserved -= 6 * GIB;
  });
  const large = admission.run(command('large', 7 * 1024), async () => {});
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  /* The next reading sees the running command's 6 GiB taken, and returns after that command ended. */
  measuring = Promise.withResolvers<void>();
  const late = admission.run(command('late', 1024), async () => {});
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  ends.resolve();
  await running;
  measuring.resolve();
  measuring = null;
  expect(
    (await Promise.allSettled([large, late])).map((outcome) => outcome.status),
  ).toEqual(['fulfilled', 'fulfilled']);
});

test('aborting the command the freed memory was owed to lets the one behind it start', async () => {
  const abort = new AbortController();
  const admission = createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => measurement(10 * GIB),
  });
  const holds = Promise.withResolvers<void>();
  const first = admission.run(command('first', 6 * 1024), () => holds.promise);
  const owed = admission
    .run(command('owed', 7 * 1024, abort.signal), async () => {})
    .catch((error: unknown) => error);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  let started = false;
  const behind = admission.run(command('behind', 1024), async () => {
    started = true;
  });
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  expect(started).toBe(false);
  abort.abort(new Error('cancelled'));
  await owed;
  await behind;
  expect(started).toBe(true);
  holds.resolve();
  await first;
});

/*
 * A gate inside the node's run place: its scope already holds the gate, so a stage that declares
 * the place's whole budget never fits the room measured beside it. Refused there, a campaign stage
 * failed after every test of the gate had passed. Inside a place it runs alone; a stage that
 * declares more than the place holds is still refused, with the place named.
 */
test('inside a node run place a stage that fits the place runs alone, and one larger than the place is refused', async () => {
  const MiB = 1024 * 1024;
  const placeBytes = 7168 * MiB;
  const besideTheGate = measurement(placeBytes - 130 * MiB);
  const records: { command: string; localMemoryAdmission: string }[] = [];
  const events: string[] = [];
  const inPlace = createLocalBuildMemoryAdmission({
    nodeRunPlace: { memoryLimitBytes: placeBytes },
    measure: async () => besideTheGate,
    report: (record) => records.push(record),
  });
  const finish = Promise.withResolvers<void>();
  const campaign = inPlace.run(command('campaign', 7168), async () => {
    events.push('campaign:start');
    await finish.promise;
    events.push('campaign:end');
  });
  /* Nothing starts beside the one that runs alone, even what would fit the room. */
  const small = inPlace.run(command('small', 64), async () => {
    events.push('small:start');
  });
  await Promise.resolve();
  await Bun.sleep(0); // sleeps: one turn of the loop in which the small stage must not start
  expect(events).toEqual(['campaign:start']);
  finish.resolve();
  await Promise.all([campaign, small]);
  expect(events).toEqual(['campaign:start', 'campaign:end', 'small:start']);
  expect(records.map((record) => [record.command, record.localMemoryAdmission])).toEqual([
    ['campaign', 'alone-in-node-run'],
    ['small', 'admitted'],
  ]);
  const frontend = await inPlace
    .run(command('frontend', 8192), async () => {
      events.push('frontend:start');
    })
    .catch((error: unknown) => error);
  expect(frontend).toBeInstanceOf(LocalBuildMemoryRefusedError);
  if (!(frontend instanceof LocalBuildMemoryRefusedError)) throw frontend;
  expect(frontend.detail).toMatchObject({
    reason: 'headroom-insufficient',
    requiredBytes: 8192 * MiB,
    placeMemoryLimitBytes: placeBytes,
  });
  expect(frontend.message).toContain(`node-run-place=${placeBytes}`);
  expect(events).not.toContain('frontend:start');
  /*
   * The control: outside a place nothing bounds the stage but the machine's free memory, so the
   * stage the place refused runs there alone, as one that declares nothing would.
   */
  const outsideRecords: string[] = [];
  await createLocalBuildMemoryAdmission({
    nodeRunPlace: null,
    measure: async () => besideTheGate,
    report: (record) => outsideRecords.push(record.localMemoryAdmission),
  }).run(command('frontend', 8192), async () => {
    events.push('outside:start');
  });
  expect(events.at(-1)).toBe('outside:start');
  expect(outsideRecords).toEqual(['alone-short-of-memory']);
});
