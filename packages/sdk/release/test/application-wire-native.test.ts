import { expect } from 'bun:test';
import { mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseServiceDeclaration } from '@stitchwire/client/contracts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { renderUnitWireServices } from '../src/node/service/systemd-wire-services.ts';
import {
  type createApplicationWireRig,
  withApplicationWireRig,
} from './fixtures/application-wire-rig.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';
import { WIRE } from './fixtures/wire-stand.ts';

const roots = temporaryRoots();

async function command(argv: [string, ...string[]]) {
  const answer = await runProcess(argv, '/', { timeoutMs: 30_000 });
  if (answer.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${answer.stderr}`);
  return answer;
}

async function denied(
  rig: Awaited<ReturnType<typeof createApplicationWireRig>>,
  revision: string,
) {
  for (const answer of [
    await rig.invoke(revision, 'mutate'),
    await rig.invoke(revision, 'status', rig.intruder),
  ]) {
    expect(answer.outcome).toMatchObject({
      status: 'failure',
      code: 'denied',
      delivery: 'not-dispatched',
    });
  }
  expect((await rig.ready(revision)).writes).toBe(0);
}

/*
 * The agent's own verdict on the declaration DevKit wrote: loaded. Then a document written past DevKit
 * with the endpoint the agent refuses: the agent reports it invalid with its reason, and DevKit's status
 * repeats that reason instead of calling the written file published. The original bytes restore it.
 */
async function agentLoadsThenRefuses(
  rig: Awaited<ReturnType<typeof createApplicationWireRig>>,
  declaration: string,
) {
  const file = path.join(rig.f.owned.paths.serviceRoot, `${WIRE.id}.json`);
  expect((await rig.agentDeclaration(file, 'loaded')).detail).toBeNull();
  expect(await rig.devkitStatus()).toMatchObject([{ service: WIRE.id, agent: 'loaded' }]);
  /*
   * The agent and the client function DevKit asks before writing agree on every endpoint tried, so the
   * refusal DevKit gives is the agent's: invalid, then a segment with a dot loaded, then an empty segment
   * invalid again (each step changes the agent's state, so a stale answer cannot satisfy the next one).
   */
  const written = JSON.parse(declaration);
  const attempts: Array<[string, 'loaded' | 'invalid']> = [
    ['/', 'invalid'],
    ['/v1/a.b', 'loaded'],
    ['/a//b', 'invalid'],
  ];
  for (const [endpointPath, state] of attempts) {
    const candidate = { ...written, binding: { ...written.binding, endpointPath } };
    expect(parseServiceDeclaration(candidate).ok).toBe(state === 'loaded');
    await writeFile(file, `${JSON.stringify(candidate, null, 2)}\n`);
    const entry = await rig.agentDeclaration(file, state);
    if (state === 'invalid') {
      expect(entry.detail).toContain('endpointPath');
      expect(await rig.devkitStatus()).toMatchObject([
        {
          service: WIRE.id,
          agent: 'invalid',
          agentDetail: entry.detail,
          inNodeConfig: true,
          descriptor: 'present',
          socket: 'listening',
        },
      ]);
    }
  }
  await writeFile(file, declaration);
  await rig.agentDeclaration(file, 'loaded');
}

testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('stitchwire')),
)(
  'application services cross a native isolated Wire broker under managed systemd',
  async () => {
    const binRoot = hostAppsPlatformPaths({ platform: 'linux' }).binRoot;
    if (binRoot === '/usr/local/bin')
      throw new Error('native fixture needs an isolated node command root');
    const binaryRoot = await roots('wire-node-commands-');
    const binary = path.join(binaryRoot, 'node-commands');
    const buildBinary = cachedBuildBinary({
      sourceRoot: path.resolve(import.meta.dir, '../src'),
    })(path.join(import.meta.dir, '../src/node/commands/multicall-cli.ts'), binary);
    /* Prevent an unhandled rejection if rig startup fails before `buildBinary` is awaited. */
    void buildBinary.catch(() => undefined);

    await withApplicationWireRig(async (rig) => {
      const { f } = rig;
      const [a, b] = await Promise.all([
        rig.candidate('c'.repeat(40), '1'),
        rig.candidate('d'.repeat(40), '2'),
        buildBinary,
        mkdir(binRoot, { recursive: true }),
      ]);
      const unit = `stitchdevkit-wire-acceptance-${crypto.randomUUID()}.service`;
      const unitFile = `/run/systemd/system/${unit}`;
      await Promise.all(
        ['node-service-declare', 'node-service-withdraw'].map(async (name) => {
          const link = path.join(binRoot, name);
          await rm(link, { force: true });
          await symlink(binary, link);
        }),
      );
      let unitRunning = false;
      async function install(target: typeof a) {
        const wire = renderUnitWireServices({
          unit,
          releaseRoot: target.context.releaseRoot,
          services: [WIRE],
        });
        const contents = [
          '[Unit]',
          'Description=Isolated DevKit Wire acceptance',
          '[Service]',
          'Type=simple',
          'User=root',
          `ExecStart=${process.execPath} ${path.join(target.context.releaseRoot, 'wire/app.js')}`,
          `Environment=DEVKIT_RELEASE_ROOT=${target.context.releaseRoot}`,
          `Environment=DEVKIT_NODE_ROOT=${f.owned.targetRoot}`,
          'ProtectSystem=strict',
          'NoNewPrivileges=yes',
          'PrivateTmp=no',
          `ReadWritePaths=${f.owned.targetRoot}`,
          ...wire.directives,
        ].join('\n');
        await writeFile(unitFile, `${contents}\n`);
        await command(['systemctl', 'daemon-reload']);
        unitRunning = true;
        await command(['systemctl', 'start', unit]);
      }
      async function stopUnit() {
        await command(['systemctl', 'stop', unit]);
        unitRunning = false;
      }
      const failures: unknown[] = [];
      try {
        await mkdir(path.dirname(unitFile), { recursive: true });
        await install(a);
        expect(await rig.ready('1')).toEqual({
          revision: '1',
          caller: 'fixture-reader',
          writes: 0,
        });
        await denied(rig, '1');
        const declarationA = await f.readDeclaration();
        await agentLoadsThenRefuses(rig, declarationA);
        const effective = await command([
          'systemctl',
          'show',
          unit,
          '-p',
          'ProtectSystem',
          '-p',
          'NoNewPrivileges',
        ]);
        expect(effective.stdout).toContain('ProtectSystem=strict');
        expect(effective.stdout).toContain('NoNewPrivileges=yes');
        await stopUnit();
        const stopped = await rig.invoke('1');
        expect(stopped.outcome.status).toBe('failure');
        expect(stopped.outcome.delivery).toBe('not-dispatched');
        await install(b);
        expect((await rig.ready('2')).revision).toBe('2');
        await stopUnit();
        await install(a);
        expect((await rig.ready('1')).revision).toBe('1');
        expect(await f.readDeclaration()).toBe(declarationA);
        await denied(rig, '1');
        await stopUnit();
        expect(
          await Bun.file(
            path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`),
          ).exists(),
        ).toBe(false);
        console.log(
          JSON.stringify({
            applicationWireNative: 'systemd',
            status: 'verified',
            protectSystem: 'strict',
            writes: 0,
            rollback: 'exact-declaration',
          }),
        );
      } catch (cause) {
        const diagnostic = await command([
          'journalctl',
          '--no-pager',
          '-u',
          unit,
          '-n',
          '30',
          '-o',
          'cat',
        ]);
        const effective = await command([
          'systemctl',
          'show',
          unit,
          '-p',
          'ExecStartPost',
          '-p',
          'ExecStart',
          '-p',
          'ExecStopPost',
        ]);
        failures.push(new Error(`${diagnostic.stdout}\n${effective.stdout}`, { cause }));
      } finally {
        if (unitRunning) {
          try {
            await stopUnit();
          } catch (cause) {
            failures.push(cause);
          }
        }
        try {
          const state = await command([
            'systemctl',
            'show',
            unit,
            '-p',
            'ActiveState',
            '--value',
          ]);
          if (state.stdout.trim() === 'failed')
            await command(['systemctl', 'reset-failed', unit]);
          await unlink(unitFile);
          await command(['systemctl', 'daemon-reload']);
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, 'isolated systemd fixture or cleanup failed');
    });
  },
  190_000,
);
