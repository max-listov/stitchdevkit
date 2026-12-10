import { describe, expect, test } from 'bun:test';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import {
  createObservedTargetRegistry,
  listObservedTargets,
} from '../src/runtime/target/observed-targets.ts';
import { createRuntimePlan, type RuntimeCapability } from '../src/runtime/target/plan.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

const capabilities = (extra: Partial<RuntimeCapability> = {}): RuntimeCapability[] => [
  {
    target: 'systemd',
    operations: ['observe', 'start', 'stop'],
    readiness: ['adapter'],
    reason: null,
    ...extra,
  },
];

function definition(input: {
  osUid: number;
  port: { kind: 'none' } | { kind: 'fixed'; port: number };
}) {
  return RuntimeDefinitionSchema.parse({
    schema: 'runtime-definition/v1',
    id: 'fixture',
    revision: 1,
    label: 'A declared owner and a declared port',
    actions: [
      {
        id: 'bot',
        target: {
          kind: 'systemd',
          domain: 'user',
          osUid: input.osUid,
          unit: 'bot.service',
        },
        role: 'primary',
        ownership: 'owned',
        desired: 'running',
        readiness: { kind: 'adapter', state: 'running', timeoutMs: 1_000 },
        port: input.port,
        envAllowlist: [],
        secretRefs: [],
        environmentBindings: [],
        endpoints: [],
      },
    ],
    edges: [],
    remoteDependencies: [],
    maxParallel: 1,
  });
}

const identity = (uid: number) => `systemd:user:${uid}:bot.service`;

describe('a declared owner is verified or is not declared', () => {
  test('a uid this kind cannot become is refused before anything is touched', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 0, port: { kind: 'none' } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[identity(0), { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.effect).toBe('blocked');
    expect(plan.steps[0]?.blockedReason).toContain('cannot become uid 0');
  });

  test('the uid this kind does act as passes, so the rule is about the value', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'none' } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[identity(501), { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
    expect(plan.steps[0]?.effect).toBe('start');
  });

  test('a kind that honours the uid it is given declares nothing and refuses nothing', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 0, port: { kind: 'none' } }),
      capabilities: capabilities(),
      observed: new Map([[identity(0), { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
  });
});

describe('a declared fixed port is refused before the start, not after it', () => {
  test('a port another process holds blocks the step with the port in the reason', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[identity(501), { status: 'stopped' }]]),
      portHolders: new Map([[45_713, 'occupied']]),
    });
    expect(plan.steps[0]?.effect).toBe('blocked');
    expect(plan.steps[0]?.blockedReason).toContain('45713');
  });

  test('a free port does not block, so the refusal is about the holder', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[identity(501), { status: 'stopped' }]]),
      portHolders: new Map([[45_713, 'free']]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
  });

  test('a running target holding its own port is the ordinary case and is not refused', () => {
    /*
     * The one false refusal this check could produce, and the reason it is fenced
     * on an explicit `stopped`: the occupier of a running target's port is usually
     * that target.
     */
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([
        [
          identity(501),
          {
            status: 'running',
            identity: {
              nodeId: 'node',
              bootId: 'boot',
              targetIdentity: identity(501),
              startToken: '7:1',
              managerInvocation: '1',
            },
          },
        ],
      ]),
      portHolders: new Map([[45_713, 'occupied']]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
    expect(plan.steps[0]?.effect).toBe('reuse');
  });

  test('an unreadable observation is not evidence of a conflict', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([
        [identity(501), { status: 'unknown', reason: 'systemd status: failed' }],
      ]),
      portHolders: new Map([[45_713, 'occupied']]),
    });
    /* The unknown observation is what blocks it, and it says so in its own words. */
    expect(plan.steps[0]?.blockedReason).toBe('systemd status: failed');
  });
});

describe('a driver that was told nowhere to look says that, not that it cannot', () => {
  const page = (adapters: Parameters<typeof listObservedTargets>[0]['adapters']) =>
    listObservedTargets({
      adapters,
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });

  test('launchd enumerates the declared domain and reads a loaded idle job as stopped', async () => {
    const listing = await page({
      launchd: createLaunchdRuntimeAdapter({
        nodeId: 'node',
        bootId: async () => 'boot',
        enumerate: { domains: [{ domain: 'system', osUid: null }] },
        /*
         * The domain print and a single job's print are two different questions to
         * one command, and the listing asks both: what launchd holds, then — for
         * each sighting it believes is running — what the manager says about that
         * one right now. The second answer outranks the first by design, so a
         * fixture that answered the domain to every `print` reported every running
         * job as stopped.
         */
        command: hostCommandStub(async (request) => ({
          exitCode: 0,
          stdout:
            request.args[1] === 'system'
              ? [
                  'system = {',
                  '\tservices = {',
                  '\t\t812\t0\tcom.example.live',
                  '\t\t-\t0\tcom.example.idle',
                  '\t\t-\t78\tcom.example.failed',
                  '\t}',
                  '}',
                ].join('\n')
              : request.args[1] === 'system/com.example.live'
                ? 'pid = 812\nruns = 3\n'
                : '',
          stderr: '',
        })),
      }),
    });
    const driver = listing.drivers[0];
    if (driver?.status !== 'listed') throw new Error('the driver listed');
    expect(driver.targets.map((entry) => [entry.identity, entry.status])).toEqual([
      ['com.example.live', 'running'],
      ['com.example.idle', 'stopped'],
      ['com.example.failed', 'stopped'],
    ]);
    /* The exit status is the thing a person needs and is not a verdict. */
    expect(driver.targets[2]?.detail).toBe('last exit status 78');
  });

  test('launchd with no declared domain refuses by name instead of asking its own', async () => {
    const listing = await page({
      launchd: createLaunchdRuntimeAdapter({
        nodeId: 'node',
        bootId: async () => 'boot',
        command: hostCommandStub(async () => {
          throw new Error('launchctl must not be asked without a declared domain');
        }),
      }),
    });
    expect(listing.drivers[0]).toEqual({
      status: 'unsupported',
      kind: 'launchd',
      reason:
        'this node declares no launchd domain to enumerate, and a domain cannot be guessed',
    });
  });
});
