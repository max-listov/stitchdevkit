import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../src/canonical-json.ts';
import {
  gateAttestationNotice,
  inspectGateAttestation,
} from '../src/consumer-update/gate-attestation-state.ts';
import { formatConsumerUpdateSummary } from '../src/consumer-update/report.ts';
import { ConsumerUpdateResultSchema } from '../src/consumer-update/schemas.ts';
import { gateToolIdentity, publishGateAttestation } from '../src/gate-attestation.ts';

const tempRoot = temporaryRoots();
const DIGEST = 'd'.repeat(64);
const INSTANT = '2026-10-20T00:00:00.000Z';

const RESULT = ConsumerUpdateResultSchema.parse({
  schemaVersion: 3,
  mode: 'applied',
  previous: { versions: ['0.238.4'], sourceShas: ['a'.repeat(40)] },
  next: { version: '0.239.0', sourceSha: 'b'.repeat(40), suiteDigest: 'c'.repeat(64) },
  changed: {
    packageFiles: ['package.json'],
    lockfiles: ['bun.lock'],
    artifacts: ['.devkit/archives/stitchdevkit-0.239.0.tgz'],
    receipt: '.devkit/dependencies.json',
  },
  verification: {
    invalidated: true,
    reason: 'managed package artifacts and suite identity changed',
    nextCommands: ["bun --no-install './node_modules/.bin/devkit-verify' ."],
  },
  historicalReferences: [],
  staleReferences: [],
  digestScan: 'performed',
});

async function consumer(gate: object | null): Promise<string> {
  const root = await tempRoot('devkit-update-attestation-');
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  if (gate)
    await writeFile(path.join(root, '.devkit/gate.json'), JSON.stringify(gate), 'utf8');
  return root;
}

async function writeSchemaTwo(file: string): Promise<void> {
  const content = {
    schemaVersion: 2,
    gateDigest: DIGEST,
    commands: ['bun run check'],
    toolIdentity: gateToolIdentity(),
    startedAt: INSTANT,
    finishedAt: INSTANT,
    results: [{ command: 'bun run check', exitCode: 0 }],
  };
  await writeFile(
    file,
    JSON.stringify({ ...content, attestationDigest: canonicalDigest(content) }),
    'utf8',
  );
}

async function writeSchemaThree(file: string): Promise<void> {
  await publishGateAttestation(file, {
    schemaVersion: 3,
    gateDigest: DIGEST,
    commands: ['bun run check'],
    toolIdentity: gateToolIdentity(),
    startedAt: INSTANT,
    finishedAt: INSTANT,
    results: [{ command: 'bun run check', exitCode: 0 }],
    quality: { witnessed: false },
  });
}

test('a schema 2 attestation is not current, a schema 3 one is', async () => {
  const stale = await consumer({ schemaVersion: 1, commands: ['bun run check'] });
  await writeSchemaTwo(path.join(stale, '.devkit/gates.json'));
  expect(await inspectGateAttestation(stale)).toEqual({
    path: '.devkit/gates.json',
    current: false,
  });

  const fresh = await consumer({ schemaVersion: 1, commands: ['bun run check'] });
  await writeSchemaThree(path.join(fresh, '.devkit/gates.json'));
  expect(await inspectGateAttestation(fresh)).toEqual({
    path: '.devkit/gates.json',
    current: true,
  });
});

test('no attestation, a damaged one and a declaration that cannot be read are not current', async () => {
  const absent = await consumer({ schemaVersion: 1, commands: ['bun run check'] });
  expect((await inspectGateAttestation(absent)).current).toBe(false);

  const damaged = await consumer({ schemaVersion: 1, commands: ['bun run check'] });
  await writeFile(
    path.join(damaged, '.devkit/gates.json'),
    '{"schemaVersion":3}',
    'utf8',
  );
  expect((await inspectGateAttestation(damaged)).current).toBe(false);

  const undeclared = await consumer(null);
  expect(await inspectGateAttestation(undeclared)).toEqual({
    path: '.devkit/gates.json',
    current: false,
  });
});

test('the attestation path is the declared one and stays inside the consumer', async () => {
  const declared = await consumer({
    schemaVersion: 1,
    commands: ['bun run check'],
    attestationPath: '.devkit/proof/gates.json',
  });
  await mkdir(path.join(declared, '.devkit/proof'), { recursive: true });
  await writeSchemaThree(path.join(declared, '.devkit/proof/gates.json'));
  expect(await inspectGateAttestation(declared)).toEqual({
    path: '.devkit/proof/gates.json',
    current: true,
  });

  const outside = await consumer({
    schemaVersion: 1,
    commands: ['bun run check'],
    attestationPath: '../elsewhere.json',
  });
  expect((await inspectGateAttestation(outside)).current).toBe(false);
});

test('the summary names devkit verify for a stale attestation and is silent for a current one', () => {
  const result = RESULT;
  const stale = formatConsumerUpdateSummary({
    ...result,
    gateAttestation: { path: '.devkit/gates.json', current: false },
  });
  expect(stale).toContain('.devkit/gates.json is not of the current schema (3)');
  expect(stale).toContain('`devkit verify`');
  /* Negative controls: a current attestation and a result that did not look say nothing. */
  expect(
    formatConsumerUpdateSummary({
      ...result,
      gateAttestation: { path: '.devkit/gates.json', current: true },
    }),
  ).not.toContain('devkit verify`');
  expect(formatConsumerUpdateSummary(result)).not.toContain('attestation');
  expect(gateAttestationNotice(undefined)).toBeNull();
});
