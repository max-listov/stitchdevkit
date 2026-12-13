import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { moduleSpecifiers } from '../../src/module-specifiers.ts';
import {
  type ApplicationRuntimeSnapshot,
  ApplicationRuntimeSnapshotSchema,
} from '../src/contract/application-snapshot-protocol.ts';
import { createRuntimeSnapshotDelivery } from '../src/runtime/snapshot-delivery.ts';
import { PublishedV1ApplicationSnapshotSchema } from './fixtures/application-snapshot-v1.ts';
import onStitchkit0108 from './fixtures/application-snapshots/stitchkit-0.108.1.json';
import onStitchkit0109 from './fixtures/application-snapshots/stitchkit-0.109.1.json';

/** What real applications published: `getSnapshot()` of one application per StitchKit release. */
const RecordedSchema = z.object({
  stitchkit: z.string(),
  ready: z.unknown(),
  midRestart: z.unknown(),
});
const recordings = [onStitchkit0108, onStitchkit0109].map((recording) =>
  RecordedSchema.parse(recording),
);

test('the protocol is written in its own module and names no application framework', async () => {
  const file = path.join(
    import.meta.dir,
    '../src/contract/application-snapshot-protocol.ts',
  );
  expect(
    moduleSpecifiers(file, await readFile(file, 'utf8')).map((edge) => edge.value),
  ).toEqual(['zod', '../../../src/wire-primitives.ts']);
});

test('applications on either StitchKit publish snapshots that the protocol and the published v1 reader read alike', () => {
  expect(recordings.map((recording) => recording.stitchkit)).toEqual([
    '0.108.1',
    '0.109.1',
  ]);
  for (const { stitchkit, ready, midRestart } of recordings) {
    expect(
      PublishedV1ApplicationSnapshotSchema.parse(ready).restarting,
      stitchkit,
    ).toEqual([]);
    // The restart window is real evidence: the resources being replaced are named while it lasts.
    const window = PublishedV1ApplicationSnapshotSchema.parse(midRestart);
    expect(window.restarting.length, stitchkit).toBeGreaterThan(0);
    for (const snapshot of [ready, midRestart]) {
      const read = ApplicationRuntimeSnapshotSchema.parse(snapshot);
      expect(read, stitchkit).toEqual(
        PublishedV1ApplicationSnapshotSchema.parse(snapshot),
      );
      // A reader of the published v1 takes what this writer re-publishes, restart window intact.
      expect(PublishedV1ApplicationSnapshotSchema.parse(read), stitchkit).toEqual(read);
    }
  }
});

test('the protocol accepts and refuses exactly what the published v1 reader does', () => {
  const [recording] = recordings;
  if (!recording) throw new Error('recorded snapshot unavailable');
  const base = PublishedV1ApplicationSnapshotSchema.parse(recording.midRestart);
  const resource = base.resources[0];
  if (!resource) throw new Error('recorded snapshot has no resource');
  const without = (field: string) =>
    Object.fromEntries(Object.entries(base).filter(([key]) => key !== field));
  const corpus: Array<[string, unknown, boolean]> = [
    ['the recorded snapshot', base, true],
    ['a field the framework adds later', { ...base, future: 1 }, true],
    [
      'a counter the framework adds later',
      { ...base, admission: { ...base.admission, future: 5 } },
      true,
    ],
    [
      'a resource field added later',
      { ...base, resources: [{ ...resource, future: 'x' }] },
      true,
    ],
    ...Object.keys(base).map((field): [string, unknown, boolean] => [
      `no ${field}`,
      without(field),
      false,
    ]),
    ['an unknown lifecycle', { ...base, lifecycle: 'paused' }, false],
    ['an unknown health', { ...base, health: 'fine' }, false],
    [
      'an unknown resource state',
      { ...base, resources: [{ ...resource, state: 'idle' }] },
      false,
    ],
    ['a negative revision', { ...base, revision: -1 }, false],
    ['a fractional revision', { ...base, revision: 1.5 }, false],
    [
      'a negative counter',
      { ...base, admission: { ...base.admission, pending: -1 } },
      false,
    ],
    ['an epoch that is not a UUID', { ...base, epoch: 'epoch-1' }, false],
    ['an instant without a zone', { ...base, capturedAt: '2026-10-12T11:26:36' }, false],
    ['an instant that is not an instant', { ...base, changedAt: 'yesterday' }, false],
    ['an empty application id', { ...base, id: '' }, false],
    ['an application id with a space', { ...base, id: 'my app' }, false],
    [
      'a resource edge that is not an id',
      { ...base, resources: [{ ...resource, dependsOn: [''] }] },
      false,
    ],
    ['a restart window of numbers', { ...base, restarting: [1] }, false],
    ['a string for a flag', { ...base, ready: 'true' }, false],
  ];
  for (const [name, value, accepted] of corpus) {
    expect(
      PublishedV1ApplicationSnapshotSchema.safeParse(value).success,
      `published reader: ${name}`,
    ).toBe(accepted);
    expect(
      ApplicationRuntimeSnapshotSchema.safeParse(value).success,
      `protocol: ${name}`,
    ).toBe(accepted);
  }
});

test('the form of the protocol equals the form of the published v1 reader', () => {
  const form = (schema: z.ZodType) => {
    const { required = [], ...rest } = z.toJSONSchema(schema, { io: 'input' });
    return { ...rest, required: [...required].sort() };
  };
  expect(form(ApplicationRuntimeSnapshotSchema)).toEqual(
    form(PublishedV1ApplicationSnapshotSchema),
  );
});

test('the runtime helper delivers the snapshot of an application on either StitchKit, restart window included', async () => {
  for (const { stitchkit, ready, midRestart } of recordings)
    for (const sample of [ready, midRestart]) {
      const snapshot = ApplicationRuntimeSnapshotSchema.parse(sample);
      const written: ApplicationRuntimeSnapshot[] = [];
      const delivery = createRuntimeSnapshotDelivery({
        application: {
          id: snapshot.id,
          getSnapshot: () => snapshot,
          subscribe: () => () => {},
        },
        heartbeatIntervalMs: 60_000,
        closeTimeoutMs: 5_000,
        write: async (published) => {
          written.push(published);
        },
      });
      await delivery.start();
      await delivery.close();
      expect(written[0], stitchkit).toEqual(snapshot);
      expect(written[0]?.restarting, stitchkit).toEqual(snapshot.restarting);
    }
});
