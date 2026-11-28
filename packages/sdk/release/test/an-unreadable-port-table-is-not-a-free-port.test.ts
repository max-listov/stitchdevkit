import { expect, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  classifyListenerOwnership,
  probeLocalPort,
  readListeningPortInodes,
} from '../src/node/local-port-ownership.ts';

const temp = temporaryRoots();

/** The header and one listening row of `/proc/net/tcp`, as the kernel prints them. */
const HEADER =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const listening = (port: number, inode: number) =>
  `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;

async function tables(options: {
  tcp?: string | 'directory';
  tcp6?: string | 'directory';
}) {
  const root = await temp('devkit-net-tables-');
  for (const [name, value] of Object.entries(options)) {
    if (value === 'directory') await mkdir(path.join(root, name));
    else if (value !== undefined) await writeFile(path.join(root, name), value);
  }
  return root;
}

/*
 * A reservation asks "is anyone listening here". The kernel table is the whole answer, so a
 * table that is missing or unreadable cannot be read as "nobody": the probe rejects, and the
 * caller (which already treats a probe that did not answer as a port it may not hand out)
 * keeps the port.
 */
test('a listener is occupied, its absence is free, and a missing IPv6 table is no IPv6 listener', async () => {
  const root = await tables({ tcp: `${HEADER}\n${listening(41_900, 777)}\n` });
  expect(await probeLocalPort(41_900, root)).toBe('occupied');
  expect(await readListeningPortInodes(41_900, root)).toEqual(['777']);
  expect(await probeLocalPort(41_901, root)).toBe('free');
});

test('a table that is missing or cannot be read is not a free port', async () => {
  const missing = await tables({});
  await expect(probeLocalPort(41_900, missing)).rejects.toMatchObject({ code: 'ENOENT' });
  const unreadableV4 = await tables({ tcp: 'directory' });
  await expect(probeLocalPort(41_900, unreadableV4)).rejects.toMatchObject({
    code: 'EISDIR',
  });
  const unreadableV6 = await tables({ tcp: `${HEADER}\n`, tcp6: 'directory' });
  await expect(probeLocalPort(41_900, unreadableV6)).rejects.toMatchObject({
    code: 'EISDIR',
  });
});

test('ownership says unreadable when the tables cannot be read, not absent or foreign', async () => {
  const unreadable = await tables({ tcp: 'directory' });
  const complaints = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(
      await classifyListenerOwnership({
        port: 41_900,
        processGroupId: process.pid,
        tableRoot: unreadable,
      }),
    ).toBe('unreadable');
    expect(String(complaints.mock.calls[0]?.[0])).toContain(
      'listener-ownership-unreadable',
    );
  } finally {
    complaints.mockRestore();
  }
  const nobody = await tables({ tcp: `${HEADER}\n` });
  expect(
    await classifyListenerOwnership({
      port: 41_900,
      processGroupId: process.pid,
      tableRoot: nobody,
    }),
  ).toBe('absent');
});
