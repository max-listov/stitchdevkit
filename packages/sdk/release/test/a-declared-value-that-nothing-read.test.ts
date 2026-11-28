import { describe, expect, test } from 'bun:test';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { createLaunchdRuntimeAdapter } from '../src/runtime/driver/launchd-driver.ts';
import { createPm2RuntimeAdapter } from '../src/runtime/driver/pm2-driver.ts';
import {
  createObservedTargetRegistry,
  listObservedTargets,
} from '../src/runtime/target/observed-targets.ts';
import { createRuntimePlan, type RuntimeCapability } from '../src/runtime/target/plan.ts';
import { hostCommandStub } from './fixtures/host-command-stub.ts';

/*
 * Two values a target declared and this node read nowhere, and one listing that
 * could not be asked.
 *
 * `osUid` reached the pm2 identity string and nothing else; a fixed `port`
 * reached one condition about reused endpoints and nothing that asked whether the
 * port was available. Neither was an escalation — the driver runs as the node's
 * user whatever is written — and both were worse than a missing feature: a
 * declared value that LOOKS like a check returns a silent yes to every value, so
 * whoever writes a definition is told their statement was honoured when it was
 * read into a string.
 *
 * The third fixture here is the other half of the same rule. pm2 and launchd could
 * not enumerate because nothing had declared WHERE to look, and answering that
 * with the same `unsupported` as a driver with no such code made «the node was not
 * configured» indistinguishable from «this driver cannot do it» — only one of
 * which an operator can fix.
 */

const MANAGER_SCOPE = ['', 'opt', 'fixture-node', 'pm2-home'].join('/');

const capabilities = (extra: Partial<RuntimeCapability> = {}): RuntimeCapability[] => [
  {
    target: 'pm2',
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
        target: { kind: 'pm2', managerScope: MANAGER_SCOPE, osUid: input.osUid, pmId: 0 },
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

const identity = `pm2:${MANAGER_SCOPE}:`;

describe('a declared owner is verified or is not declared', () => {
  test('a uid this kind cannot become is refused before anything is touched', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 0, port: { kind: 'none' } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[`${identity}0:0`, { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.effect).toBe('blocked');
    expect(plan.steps[0]?.blockedReason).toContain('cannot become uid 0');
  });

  test('the uid this kind does act as passes, so the rule is about the value', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'none' } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[`${identity}501:0`, { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
    expect(plan.steps[0]?.effect).toBe('start');
  });

  test('a kind that honours the uid it is given declares nothing and refuses nothing', () => {
    /*
     * The falsification that keeps this from becoming «pm2 is special because the
     * code says so». systemd reaches a user manager with the declared uid, so it
     * declares no single uid — and absent must mean «honoured», never «no opinion».
     */
    const plan = createRuntimePlan({
      definition: definition({ osUid: 0, port: { kind: 'none' } }),
      capabilities: capabilities(),
      observed: new Map([[`${identity}0:0`, { status: 'stopped' }]]),
    });
    expect(plan.steps[0]?.blockedReason).toBeNull();
  });
});

describe('a declared fixed port is refused before the start, not after it', () => {
  test('a port another process holds blocks the step with the port in the reason', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[`${identity}501:0`, { status: 'stopped' }]]),
      portHolders: new Map([[45_713, 'occupied']]),
    });
    expect(plan.steps[0]?.effect).toBe('blocked');
    expect(plan.steps[0]?.blockedReason).toContain('45713');
  });

  test('a free port does not block, so the refusal is about the holder', () => {
    const plan = createRuntimePlan({
      definition: definition({ osUid: 501, port: { kind: 'fixed', port: 45_713 } }),
      capabilities: capabilities({ actsAsOsUid: 501 }),
      observed: new Map([[`${identity}501:0`, { status: 'stopped' }]]),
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
          `${identity}501:0`,
          {
            status: 'running',
            identity: {
              nodeId: 'node',
              bootId: 'boot',
              targetIdentity: `${identity}501:0`,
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
        [`${identity}501:0`, { status: 'unknown', reason: 'pm2 status: errored' }],
      ]),
      portHolders: new Map([[45_713, 'occupied']]),
    });
    /* The unknown observation is what blocks it, and it says so in its own words. */
    expect(plan.steps[0]?.blockedReason).toBe('pm2 status: errored');
  });
});

describe('a driver that was told nowhere to look says that, not that it cannot', () => {
  /*
   * The adapters are built through `observing`, which takes the listing's own element
   * type. A driver adapter is written against one kind of target while the listing
   * takes the union, so the narrowing has to happen where the adapter is made rather
   * than being asserted at the call — an assertion there would be this fixture
   * deciding something about the production types.
   */
  const page = (adapters: Parameters<typeof listObservedTargets>[0]['adapters']) =>
    listObservedTargets({
      adapters,
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });

  test('pm2 with no declared home names the declaration, not the code', async () => {
    const listing = await page({
      pm2: createPm2RuntimeAdapter({
        nodeId: 'node',
        bootId: async () => 'boot',
        pm2Command: '/opt/fixture-node/bin/pm2',
        command: hostCommandStub(async () => {
          throw new Error('pm2 must not be asked without a declared home');
        }),
      }),
    });
    expect(listing.drivers[0]).toEqual({
      status: 'unsupported',
      kind: 'pm2',
      reason:
        'this node declares no pm2 home to enumerate, and a PM2_HOME cannot be guessed',
    });
  });

  test('pm2 with a declared home enumerates it, and the home reaches the command', async () => {
    const environments: (Record<string, string> | undefined)[] = [];
    const listing = await page({
      pm2: createPm2RuntimeAdapter({
        nodeId: 'node',
        bootId: async () => 'boot',
        pm2Command: '/opt/fixture-node/bin/pm2',
        enumerate: { scopes: [{ managerScope: MANAGER_SCOPE, osUid: 501 }] },
        command: hostCommandStub(async (request) => {
          environments.push(request.env);
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                pm_id: 0,
                name: 'live-bot',
                pid: 7,
                pm2_env: { status: 'online', pm_uptime: 1_700_000_000_000 },
              },
              { pm_id: 1, name: 'idle-bot', pm2_env: { status: 'stopped' } },
              { pm_id: 2, name: 'broken-bot', pm2_env: { status: 'errored' } },
            ]),
            stderr: '',
          };
        }),
      }),
    });
    const driver = listing.drivers[0];
    if (driver?.status !== 'listed') throw new Error('the driver listed');
    expect(driver.targets.map((entry) => [entry.identity, entry.status])).toEqual([
      ['live-bot', 'running'],
      ['idle-bot', 'stopped'],
      /* A crash and a deliberate stop do not wear one badge, here as in `observe`. */
      ['broken-bot', 'unknown'],
    ]);
    expect(environments[0]?.PM2_HOME).toBe(MANAGER_SCOPE);
    /* Every sighting carries the declared uid of the home it was found in. */
    expect(
      driver.targets.every(
        (entry) => 'osUid' in entry.target && entry.target.osUid === 501,
      ),
    ).toBe(true);
  });

  test('the directory pm2 reports reaches attribution and is not published', async () => {
    const seen: (string | undefined)[] = [];
    const listing = await listObservedTargets({
      adapters: {
        pm2: createPm2RuntimeAdapter({
          nodeId: 'node',
          bootId: async () => 'boot',
          pm2Command: '/opt/fixture-node/bin/pm2',
          enumerate: { scopes: [{ managerScope: MANAGER_SCOPE, osUid: 501 }] },
          command: hostCommandStub(async () => ({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                pm_id: 0,
                name: 'live-bot',
                pm2_env: { status: 'stopped', pm_cwd: '/srv/fixture/releases/one' },
              },
              { pm_id: 1, name: 'bare-bot', pm2_env: { status: 'stopped' } },
            ]),
            stderr: '',
          })),
        }),
      },
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
      attribute: (sighting) => {
        seen.push(sighting.workingDirectory);
        return { status: 'unknown', product: null, provenance: [] };
      },
    });
    expect(seen).toEqual(['/srv/fixture/releases/one', undefined]);
    const driver = listing.drivers[0];
    if (driver?.status !== 'listed') throw new Error('the driver listed');
    expect(driver.targets.map((entry) => entry.attribution?.status)).toEqual([
      'unknown',
      'unknown',
    ]);
    expect(JSON.stringify(listing)).not.toContain('/srv/fixture');
  });

  test('a home that answers badly makes the listing unavailable, never a short list', async () => {
    const listing = await page({
      pm2: createPm2RuntimeAdapter({
        nodeId: 'node',
        bootId: async () => 'boot',
        pm2Command: '/opt/fixture-node/bin/pm2',
        enumerate: {
          scopes: [
            { managerScope: MANAGER_SCOPE, osUid: 501 },
            { managerScope: '/opt/fixture-node/other-home', osUid: 0 },
          ],
        },
        command: hostCommandStub(async (request) =>
          request.env?.PM2_HOME === MANAGER_SCOPE
            ? {
                exitCode: 0,
                stdout: JSON.stringify([
                  { pm_id: 0, name: 'live-bot', pm2_env: { status: 'online' } },
                ]),
                stderr: '',
              }
            : { exitCode: 1, stdout: '', stderr: 'pm2 daemon is not reachable' },
        ),
      }),
    });
    /*
     * A partial list is the empty-list lie at a smaller scale: it states «these are
     * the applications» while one whole home went unasked.
     */
    expect(listing.drivers[0]).toEqual({
      status: 'unavailable',
      kind: 'pm2',
      reason: 'pm2 daemon is not reachable',
    });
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
