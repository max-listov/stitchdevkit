import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { ServiceBindingSchema } from '@stitchwire/client/contracts';
import {
  ProcessInstanceSchema as PrimitivesProcessInstanceSchema,
  canonicalJson as stitchkitCanonicalJson,
} from 'stitchkit/primitives';
import { ProcessInstanceSchema } from 'stitchkit/process';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigestPure } from '../../src/canonical-digest-pure.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { CANONICAL_JSON_LIMITS } from '../../src/canonical-json-policy.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import {
  sha256Base64UrlPure,
  sha256BytesPure,
  sha256HexPure,
} from '../../src/sha256-pure.ts';
import { WireServiceEndpointPathSchema } from '../src/contract/wire-service-contract.ts';
import { observationSourceEvidence } from '../src/node/observation/observation-source-evidence.ts';
import { projectObservationSourceRecord } from '../src/node/observation/source-evidence-verification.ts';
import {
  NodeReleaseObservationEventSchema,
  NodeReleaseObservationPageSchema,
  PublicationCursorSchema,
  PublicationRunsPageSchema,
  type ReleaseObservationIdentity,
  type ReleaseReceiptEvidenceRefusalCode,
  type ReleaseReceiptEvidenceVerdict,
  verifyNodeSourceEvidence,
  verifyReleaseReceiptEvidence,
  verifyReleaseReceiptEvidenceWeb,
} from '../src/release-contracts.ts';

const REPO_ROOT = path.resolve(import.meta.dir, '../../../..');
const tempRoot = temporaryRoots();

const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-app',
  deploymentId: 'primary',
  environment: 'production',
};

const ATTEMPT_ID = '20000000-0000-4000-8000-000000000042';
const INVOCATION_ID = '10000000-0000-4000-8000-000000000042';
const SHA = 'a'.repeat(40);
const VERIFIED_AT = '2026-11-15T12:00:00.000Z';

function baseReceiptObject(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    status: 'verified',
    attemptId: ATTEMPT_ID,
    invocationId: INVOCATION_ID,
    observation: IDENTITY,
    sha: SHA,
    verifiedAt: VERIFIED_AT,
    servingDigest: null,
    publication: null,
    releaseIntent: { status: 'not-provided' },
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    ...overrides,
  };
}

function makeVerifiedEvent(
  version: 2 | 3 | 4,
  receiptBytes: string,
  payloadOverrides: Record<string, unknown> = {},
  eventOverrides: Record<string, unknown> = {},
) {
  const receiptSha256 = sha256HexPure(receiptBytes);
  const commonPayload: Record<string, unknown> = {
    schemaVersion: version,
    receipt: {
      schemaVersion: 1,
      sha256: receiptSha256,
      attemptId: ATTEMPT_ID,
    },
    previousSha: null,
    candidate: { digest: 'd'.repeat(64), reused: false },
    verifiedAt: VERIFIED_AT,
    durationMs: 42,
    plannedStages: null,
    stages: [],
  };
  if (version >= 3) {
    commonPayload.availability = {
      status: 'not-measured',
      targetBindingStrategy: 'disruptive',
      interruptionMs: null,
    };
    commonPayload.processActivation = null;
    commonPayload.servingDigest = null;
    commonPayload.publication = null;
  }
  if (version === 4) {
    commonPayload.releaseIntent = { status: 'not-provided' };
    commonPayload.releaseContent = {
      status: 'unavailable',
      reason: 'source-not-captured',
    };
  }
  return {
    eventId: `release-verified-${'e'.repeat(64)}`,
    eventType: `release.verified/v${version}`,
    occurredAt: VERIFIED_AT,
    observation: IDENTITY,
    invocationId: INVOCATION_ID,
    attemptId: ATTEMPT_ID,
    sha: SHA,
    payload: {
      ...commonPayload,
      ...payloadOverrides,
    },
    ...eventOverrides,
  };
}

describe('pure SHA-256 and canonical digest parity', () => {
  test('matches node:crypto across empty, block boundaries, multibyte UTF-8, and subarrays', () => {
    const inputs: Array<string | Uint8Array> = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(63),
      'a'.repeat(64),
      'a'.repeat(65),
      'a'.repeat(119),
      'a'.repeat(120),
      'a'.repeat(127),
      'a'.repeat(128),
      'b'.repeat(4_096),
      'cafe\u0301 \u2603 \u65e5\u672c\u8a9e \ud83d\ude80',
    ];
    for (const input of inputs) {
      const expectedHex = createHash('sha256').update(input).digest('hex');
      const expectedB64Url = createHash('sha256').update(input).digest('base64url');
      expect(sha256HexPure(input)).toBe(expectedHex);
      expect(sha256Base64UrlPure(input)).toBe(expectedB64Url);
      expect(Buffer.from(sha256BytesPure(input)).toString('hex')).toBe(expectedHex);
    }

    const backing = new Uint8Array(200);
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 31) & 0xff;
    const slice = backing.subarray(17, 151);
    expect(sha256HexPure(slice)).toBe(createHash('sha256').update(slice).digest('hex'));
    expect(sha256Base64UrlPure(slice)).toBe(
      createHash('sha256').update(slice).digest('base64url'),
    );

    const payload = { z: [1, true, null, 'hello \u65e5\u672c'], a: { k: 'v', b: 2 } };
    expect(canonicalDigestPure(payload)).toBe(canonicalDigest(payload));
  });
});

describe('pure contract schema parity against runtime upstream packages', () => {
  test('stitchkit/primitives ProcessInstanceSchema is the exact runtime schema from stitchkit/process', () => {
    expect(PrimitivesProcessInstanceSchema).toBe(ProcessInstanceSchema);
    const samples: unknown[] = [
      { platform: 'linux', bootId: 'boot-1', namespace: 'ns-1', startId: '123456' },
      { platform: 'darwin', bootId: 'boot-2', namespace: 'ns-2', startId: '0' },
      { platform: 'win32', bootId: 'boot-1', namespace: 'ns-1', startId: '1' },
      { platform: 'linux', bootId: '', namespace: 'ns-1', startId: '1' },
      { platform: 'linux', bootId: 'boot-1', namespace: '', startId: '1' },
      { platform: 'linux', bootId: 'boot-1', namespace: 'ns-1', startId: 'abc' },
      { platform: 'linux', bootId: 'boot-1', namespace: 'ns-1', startId: '-1' },
      {
        platform: 'linux',
        bootId: 'boot-1',
        namespace: 'ns-1',
        startId: '1',
        extra: true,
      },
      null,
      {},
    ];
    for (const sample of samples) {
      expect(PrimitivesProcessInstanceSchema.safeParse(sample).success).toBe(
        ProcessInstanceSchema.safeParse(sample).success,
      );
    }
  });

  test('WireServiceEndpointPathSchema matches @stitchwire/client/contracts endpointPath', () => {
    const upstream = ServiceBindingSchema.shape.endpointPath;
    const samples: unknown[] = [
      '/v1/status',
      '/v1/node-observation',
      '/a/b.c_d-e/f',
      '/',
      '/v1/',
      '//v1',
      '/v1//status',
      '/./v1',
      '/../v1',
      '/v1/./status',
      '/v1/../status',
      '/v1/.',
      '/v1/..',
      'v1/status',
      '/v1/status?foo=bar',
      '/v1/status#hash',
      '/v1/space here',
      `/${'a'.repeat(511)}`,
      `/${'a'.repeat(512)}`,
      '',
      123,
    ];
    for (const sample of samples) {
      expect(WireServiceEndpointPathSchema.safeParse(sample).success).toBe(
        upstream.safeParse(sample).success,
      );
    }
  });
});

describe('release-contracts schema coverage', () => {
  test('round-trips NodeReleaseObservationPage across all 6 statuses and PublicationRunsPage including oversized', () => {
    const nodeCursor = `nro1_${'a'.repeat(43)}`;
    const ownerCursor = 'v1-00000000000000000001';
    const pages: unknown[] = [
      {
        schema: 'node-release-observation-page/v1',
        status: 'ok',
        records: [],
        byteLength: 0,
        nextCursor: null,
      },
      {
        schema: 'node-release-observation-page/v1',
        status: 'resolved-control',
        originalStatus: 'unavailable',
        reason: 'source-unavailable',
        identity: IDENTITY,
        cursor: nodeCursor,
        nextCursor: nodeCursor,
        resolution: {
          kind: 'deployment-retired',
          receiptDigest: 'b'.repeat(64),
          completedAt: VERIFIED_AT,
          revision: 1,
        },
      },
      {
        schema: 'node-release-observation-page/v1',
        status: 'expired-cursor',
        firstAvailableCursor: nodeCursor,
      },
      {
        schema: 'node-release-observation-page/v1',
        status: 'gap',
        cursor: nodeCursor,
        identity: IDENTITY,
        reason: 'source-cursor-expired',
        firstAvailableOwnerCursor: ownerCursor,
      },
      {
        schema: 'node-release-observation-page/v1',
        status: 'corrupt-record',
        cursor: nodeCursor,
        identity: IDENTITY,
        reason: 'source-evidence-unproven',
      },
      {
        schema: 'node-release-observation-page/v1',
        status: 'unavailable',
        cursor: null,
        identity: null,
        reason: 'index-unavailable',
      },
    ];
    for (const page of pages) {
      expect(NodeReleaseObservationPageSchema.parse(page)).toBeDefined();
    }

    expect(PublicationCursorSchema.safeParse(ownerCursor).success).toBe(true);
    expect(
      PublicationCursorSchema.safeParse(`v2-00000000000000000001-${'f'.repeat(64)}`)
        .success,
    ).toBe(true);
    expect(PublicationCursorSchema.safeParse('v2-bad-cursor').success).toBe(false);

    const pubPages: unknown[] = [
      {
        status: 'ok',
        schema: 'publication-runs/v2',
        runs: [],
        nextCursor: null,
        recordsRead: 0,
        complete: true,
      },
      {
        status: 'expired-cursor',
        schema: 'publication-runs/v2',
        firstAvailableCursor: ownerCursor,
      },
      {
        status: 'cursor-reset',
        schema: 'publication-runs/v2',
        reason: 'anchor-changed',
        headCursor: ownerCursor,
        firstAvailableCursor: ownerCursor,
      },
      {
        status: 'oversized',
        schema: 'publication-runs/v2',
        maxBytes: 256,
        observedBytes: 512,
        cursor: ownerCursor,
      },
      {
        status: 'oversized',
        schema: 'publication-runs/v2',
        maxBytes: 64,
        observedBytes: 105,
        cursor: null,
      },
    ];
    for (const page of pubPages) {
      expect(PublicationRunsPageSchema.parse(page)).toBeDefined();
    }
  });
});

describe('verifyReleaseReceiptEvidence and verifyReleaseReceiptEvidenceWeb', () => {
  test('proves v2, v3, and v4 verified events across string, Uint8Array, VerifiedReleaseReceiptReadResult, and NodeReleaseReceiptReadResult', async () => {
    const receiptText = JSON.stringify(baseReceiptObject());
    const receiptBytes = new TextEncoder().encode(receiptText);
    const receiptSha = sha256HexPure(receiptText);

    const versions: readonly (2 | 3 | 4)[] = [2, 3, 4];
    for (const version of versions) {
      const event = makeVerifiedEvent(version, receiptText);
      const inputs: unknown[] = [
        receiptText,
        receiptBytes,
        {
          status: 'ok',
          sha256: receiptSha,
          attemptId: ATTEMPT_ID,
          receiptSchemaVersion: 3,
          bytes: receiptText,
        },
        {
          schema: 'node-release-receipt-read/v1',
          status: 'resolved',
          reference: `nrr1_${'a'.repeat(43)}`,
          nodeCursor: `nro1_${'b'.repeat(43)}`,
          identity: IDENTITY,
          result: {
            status: 'ok',
            sha256: receiptSha,
            attemptId: ATTEMPT_ID,
            receiptSchemaVersion: 3,
            bytes: receiptText,
          },
        },
      ];
      const eventType:
        | 'release.verified/v2'
        | 'release.verified/v3'
        | 'release.verified/v4' =
        version === 2
          ? 'release.verified/v2'
          : version === 3
            ? 'release.verified/v3'
            : 'release.verified/v4';
      for (const receipt of inputs) {
        const expected: ReleaseReceiptEvidenceVerdict = {
          status: 'proved',
          receiptSha256: receiptSha,
          attemptId: ATTEMPT_ID,
          eventType,
          receiptSchemaVersion: 3,
        };
        expect(verifyReleaseReceiptEvidence({ event, receipt })).toEqual(expected);
        expect(await verifyReleaseReceiptEvidenceWeb({ event, receipt })).toEqual(
          expected,
        );
      }
    }
  });

  test('applies historical receipt defaults (servingDigest, publication, releaseIntent)', async () => {
    const historicalReceipt = JSON.stringify({
      schemaVersion: 3,
      status: 'verified',
      attemptId: ATTEMPT_ID,
      invocationId: INVOCATION_ID,
      observation: IDENTITY,
      sha: SHA,
      verifiedAt: VERIFIED_AT,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    });
    const v4 = makeVerifiedEvent(4, historicalReceipt);
    expect(
      verifyReleaseReceiptEvidence({
        event: v4,
        receipt: historicalReceipt,
      }).status,
    ).toBe('proved');
    expect(
      (
        await verifyReleaseReceiptEvidenceWeb({
          event: v4,
          receipt: historicalReceipt,
        })
      ).status,
    ).toBe('proved');

    // v2 without optional fields proves against a receipt lacking releaseContent
    const v2Receipt = JSON.stringify({
      schemaVersion: 3,
      status: 'verified',
      attemptId: ATTEMPT_ID,
      invocationId: INVOCATION_ID,
      observation: IDENTITY,
      sha: SHA,
      verifiedAt: VERIFIED_AT,
    });
    const v2 = makeVerifiedEvent(2, v2Receipt);
    expect(verifyReleaseReceiptEvidence({ event: v2, receipt: v2Receipt }).status).toBe(
      'proved',
    );
  });

  test('refuses all 5 exact failure classes in both sync and WebCrypto verifiers', async () => {
    const validReceiptText = JSON.stringify(baseReceiptObject());
    const validV4 = makeVerifiedEvent(4, validReceiptText);

    const expectRefusal = async (
      input: { event: unknown; receipt: unknown },
      expectedCode: ReleaseReceiptEvidenceRefusalCode,
    ) => {
      const syncVerdict = verifyReleaseReceiptEvidence(input);
      const webVerdict = await verifyReleaseReceiptEvidenceWeb(input);
      expect(syncVerdict.status).toBe('refused');
      expect(webVerdict.status).toBe('refused');
      if (syncVerdict.status === 'refused') expect(syncVerdict.code).toBe(expectedCode);
      if (webVerdict.status === 'refused') expect(webVerdict.code).toBe(expectedCode);
    };

    // 1. receipt-digest-mismatch
    await expectRefusal(
      { event: validV4, receipt: `${validReceiptText} ` },
      'receipt-digest-mismatch',
    );
    await expectRefusal(
      {
        event: validV4,
        receipt: {
          status: 'ok',
          sha256: 'f'.repeat(64),
          attemptId: ATTEMPT_ID,
          receiptSchemaVersion: 3,
          bytes: validReceiptText,
        },
      },
      'receipt-digest-mismatch',
    );

    // 2. receipt-invalid-json (corrupt JSON, invalid UTF-8 bytes, JSON array, JSON null)
    const badJsonText = '{not-json';
    await expectRefusal(
      { event: makeVerifiedEvent(4, badJsonText), receipt: badJsonText },
      'receipt-invalid-json',
    );
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const badUtf8Event = makeVerifiedEvent(4, '', {
      receipt: {
        schemaVersion: 1,
        sha256: sha256HexPure(badUtf8),
        attemptId: ATTEMPT_ID,
      },
    });
    await expectRefusal(
      { event: badUtf8Event, receipt: badUtf8 },
      'receipt-invalid-json',
    );
    const arrayJson = '[1,2,3]';
    await expectRefusal(
      { event: makeVerifiedEvent(4, arrayJson), receipt: arrayJson },
      'receipt-invalid-json',
    );
    const nullJson = 'null';
    await expectRefusal(
      { event: makeVerifiedEvent(4, nullJson), receipt: nullJson },
      'receipt-invalid-json',
    );

    // 3. receipt-evidence-mismatch (event/envelope/fields/status/forged verdict payload)
    await expectRefusal(
      { event: { bogus: true }, receipt: validReceiptText },
      'receipt-evidence-mismatch',
    );
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, validReceiptText, {
          receipt: {
            schemaVersion: 1,
            sha256: sha256HexPure(validReceiptText),
            attemptId: '30000000-0000-4000-8000-000000000099',
          },
        }),
        receipt: validReceiptText,
      },
      'receipt-evidence-mismatch',
    );
    await expectRefusal(
      { event: validV4, receipt: { status: 'unknown-digest' } },
      'receipt-evidence-mismatch',
    );
    const failedStatusReceipt = JSON.stringify(baseReceiptObject({ status: 'failed' }));
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, failedStatusReceipt),
        receipt: failedStatusReceipt,
      },
      'receipt-evidence-mismatch',
    );
    const forgedVerdictReceipt = JSON.stringify({
      status: 'proved',
      receiptSha256: 'a'.repeat(64),
      attemptId: ATTEMPT_ID,
      eventType: 'release.verified/v4',
      receiptSchemaVersion: 3,
    });
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, forgedVerdictReceipt),
        receipt: forgedVerdictReceipt,
      },
      'receipt-evidence-mismatch',
    );
    const wrongShaReceipt = JSON.stringify(baseReceiptObject({ sha: 'b'.repeat(40) }));
    await expectRefusal(
      { event: makeVerifiedEvent(4, wrongShaReceipt), receipt: wrongShaReceipt },
      'receipt-evidence-mismatch',
    );
    const wrongServingDigestReceipt = JSON.stringify(
      baseReceiptObject({ servingDigest: '1'.repeat(64) }),
    );
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, wrongServingDigestReceipt),
        receipt: wrongServingDigestReceipt,
      },
      'receipt-evidence-mismatch',
    );

    // 4. intent-evidence-mismatch
    const wrongIntentReceipt = JSON.stringify(
      baseReceiptObject({ releaseIntent: { status: 'invalid-shape' } }),
    );
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, wrongIntentReceipt),
        receipt: wrongIntentReceipt,
      },
      'intent-evidence-mismatch',
    );

    // 5. content-evidence-mismatch
    const wrongContentReceipt = JSON.stringify(
      baseReceiptObject({
        releaseContent: { status: 'unavailable', reason: 'producer-not-declared' },
      }),
    );
    await expectRefusal(
      {
        event: makeVerifiedEvent(4, wrongContentReceipt),
        receipt: wrongContentReceipt,
      },
      'content-evidence-mismatch',
    );
  });
});

describe('verifyNodeSourceEvidence and browser-safe bundle invariants', () => {
  test('proves valid node source evidence and refuses tampered source digest', () => {
    const rawRecord = {
      schemaVersion: 1,
      cursor: 'v1-00000000000000000001',
      eventId: `release-lifecycle-${'a'.repeat(64)}`,
      eventType: 'release.lifecycle/v1',
      occurredAt: VERIFIED_AT,
      observation: IDENTITY,
      invocationId: INVOCATION_ID,
      attemptId: null,
      sha: SHA,
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'operator',
        state: 'running',
        operatorStage: 'repository',
        productionStage: null,
        transitionOrdinal: 1,
        evidence: { kind: 'result', path: null },
      },
    };
    const source = observationSourceEvidence(rawRecord);
    const projected = projectObservationSourceRecord(rawRecord);
    if (!projected.success) throw new Error('expected valid source projection');
    const projectionDigest = canonicalDigestPure(projected.data);
    const eventRecord = NodeReleaseObservationEventSchema.parse({
      schema: 'node-release-observation-event/v1',
      sequence: 1,
      cursor: `nro1_${'a'.repeat(43)}`,
      identity: IDENTITY,
      ownerCursor: rawRecord.cursor,
      eventId: rawRecord.eventId,
      invocationId: rawRecord.invocationId,
      attemptId: rawRecord.attemptId,
      sha: rawRecord.sha,
      event: projected.data,
      receiptReference: null,
      logReference: null,
      sourceEvidence: {
        status: 'available',
        source,
        acceptedProjectionDigest: projectionDigest,
        provenance: 'captured',
      },
    });
    expect(verifyNodeSourceEvidence(eventRecord).status).toBe('proved');

    const tampered: unknown = {
      ...eventRecord,
      sourceEvidence: {
        ...eventRecord.sourceEvidence,
        status: 'available',
        source: { ...source, digest: '0'.repeat(64) },
        acceptedProjectionDigest: projectionDigest,
        provenance: 'captured',
      },
    };
    expect(verifyNodeSourceEvidence(tampered).status).toBe('refused');
  });

  test('pure zero-dependency canonicalJson matches stitchkit/primitives across values and refusal classes', () => {
    const validSamples: unknown[] = [
      null,
      true,
      false,
      0,
      42,
      -12.5,
      '',
      'hello "world" \\ \n \t \u0007',
      'emoji 🚀 bmp \uE000 pair \u{10000}',
      [],
      [1, 'two', null, true, { b: 2, a: 1 }],
      {
        z: 1,
        a: undefined,
        b: [1, 2],
        '10': 'ten',
        '2': 'two',
        '\uE000': 1,
        '\u{10000}': 2,
      },
      Object.assign(Object.create(null), { b: 2, a: 1 }),
    ];
    for (const sample of validSamples) {
      expect(canonicalJson(sample)).toBe(
        stitchkitCanonicalJson(sample, CANONICAL_JSON_LIMITS),
      );
    }

    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    const accessor = {
      get x() {
        return 1;
      },
    };
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 105; i += 1) {
      const next: Record<string, unknown> = {};
      cur.n = next;
      cur = next;
    }
    const invalidSamples: unknown[] = [
      undefined,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1n,
      Symbol('s'),
      () => 1,
      new Date(),
      [undefined],
      Array(2),
      cycle,
      accessor,
      deep,
    ];
    for (const bad of invalidSamples) {
      let ownError: unknown;
      let upstreamError: unknown;
      try {
        canonicalJson(bad);
      } catch (error) {
        ownError = error;
      }
      try {
        stitchkitCanonicalJson(bad, CANONICAL_JSON_LIMITS);
      } catch (error) {
        upstreamError = error;
      }
      expect(ownError).toBeInstanceOf(TypeError);
      expect(upstreamError).toBeInstanceOf(TypeError);
      expect(Reflect.get(Object(ownError), 'reason')).toBe(
        Reflect.get(Object(upstreamError), 'reason'),
      );
    }
  });

  test('release-contracts.ts has zero forbidden transitive imports, paired schema types, and executes in a bare browser VM', async () => {
    const entry = path.join(REPO_ROOT, 'packages/sdk/release/src/release-contracts.ts');
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    const allowedBare = new Set(['zod', 'stitchkit/primitives']);
    const visited = new Set<string>();
    const forbidden: Array<{ from: string; specifier: string }> = [];
    const srcIndexHits: string[] = [];

    const walk = (absPath: string) => {
      if (visited.has(absPath)) return;
      visited.add(absPath);
      const src = readFileSync(absPath, 'utf8');
      for (const imp of transpiler.scanImports(src)) {
        const spec = imp.path;
        if (spec.startsWith('.')) {
          const target = path.resolve(path.dirname(absPath), spec);
          if (path.relative(REPO_ROOT, target) === 'packages/sdk/src/index.ts') {
            srcIndexHits.push(path.relative(REPO_ROOT, absPath));
          }
          walk(target);
        } else if (!allowedBare.has(spec)) {
          forbidden.push({
            from: path.relative(REPO_ROOT, absPath),
            specifier: spec,
          });
        }
      }
    };
    walk(entry);
    expect(forbidden).toEqual([]);
    expect(srcIndexHits).toEqual([]);

    const entrySrc = readFileSync(entry, 'utf8');
    const names = new Set<string>();
    for (const block of entrySrc.matchAll(/export\s*\{([^}]+)\}\s*from/g)) {
      const body = block[1];
      if (!body) continue;
      for (const part of body.split(',')) {
        const cleaned = part.trim().replace(/^type\s+/, '');
        if (!cleaned) continue;
        const asMatch = cleaned.match(/\bas\s+([A-Za-z0-9_]+)$/);
        names.add(asMatch?.[1] ?? cleaned);
      }
    }
    const unpaired = [...names].filter(
      (name) => name.endsWith('Schema') && !names.has(name.slice(0, -'Schema'.length)),
    );
    expect(unpaired).toEqual([]);

    const outDir = await tempRoot('release-contracts-browser-');
    const outFile = path.join(outDir, 'release-contracts.browser.cjs');
    await requireProcess(
      ['bun', 'build', entry, '--target=browser', '--format=cjs', '--outfile', outFile],
      REPO_ROOT,
    );
    const code = await readFile(outFile, 'utf8');
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    const ctx = vm.createContext({
      module: mod,
      exports: mod.exports,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      crypto: globalThis.crypto,
      console,
      Bun: undefined,
      process: undefined,
      require: undefined,
      Buffer: undefined,
    });
    vm.runInContext(code, ctx, { filename: 'release-contracts.browser.cjs' });

    const receiptText = JSON.stringify(baseReceiptObject());
    const v4Event = makeVerifiedEvent(4, receiptText);
    const vmCheck = await vm.runInContext(
      `(async () => {
        const api = module.exports;
        const event = JSON.parse(${JSON.stringify(JSON.stringify(v4Event))});
        const receipt = ${JSON.stringify(receiptText)};
        const syncVerdict = api.verifyReleaseReceiptEvidence({ event, receipt });
        const webVerdict = await api.verifyReleaseReceiptEvidenceWeb({ event, receipt });
        const digest = api.canonicalDigest({ b: 2, a: 1 });
        const page = api.PublicationRunsPageSchema.parse({
          status: 'oversized',
          schema: 'publication-runs/v2',
          maxBytes: 128,
          observedBytes: 512,
          cursor: 'v1-00000000000000000001',
        });
        return { syncVerdict, webVerdict, digest, pageStatus: page.status };
      })()`,
      ctx,
    );
    expect(vmCheck.syncVerdict.status).toBe('proved');
    expect(vmCheck.webVerdict.status).toBe('proved');
    expect(vmCheck.digest).toBe(canonicalDigest({ b: 2, a: 1 }));
    expect(vmCheck.pageStatus).toBe('oversized');
  });
});
