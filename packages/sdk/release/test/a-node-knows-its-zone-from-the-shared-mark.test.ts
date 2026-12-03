import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type NodeZone,
  NodeZoneRefusal,
  nodeZoneFile,
  readNodeZone,
} from '../src/node/zone.ts';

const tempRoot = temporaryRoots();

/** A machine root whose zone mark holds `text`, or carries none with `null`. */
async function machine(
  text: string | null,
): Promise<{ targetRoot: string; file: string }> {
  const targetRoot = await tempRoot('node-zone-');
  const file = nodeZoneFile(targetRoot);
  await mkdir(path.dirname(file), { recursive: true });
  if (text !== null) await writeFile(file, text);
  return { targetRoot, file };
}

async function refusalOf(targetRoot: string): Promise<NodeZoneRefusal> {
  const outcome = await readNodeZone({ targetRoot }).then(
    (zone) => zone,
    (cause: unknown) => cause,
  );
  if (!(outcome instanceof NodeZoneRefusal))
    throw new Error(`expected a zone refusal, got ${JSON.stringify(outcome)}`);
  return outcome;
}

describe('the zone of a machine comes from its one shared mark', () => {
  test('the mark lives at etc/stitch/zone under the machine root', () => {
    expect(nodeZoneFile('/')).toBe('/etc/stitch/zone');
    expect(nodeZoneFile('/srv/node')).toBe('/srv/node/etc/stitch/zone');
  });

  test('inner and outer are read, with or without the trailing newline', async () => {
    const cases: { text: string; zone: NodeZone }[] = [
      { text: 'inner\n', zone: 'inner' },
      { text: 'outer\n', zone: 'outer' },
      { text: 'inner', zone: 'inner' },
    ];
    for (const { text, zone } of cases) {
      const { targetRoot, file } = await machine(text);
      expect(await readNodeZone({ targetRoot })).toEqual({ zone, file });
    }
  });

  test('a machine without a mark is refused, never taken for an inner one', async () => {
    const { targetRoot, file } = await machine(null);
    const refusal = await refusalOf(targetRoot);
    expect(refusal.code).toBe('node-zone-missing');
    expect(refusal.file).toBe(file);
    expect(refusal.message).toBe(
      `node-zone-missing: ${file} is absent; the machine's zone (inner or outer) is assigned by its owner and written there`,
    );
  });

  test('a mark that is not exactly one of the two words is refused with what it holds', async () => {
    for (const text of [
      'inner outer\n',
      'own\n',
      'client\n',
      'Inner\n',
      'inner\n\n',
      ' inner\n',
    ]) {
      const { targetRoot, file } = await machine(text);
      const refusal = await refusalOf(targetRoot);
      expect(refusal.code).toBe('node-zone-invalid');
      const word = text.endsWith('\n') ? text.slice(0, -1) : text;
      expect(refusal.message).toBe(
        `node-zone-invalid: ${file} holds ${JSON.stringify(word)}; expected one word, inner or outer`,
      );
    }
  });

  test('an empty mark, an oversized one and a directory are refused as invalid', async () => {
    const shapes: ('empty' | 'oversized' | 'directory')[] = [
      'empty',
      'oversized',
      'directory',
    ];
    for (const shape of shapes) {
      const { targetRoot, file } = await machine(
        shape === 'empty' ? '' : shape === 'oversized' ? `${'inner'.repeat(20)}\n` : null,
      );
      if (shape === 'directory') await mkdir(file);
      const refusal = await refusalOf(targetRoot);
      expect(refusal.code).toBe('node-zone-invalid');
      expect(refusal.message).toContain(
        `${file} is empty, too long or not a regular file`,
      );
    }
  });

  test('a mark reached through a link is not read', async () => {
    const { targetRoot, file } = await machine(null);
    const elsewhere = path.join(targetRoot, 'zone-elsewhere');
    await writeFile(elsewhere, 'inner\n');
    await symlink(elsewhere, file);
    const refusal = await refusalOf(targetRoot);
    expect(refusal.code).toBe('node-zone-unreadable');
    expect(refusal.message.startsWith(`node-zone-unreadable: ${file}: `)).toBe(true);
  });
});
