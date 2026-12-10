import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { HostAppsProfileSchema } from '../packages/sdk/release/src/host-apps/profile.ts';

const DOCUMENT = path.resolve(
  import.meta.dir,
  '../docs/architecture/host-apps-operator.md',
);
const FENCE = /```json host-apps-profile-sample\n([\s\S]*?)\n```/g;

/** The one sample block of the operator document, as JSON. */
async function sample() {
  const blocks = [...(await readFile(DOCUMENT, 'utf8')).matchAll(FENCE)];
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]?.[1] ?? '');
}

/* The sample in the operator document is what the node's profile reader accepts, with the section it documents. */
test('the sample node profile in the operator document parses and carries wireServices', async () => {
  const profile = HostAppsProfileSchema.parse(await sample());
  expect(profile.wireServices?.policies).toHaveLength(1);
  expect(profile.mode).toBe('systemd');
});

test('the same sample with an unknown key or an empty namespace list is refused', async () => {
  const body = await sample();
  expect(HostAppsProfileSchema.safeParse({ ...body, wireService: {} }).success).toBe(
    false,
  );
  expect(
    HostAppsProfileSchema.safeParse({
      ...body,
      wireServices: { ...body.wireServices, namespaces: [] },
    }).success,
  ).toBe(false);
});
