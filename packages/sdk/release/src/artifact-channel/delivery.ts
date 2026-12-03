import {
  CliBuildManifestSchema,
  type CliTrustRoot,
  cliSignatureAccepted,
  verifyCliManifest,
} from 'stitchkit/cli';
import { z } from 'zod';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { combineTimeoutSignal, raceWithAbortSignal } from './abort.ts';
import {
  type ArtifactAssetMeasurement,
  type ArtifactUnpublishedState,
  defineReleaseArtifactChannel,
  type ReleaseArtifactChannel,
} from './contract.ts';
import { publishDeployedArtifact } from './publish.ts';

const DEFAULT_DELIVERY_TIMEOUT_MS = 15_000;
const GZIP_MAGIC_BYTE_0 = 0x1f;
const GZIP_MAGIC_BYTE_1 = 0x8b;

/** Pure inputs for validating a parsed manifest and its measured downloadable assets. */
export interface ArtifactDeliveryProblemsInput {
  readonly manifest: unknown;
  readonly expectedName: string;
  readonly measurements: ReadonlyMap<string, ArtifactAssetMeasurement>;
  readonly requireSignature?: boolean;
  readonly requireCompression?: 'gzip' | 'none';
  readonly trust?: CliTrustRoot;
}

/** Options for probing the HTTP status, content-type and first 2 bytes of one asset URL. */
export interface MeasureArtifactAssetOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

/** Inputs for verifying live HTTP delivery of a published artifact channel. */
export interface VerifyArtifactDeliveryInput {
  readonly manifestUrl: string;
  readonly expectedName: string;
  readonly label: string;
  readonly unpublishedState?: ArtifactUnpublishedState;
  readonly requireSignature?: boolean;
  readonly requireCompression?: 'gzip' | 'none';
  readonly trust?: CliTrustRoot;
  readonly signal?: AbortSignal;
  readonly manifestTimeoutMs?: number;
  readonly assetTimeoutMs?: number;
  /** One deadline for the manifest and every asset together, on top of the per-request ones. */
  readonly deadlineMs?: number;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

/** Inputs for constructing a public-phase `ReleaseProbe` for an artifact channel. */
export interface CreateArtifactDeliveryProbeInput {
  readonly id: string;
  readonly channel: ReleaseArtifactChannel;
  /** Probes that must pass first, such as the public API that serves the channel. */
  readonly dependsOn?: readonly string[];
  readonly process?: string;
  readonly publish?: typeof publishDeployedArtifact;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

function formatHeadBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return '<empty>';
  return Array.from(bytes.slice(0, 2), (byte) => byte.toString(16).padStart(2, '0')).join(
    ' ',
  );
}

/**
 * Inspect a manifest object and measured HTTP responses for every declared asset.
 * Returns an empty array when the channel satisfies all integrity and delivery checks.
 */
export function artifactDeliveryProblems(input: ArtifactDeliveryProblemsInput): string[] {
  const parsed = CliBuildManifestSchema.safeParse(input.manifest);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return [`invalid manifest: ${detail}`];
  }

  const manifest = parsed.data;
  const problems: string[] = [];

  if (manifest.name !== input.expectedName) {
    problems.push(
      `manifest artifact name mismatch: expected ${input.expectedName}, received ${manifest.name}`,
    );
  }

  if (manifest.assets.length === 0) {
    problems.push('manifest lists no downloadable assets');
  }

  const requireSignature = input.requireSignature ?? true;
  if (requireSignature) {
    if (manifest.signature === undefined) {
      problems.push('manifest has no signature');
    } else if (input.trust !== undefined) {
      const verdict = verifyCliManifest(manifest, manifest.signature, input.trust);
      if (!cliSignatureAccepted(verdict)) {
        problems.push(`manifest signature rejected (${verdict})`);
      }
    }
  }

  const expectedCompression = input.requireCompression ?? 'gzip';
  for (const asset of manifest.assets) {
    const assetLabel = `${asset.platform}-${asset.arch}`;
    if (asset.compression !== expectedCompression) {
      problems.push(
        `${assetLabel}: compression is ${asset.compression}, expected ${expectedCompression}`,
      );
    }

    const measurement = input.measurements.get(asset.url);
    if (!measurement) {
      problems.push(`${assetLabel}: missing HTTP measurement for ${asset.url}`);
      continue;
    }

    if (measurement.status !== 200) {
      problems.push(`${assetLabel}: returned HTTP ${measurement.status}, expected 200`);
      continue;
    }

    if (measurement.contentType?.toLowerCase().includes('application/json')) {
      problems.push(
        `${assetLabel}: returned JSON content-type (${measurement.contentType}) instead of archive`,
      );
    }

    if (asset.compression === 'gzip') {
      const validGzip =
        measurement.headBytes.length >= 2 &&
        measurement.headBytes[0] === GZIP_MAGIC_BYTE_0 &&
        measurement.headBytes[1] === GZIP_MAGIC_BYTE_1;
      if (!validGzip) {
        problems.push(
          `${assetLabel}: archive does not start with gzip magic 1f 8b (received ${formatHeadBytes(measurement.headBytes)})`,
        );
      }
    }
  }

  return problems;
}

/**
 * Fetch an asset URL and read at most the first 2 bytes of its response body, cancelling
 * the remaining stream in `finally`. Handles arbitrary chunk sizes including 1-byte chunks.
 */
export async function measureArtifactAsset(
  url: string,
  options?: MeasureArtifactAssetOptions,
): Promise<ArtifactAssetMeasurement> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const fetchImpl = options?.fetch ?? fetch;
  const signal = combineTimeoutSignal(timeoutMs, options?.signal);

  const response = await fetchImpl(url, { method: 'GET', signal });
  const contentType = response.headers.get('content-type');
  const collected: number[] = [];

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (collected.length < 2) {
        signal.throwIfAborted();
        const chunk = await raceWithAbortSignal(reader.read(), signal);
        if (chunk.done) break;
        if (chunk.value) {
          for (
            let index = 0;
            index < chunk.value.length && collected.length < 2;
            index += 1
          ) {
            const byte = chunk.value[index];
            if (byte !== undefined) collected.push(byte);
          }
        }
      }
    } finally {
      // tolerates: stream reader may already be closed or errored after reading the opening bytes.
      await reader.cancel().catch(() => undefined);
    }
  }

  return {
    status: response.status,
    contentType,
    headBytes: new Uint8Array(collected),
  };
}

/**
 * Fetch the live manifest and every asset URL it lists, verifying status codes,
 * content types, gzip magic bytes and signature presence/trust.
 */
export async function verifyArtifactDelivery(
  input: VerifyArtifactDeliveryInput,
): Promise<'published' | 'unpublished'> {
  const fetchImpl = input.fetch ?? fetch;
  const manifestTimeoutMs = input.manifestTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const assetTimeoutMs = input.assetTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const overall =
    input.deadlineMs === undefined
      ? input.signal
      : combineTimeoutSignal(input.deadlineMs, input.signal);
  const manifestSignal = combineTimeoutSignal(manifestTimeoutMs, overall);

  let response: Response;
  let bodyText: string;
  try {
    response = await fetchImpl(input.manifestUrl, {
      method: 'GET',
      signal: manifestSignal,
    });
    bodyText = await raceWithAbortSignal(response.text(), manifestSignal);
  } catch (cause) {
    throw new Error(`${input.label}: failed to read manifest ${input.manifestUrl}`, {
      cause,
    });
  }

  if (
    input.unpublishedState &&
    response.status === input.unpublishedState.status &&
    bodyText.includes(input.unpublishedState.bodyIncludes)
  ) {
    return 'unpublished';
  }

  if (response.status !== 200) {
    throw new Error(`${input.label}: manifest returned ${response.status}, expected 200`);
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(bodyText);
  } catch (cause) {
    throw new Error(`${input.label}: invalid manifest JSON from ${input.manifestUrl}`, {
      cause,
    });
  }

  const parsed = CliBuildManifestSchema.safeParse(rawManifest);
  const measurements = new Map<string, ArtifactAssetMeasurement>();

  if (parsed.success) {
    const uniqueUrls = [...new Set(parsed.data.assets.map((asset) => asset.url))];
    const measured = await Promise.all(
      uniqueUrls.map(async (url): Promise<[string, ArtifactAssetMeasurement]> => {
        try {
          const entry = await measureArtifactAsset(url, {
            ...(overall ? { signal: overall } : {}),
            timeoutMs: assetTimeoutMs,
            fetch: fetchImpl,
          });
          return [url, entry];
        } catch (cause) {
          throw new Error(`${input.label}: failed to read archive ${url}`, { cause });
        }
      }),
    );
    for (const [url, entry] of measured) {
      measurements.set(url, entry);
    }
  }

  const problems = artifactDeliveryProblems({
    manifest: rawManifest,
    expectedName: input.expectedName,
    measurements,
    ...(input.requireSignature !== undefined
      ? { requireSignature: input.requireSignature }
      : {}),
    ...(input.requireCompression !== undefined
      ? { requireCompression: input.requireCompression }
      : {}),
    ...(input.trust !== undefined ? { trust: input.trust } : {}),
  });

  if (problems.length > 0) {
    throw new Error(`${input.label}: ${problems.join('; ')}`);
  }

  return 'published';
}

/**
 * Create a public-phase `ReleaseProbe` that optionally publishes the channel on fresh
 * activation (`activation.purpose === 'activation' && activation.sha === context.sha`)
 * and always verifies live HTTP delivery from the manifest.
 */
export function createArtifactDeliveryProbe(
  input: CreateArtifactDeliveryProbeInput,
): ReleaseProbe {
  const id = z.string().trim().min(1).parse(input.id);
  const channel = defineReleaseArtifactChannel(input.channel);
  const publishImpl = input.publish ?? publishDeployedArtifact;

  return {
    id,
    phase: 'public',
    ...(input.dependsOn !== undefined ? { dependsOn: [...input.dependsOn] } : {}),
    ...(input.process !== undefined ? { process: input.process } : {}),
    async verify(context) {
      const isActivation =
        context.activation?.purpose === 'activation' &&
        context.activation.sha === context.sha;

      if (isActivation && channel.publication) {
        try {
          await publishImpl(
            context,
            channel,
            input.fetch ? { fetch: input.fetch } : undefined,
          );
        } catch (cause) {
          throw new Error(
            `${id}: publication of ${context.sha} failed; finish it with: ${channel.manualRecovery}`,
            { cause },
          );
        }
      }

      const state = await verifyArtifactDelivery({
        manifestUrl: channel.manifestUrl,
        expectedName: channel.artifactName,
        label: channel.label,
        ...(channel.unpublishedState !== undefined
          ? { unpublishedState: channel.unpublishedState }
          : {}),
        ...(channel.requireSignature !== undefined
          ? { requireSignature: channel.requireSignature }
          : {}),
        ...(channel.requireCompression !== undefined
          ? { requireCompression: channel.requireCompression }
          : {}),
        ...(channel.trust !== undefined ? { trust: channel.trust } : {}),
        ...(channel.deliveryDeadlineMs !== undefined
          ? { deadlineMs: channel.deliveryDeadlineMs }
          : {}),
        ...(input.fetch !== undefined ? { fetch: input.fetch } : {}),
      });

      if (isActivation && channel.publication && state === 'unpublished') {
        throw new Error(`${id}: channel is empty after publication`);
      }

      return undefined;
    },
  };
}
