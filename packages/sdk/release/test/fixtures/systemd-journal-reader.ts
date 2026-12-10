import type { RuntimeTarget } from '../../src/contract/runtime-owner.ts';
import { createSystemdRuntimeAdapter } from '../../src/runtime/driver/systemd-driver.ts';
import { hostCommandStub } from './host-command-stub.ts';

/** A systemd unit's journal as the runtime adapter reads it, answered by stand-in commands. */

const target: Extract<RuntimeTarget, { kind: 'systemd' }> = {
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: 'fixture-api.service',
};

export const entry = (cursor: string, message: string) =>
  JSON.stringify({ __CURSOR: cursor, MESSAGE: message, PRIORITY: '6' });

/** A journal that answers the way `systemctl show`/`cat` + `journalctl -o json` do, and records the asking. */
function adapter(input: {
  unitConfig?: { exitCode?: number; stdout: string; stderr?: string };
  unitCat?: { exitCode?: number; stdout: string; stderr?: string };
  pages?: { exitCode?: number; stdout: string; stderr?: string }[];
  seen?: string[][];
  systemctlSeen?: string[][];
}) {
  let call = 0;
  return createSystemdRuntimeAdapter({
    nodeId: 'node-alpha',
    bootId: async () => 'b'.repeat(64),
    systemctl: '/usr/bin/systemctl',
    journalctl: '/usr/bin/journalctl',
    command: hostCommandStub(async (request) => {
      if (request.command === '/usr/bin/systemctl') {
        input.systemctlSeen?.push([...request.args]);
        const isCat = request.args.includes('cat');
        const reply = isCat
          ? (input.unitCat ?? {
              exitCode: 1,
              stdout: '',
              stderr: 'unexpected systemctl cat',
            })
          : (input.unitConfig ?? {
              exitCode: 0,
              stdout: 'LogNamespace=\nStandardOutput=journal\n',
              stderr: '',
            });
        return {
          exitCode: reply.exitCode ?? 0,
          stdout: reply.stdout,
          stderr: reply.stderr ?? '',
        };
      }
      input.seen?.push([...(request.args ?? [])]);
      const page = input.pages?.[call] ?? { stdout: '' };
      call += 1;
      return {
        exitCode: page.exitCode ?? 0,
        stdout: page.stdout,
        stderr: page.stderr ?? '',
      };
    }),
  });
}

export function read(
  input: Parameters<typeof adapter>[0],
  request: {
    stream?: 'out' | 'err' | 'combined';
    after?: string;
    maxBytes?: number;
    maxLines?: number;
    secrets?: string[];
    declaredSecretNames?: number;
  } = {},
) {
  const reader = adapter(input).readLog;
  if (!reader) throw new Error('the systemd adapter must read its own journal');
  return reader({
    target,
    stream: request.stream ?? 'combined',
    ...(request.after === undefined ? {} : { after: request.after }),
    maxBytes: request.maxBytes ?? 64 * 1024,
    maxLines: request.maxLines ?? 100,
    ...(request.secrets === undefined ? {} : { secrets: request.secrets }),
    ...(request.declaredSecretNames === undefined
      ? {}
      : { declaredSecretNames: request.declaredSecretNames }),
    signal: new AbortController().signal,
  });
}
