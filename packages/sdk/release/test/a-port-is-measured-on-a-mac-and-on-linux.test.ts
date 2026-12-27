import { expect, spyOn, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { tcpPortIsTaken } from '../../src/tcp-address-probe.ts';
import type { DarwinPortCommand } from '../src/node/local-port-darwin.ts';
import {
  classifyListenerOwnership,
  probeLocalPort,
} from '../src/node/local-port-ownership.ts';

/*
 * The probe read `/proc/net/tcp` on every system, so on a Mac it could answer about no port. Then it
 * read `netstat`, which on macOS 27 prints no TCP socket and ends well. So the port itself is asked.
 * The same calls run on both systems, and the tests below run them against real listeners.
 */
const listen = (hostname: string) =>
  Bun.serve({ port: 0, hostname, fetch: () => new Response('here') });

function portOf(server: ReturnType<typeof listen>): number {
  if (server.port === undefined) throw new Error('the server has no port');
  return server.port;
}

test('this computer says occupied while a port is listened on and free after it is closed', async () => {
  const server = listen('127.0.0.1');
  const port = portOf(server);
  try {
    expect(await probeLocalPort(port)).toBe('occupied');
  } finally {
    await server.stop(true);
  }
  expect(await probeLocalPort(port)).toBe('free');
});

test('a port is taken by a listener on any address, and by nothing else', async () => {
  const lan = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
  for (const hostname of ['127.0.0.1', '0.0.0.0', '::', '::1', ...(lan ? [lan] : [])]) {
    const server = listen(hostname);
    const port = portOf(server);
    try {
      expect({ hostname, taken: await tcpPortIsTaken(port) }).toEqual({
        hostname,
        taken: true,
      });
      /* Asking takes nothing from the one who listens. */
      const at = hostname.includes(':')
        ? '[::1]'
        : hostname.replace('0.0.0.0', '127.0.0.1');
      expect(await (await fetch(`http://${at}:${port}/`)).text()).toBe('here');
    } finally {
      await server.stop(true);
    }
    /* The connection above has just closed, and its remains do not count as a listener. */
    expect({ hostname, taken: await tcpPortIsTaken(port) }).toEqual({
      hostname,
      taken: false,
    });
  }
});

test('a Mac that cannot be asked says why, and never that the port is free', async () => {
  await expect(
    probeLocalPort(41_900, {
      platform: 'darwin',
      darwinPortIsTaken: () => Promise.reject(new Error('0.0.0.0: EACCES (errno 13)')),
    }),
  ).rejects.toThrow('EACCES');
});

test('on a Mac the listener is ours, foreign, absent or unreadable', async () => {
  const owner = (
    taken: boolean,
    lsof: { exitCode: number; stdout: string; stderr: string },
  ) => {
    const darwinCommand: DarwinPortCommand = async () => lsof;
    return classifyListenerOwnership({
      port: 41_900,
      processGroupId: 700,
      platform: 'darwin',
      darwinCommand,
      darwinPortIsTaken: async () => taken,
    });
  };
  const nobody = { exitCode: 1, stdout: '', stderr: '' };
  const listener = { exitCode: 0, stdout: '701\n', stderr: '' };
  expect(await owner(true, listener)).toBe('ours');
  expect(await owner(true, nobody)).toBe('foreign');
  expect(await owner(false, listener)).toBe('absent');
  const complaints = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await owner(true, { ...nobody, stderr: 'illegal process group' })).toBe(
      'unreadable',
    );
    expect(String(complaints.mock.calls[0]?.[1])).toContain('illegal process group');
  } finally {
    complaints.mockRestore();
  }
});
