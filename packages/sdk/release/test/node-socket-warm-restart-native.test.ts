import { expect } from 'bun:test';
import { mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { runStageCommand } from '../src/engine/command.ts';
import { writeNamedLauncher } from '../src/supervisor/named-launcher-files.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';

const roots = temporaryRoots();

testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('python3')),
)(
  'a batch warm restart starts three generated consumers before their socket producer is ready',
  async () => {
    const root = await roots.under('/run', 'devkit-warm-socket-');
    const prefix = `devkit-warm-${crypto.randomUUID()}`;
    const producer = `${prefix}-producer.service`;
    const socket = path.join(root, 'metrics.sock');
    const barrier = path.join(root, 'producer-gate');
    const names = [producer];
    const markers: string[] = [];
    const control = (args: string[], required = true) =>
      runStageCommand({
        command: 'systemctl',
        args,
        cwd: '/',
        descendants: 'terminate-after-leader',
        output: {
          capture: { maxBytes: 32 * 1024 },
          exit: required ? 'require-zero' : 'judge',
        },
        timeoutMs: 20_000,
      });
    const install = async (unit: string, text: string) => {
      const file = `/run/systemd/system/${unit}`;
      await writeFileExactMode(file, text, { mode: 0o644 });
    };
    try {
      await runStageCommand({
        command: 'mkfifo',
        args: [barrier],
        cwd: root,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 1024 }, exit: 'require-zero' },
        timeoutMs: 10_000,
      });
      const program = path.join(root, 'producer.py');
      await writeFileExactMode(
        program,
        [
          'import socket,signal,pathlib,sys',
          `p=pathlib.Path(${JSON.stringify(socket)})`,
          's=socket.socket(socket.AF_UNIX)',
          'def stop(*args):',
          ' s.close(); p.unlink(missing_ok=True); sys.exit(0)',
          'signal.signal(signal.SIGTERM,stop)',
          `with open(${JSON.stringify(barrier)},'rb') as gate: gate.read(1)`,
          'p.unlink(missing_ok=True); s.bind(str(p)); s.listen()',
          'while True: signal.pause()',
        ].join('\n'),
        { mode: 0o644 },
      );
      await install(
        producer,
        `[Unit]\nDescription=Isolated socket producer\n[Service]\nType=simple\nExecStart=/usr/bin/python3 ${program}\n`,
      );
      const sha = 'd'.repeat(40);
      for (let index = 0; index < 3; index++) {
        const id = `${prefix}-${index}`;
        const unit = `${id}.service`;
        names.push(unit);
        const runtimeRoot = path.join(root, id);
        const state = path.join(runtimeRoot, 'state');
        const release = path.join(runtimeRoot, 'releases', sha);
        const marker = path.join(state, 'started');
        markers.push(marker);
        await mkdir(release, { recursive: true });
        await mkdir(state, { recursive: true });
        await writeFileExactMode(
          path.join(release, 'consumer.py'),
          `import os,signal\nopen(${JSON.stringify(marker)},'w').write(str(os.getpid()))\nsignal.pause()\n`,
          { mode: 0o644 },
        );
        const managed = boundManagedApplicationRelease({
          application: {
            id,
            entrypoint: 'consumer.py',
            inputs: ['consumer.py'],
            outputs: ['consumer.py'],
            scripts: { check: 'check', test: 'test', lifecycle: 'test', build: 'build' },
            runtime: {
              runtimeRoot,
              environmentFile: path.join(root, `${id}.env`),
              unit,
              launcher: '/usr/bin/python3',
              user: 'root',
              group: 'root',
              nodeSockets: ['project-metrics'],
              probe: { kind: 'application-state', timeoutMs: 1000 },
            },
            resourceBudget: { memoryMb: 64, cpuPercent: 50 },
            stateExporter: 'stitchkit-application-snapshot/v1',
            shutdown: { gracePeriodMs: 100, forceTimeoutMs: 100 },
          },
          project: {
            branch: 'main',
            sshHost: 'fixture',
            stateDirectories: ['data', 'logs', 'runtime'],
            runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
            productRelease: {
              unit: {
                shippingPaths: ['consumer.py'],
                versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
              },
            },
          },
        });
        const project = {
          ...managed.project,
          nodeSocketGrants: { 'project-metrics': socket },
        };
        const bindings = project.processSupervisor.runtimeBindings;
        if (bindings?.kind !== 'systemd')
          throw new Error('Missing managed systemd bindings');
        const consumer = project.processes[0];
        if (!consumer) throw new Error('Missing consumer process');
        const registered = bindings.processes[consumer.name];
        if (!registered?.boot) throw new Error('Missing managed boot declaration');
        const artifact = createRevisionBoundSystemdUnit({
          project,
          releaseSha: sha,
          processName: consumer.name,
          binding: {
            ...registered,
            boot: { ...registered.boot, logLifecycle: undefined },
          },
        });
        if (!artifact) throw new Error('Missing generated unit');
        expect(artifact.nodeSockets).toEqual([socket]);
        expect(artifact.contents).not.toContain(`ReadWritePaths=${socket}`);
        for (const file of [
          artifact.projectEnvironmentFile,
          path.join(state, artifact.environmentFile),
        ]) {
          await mkdir(path.dirname(file), { recursive: true });
          await writeFileExactMode(file, '', { mode: 0o600 });
        }
        for (const line of artifact.contents.split('\n'))
          if (line.startsWith('StandardOutput=append:'))
            await mkdir(path.dirname(line.slice('StandardOutput=append:'.length)), {
              recursive: true,
            });
        if (artifact.named) await writeNamedLauncher(artifact.named);
        await install(unit, artifact.contents);
      }
      await control(['daemon-reload']);
      await control(['start', producer]);
      const socketExists = async () => {
        try {
          return (await stat(socket)).isSocket();
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return false;
          throw error;
        }
      };
      await writeFile(barrier, 'open');
      await until(socketExists, 10_000, 'initial producer socket');
      await control(['start', ...names.slice(1)]);
      await until(async () =>
        (await Promise.all(markers.map((marker) => Bun.file(marker).exists()))).every(
          Boolean,
        ),
      );
      const before = await Promise.all(markers.map((marker) => readFile(marker, 'utf8')));
      await control(['stop', producer]);
      expect(await socketExists()).toBeFalse();
      for (const marker of markers) await unlink(marker);
      await control(['restart', ...names]);
      await until(
        async () =>
          (await Promise.all(markers.map((marker) => Bun.file(marker).exists()))).every(
            Boolean,
          ),
        10_000,
        'all three consumer mains before socket readiness',
      );
      expect(await socketExists()).toBeFalse();
      const after = await Promise.all(markers.map((marker) => readFile(marker, 'utf8')));
      expect(after.every((pid, index) => pid !== before[index])).toBeTrue();
      const restarts = (
        await control(['show', '--property=NRestarts', '--value', ...names.slice(1)])
      ).stdout
        .trim()
        .split(/\s+/);
      expect(restarts).toEqual(['0', '0', '0']);
      await writeFile(barrier, 'open');
      await until(socketExists, 10_000, 'replacement producer socket');
    } finally {
      await control(['stop', ...names], false);
      await control(['reset-failed', ...names], false);
      for (const unit of names) await rm(`/run/systemd/system/${unit}`, { force: true });
      await control(['daemon-reload']);
    }
  },
  60_000,
);
