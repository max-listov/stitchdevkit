import { describe, expect, test } from 'bun:test';
import { createSystemdHostDriver } from '../src/adapters/systemd-host-driver.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';

describe('captureJournalCursor bootstrap on systemd 249 empty namespaces', () => {
  for (const variant of [
    {
      label: 'stdout diagnostic with -- No entries --',
      stdout: 'No journal files were found.\n-- No entries --\n',
      stderr: '',
    },
    {
      label: 'stderr diagnostic with -- No entries -- on stdout',
      stdout: '-- No entries --\n',
      stderr: 'No journal files were found.\n',
    },
    {
      label: 'stderr-only diagnostic',
      stdout: '',
      stderr: 'No journal files were found.\n',
    },
  ]) {
    test(`bootstraps an uncreated namespace when journalctl exits 1 (${variant.label})`, async () => {
      const unit = 'fixture-api.service';
      const namespace = managedLogNamespace(unit);
      const bootstrapUnit = `stitchdevkit-journal-bootstrap-${namespace}.service`;
      const runs: string[][] = [];
      let bootstrapped = false;
      const driver = createSystemdHostDriver({
        async run(input) {
          runs.push([input.command, ...input.args]);
          if (input.command === 'systemd-run') {
            expect(input.args).toContain(`--property=LogNamespace=${namespace}`);
            expect(input.args).toContain(bootstrapUnit);
            bootstrapped = true;
          }
          if (input.command === 'journalctl') {
            expect(input.args).toEqual([`--namespace=${namespace}`, '--sync']);
          }
        },
        async capture(input) {
          expect(input.command).toBe('journalctl');
          if (!bootstrapped) {
            expect(input.args).toEqual([
              `--namespace=${namespace}`,
              '--no-pager',
              '--show-cursor',
              '--lines=0',
            ]);
            return { exitCode: 1, stdout: variant.stdout, stderr: variant.stderr };
          }
          expect(input.args).toEqual([
            `--namespace=${namespace}`,
            '--unit',
            bootstrapUnit,
            '--identifier',
            'stitchdevkit-journal-bootstrap',
            '--no-pager',
            '--show-cursor',
            '--lines=1',
          ]);
          return { exitCode: 0, stdout: '-- cursor: s=bootstrapped-249\n', stderr: '' };
        },
      });

      await expect(driver.captureJournalCursor?.(unit, namespace)).resolves.toBe(
        's=bootstrapped-249',
      );
      expect(runs.map((command) => command[0])).toEqual(['systemd-run', 'journalctl']);
    });
  }

  for (const failure of [
    {
      label: 'Permission denied on stderr',
      exitCode: 1,
      stdout: '',
      stderr: 'Failed to open journal: Permission denied\n',
    },
    {
      label: 'Invalid argument on stderr',
      exitCode: 1,
      stdout: '',
      stderr: 'Failed to parse namespace: Invalid argument\n',
    },
    {
      label: 'permission hint combined with No journal files were found',
      exitCode: 1,
      stdout: 'No journal files were found.\n',
      stderr:
        'Hint: You are currently not seeing messages from other users and the system.\n',
    },
    {
      label: 'exit code 2 even with No journal files were found',
      exitCode: 2,
      stdout: 'No journal files were found.\n-- No entries --\n',
      stderr: '',
    },
    {
      label: 'exit code 1 with only -- No entries --',
      exitCode: 1,
      stdout: '-- No entries --\n',
      stderr: '',
    },
    {
      label: 'exit code 1 with empty output',
      exitCode: 1,
      stdout: '',
      stderr: '',
    },
  ]) {
    test(`fails closed without bootstrapping on real journalctl error (${failure.label})`, async () => {
      const unit = 'fixture-api.service';
      const namespace = managedLogNamespace(unit);
      let ranHostCommand = false;
      const driver = createSystemdHostDriver({
        async run() {
          ranHostCommand = true;
        },
        async capture() {
          return {
            exitCode: failure.exitCode,
            stdout: failure.stdout,
            stderr: failure.stderr,
          };
        },
      });

      await expect(driver.captureJournalCursor?.(unit, namespace)).rejects.toThrow(
        'Managed journal cursor is unavailable',
      );
      expect(ranHostCommand).toBe(false);
    });
  }

  test('fails closed when No journal files were found persists after bootstrap', async () => {
    const unit = 'fixture-api.service';
    const namespace = managedLogNamespace(unit);
    let bootstrapRuns = 0;
    const driver = createSystemdHostDriver({
      async run() {
        bootstrapRuns += 1;
      },
      async capture() {
        return {
          exitCode: 1,
          stdout: 'No journal files were found.\n-- No entries --\n',
          stderr: '',
        };
      },
    });

    await expect(driver.captureJournalCursor?.(unit, namespace)).rejects.toThrow(
      'Managed journal cursor is unavailable',
    );
    expect(bootstrapRuns).toBe(2);
  });
});
