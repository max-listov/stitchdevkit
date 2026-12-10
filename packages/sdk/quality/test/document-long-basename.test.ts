import { expect, test } from 'bun:test';
import { chmod, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { replaceInspectedBacklogFile } from '../src/backlog-repair-file.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { stampDocument } from '../src/document-stamp.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
for (const bytes of [213, 255]) {
  test(`all writers accept a ${bytes}-byte basename without expanding its sibling names`, async () => {
    const root = await tempRoot('document-name-');
    const name = `${'x'.repeat(bytes - 3)}.md`;
    const file = path.join(root, name);
    const source =
      '---\ntitle: Long document\nupdated: 2026-11-05 12:00 +07:00\n---\nBody.\n';
    await writeFile(file, source);
    await chmod(file, 0o640);
    await stampDocument({ environment, file, fields: ['created'] });
    await appendParticipant({
      environment,
      file,
      policy: 'public-source',
      fields: { role: 'edited', harness: 'Codex Desktop', model: 'A' },
    });
    const signed = await readFile(file, 'utf8');
    await replaceInspectedBacklogFile({
      root,
      file: name,
      original: signed,
      contents: signed.replace('Long document', 'Repaired document'),
    });
    const result = await readFile(file, 'utf8');
    expect(result).toContain('title: Repaired document');
    expect(result).toContain('created: ');
    expect(result).toContain('model: A');
    expect(result).toEndWith('Body.\n');
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await readdir(root)).toEqual([name]);
  });
}
