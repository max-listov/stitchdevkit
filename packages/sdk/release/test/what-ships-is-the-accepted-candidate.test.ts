import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compareWithCandidate, recordCandidateBytes } from 'stitchdevkit/release';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

async function release(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('candidate-bytes-');
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  return root;
}

const FILES = ['agent', 'assets/darwin-arm64.node'];

test('the accepted bytes match, and a changed, missing or extra file differs by name', async () => {
  const accepted = await release({
    agent: 'agent v1',
    'assets/darwin-arm64.node': 'addon',
  });
  const candidate = await recordCandidateBytes({ root: accepted, files: FILES });
  expect(await compareWithCandidate({ candidate, root: accepted, files: FILES })).toEqual(
    {
      status: 'match',
      files: 2,
    },
  );
  const rebuilt = await release({
    agent: 'agent v2',
    'assets/darwin-arm64.node': 'addon',
    extra: 'x',
  });
  expect(
    await compareWithCandidate({
      candidate,
      root: rebuilt,
      files: ['agent', 'extra'],
    }),
  ).toEqual({
    status: 'differs',
    differences: [
      { file: 'agent', reason: 'changed' },
      { file: 'assets/darwin-arm64.node', reason: 'missing' },
      { file: 'extra', reason: 'unexpected' },
    ],
  });
});

test('nothing to compare with is never a match', async () => {
  const root = await release({ agent: 'agent v1' });
  expect(await compareWithCandidate({ candidate: null, root, files: ['agent'] })).toEqual(
    {
      status: 'no-candidate',
    },
  );
  const empty = await recordCandidateBytes({ root, files: [] });
  expect(
    await compareWithCandidate({ candidate: empty, root, files: ['agent'] }),
  ).toEqual({
    status: 'no-candidate',
  });
});

test('a candidate file outside its root is refused', async () => {
  const root = await release({ agent: 'agent v1' });
  await expect(recordCandidateBytes({ root, files: ['../agent'] })).rejects.toThrow(
    'normalised path relative to its root',
  );
});
