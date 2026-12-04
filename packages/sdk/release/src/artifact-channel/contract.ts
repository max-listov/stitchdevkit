import { type CliTrustRoot, CliTrustRootSchema } from 'stitchkit/cli';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';

/** Secret input loaded from an owner-only file and exposed via declared environment. */
export interface ArtifactSecretFile {
  /** Absolute path to an owner-only regular file (`(mode & 0o077) === 0`). */
  readonly file: string;
  /** Expose the trimmed file content (`'value'`) or the validated file path (`'path'`). */
  readonly as: 'value' | 'path';
}

/** Expected HTTP status and body marker of an intentionally unpublished channel. */
export interface ArtifactUnpublishedState {
  readonly status: number;
  readonly bodyIncludes: string;
}

/** Named preset for channels served by `createCliDistributionRoutes` in `stitchkit/cli/publish`. */
export type ArtifactUnpublishedPreset = 'stitchkit-cli-distribution';

/** Unpublished channel matcher: explicit status + body marker, or a named preset. */
export type ArtifactUnpublishedStateInput =
  | ArtifactUnpublishedState
  | ArtifactUnpublishedPreset;

/** Arguments handed to a command builder when publishing from an isolated repository clone. */
export interface ArtifactPublicationCommandInput {
  readonly sha: string;
  readonly baseUrl: string;
  readonly distributionDir: string;
  readonly sourceRoot: string;
}

/** Post-activation publication declaration for a self-publishing artifact channel. */
export interface ArtifactChannelPublication {
  readonly baseUrl: string;
  readonly distributionDir: string;
  readonly command:
    | readonly [string, ...string[]]
    | ((input: ArtifactPublicationCommandInput) => readonly [string, ...string[]]);
  readonly cwd?: string;
  readonly secrets?: Readonly<Record<string, ArtifactSecretFile>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/** Single declaration driving publication lag gate, post-activation publish and delivery probe. */
export interface ReleaseArtifactChannel {
  readonly id: string;
  readonly artifactName: string;
  readonly label: string;
  readonly manifestUrl: string;
  /**
   * The commit the live service runs. The gate aborts the signal after `deployedCommitTimeoutMs`
   * (15 s) and stops waiting then; pass it to `fetch` and refuse a non-2xx answer.
   */
  readonly readDeployedCommit: (signal: AbortSignal) => Promise<string>;
  readonly deployedCommitTimeoutMs?: number;
  readonly versionAt: (sha: string, repositoryRoot: string) => Promise<string>;
  readonly candidateVersion?: (repositoryRoot: string) => Promise<string>;
  readonly changedSincePublished?: (
    publishedCommit: string,
    repositoryRoot: string,
  ) => Promise<readonly string[]>;
  readonly versionFile?: string;
  readonly probeId?: string;
  readonly publication?: ArtifactChannelPublication;
  readonly manualRecovery: string;
  readonly unpublishedState?: ArtifactUnpublishedStateInput;
  readonly requireSignature?: boolean;
  readonly requireCompression?: 'gzip' | 'none';
  readonly trust?: CliTrustRoot;
  /** One deadline for the delivery probe's manifest and every asset together, when declared. */
  readonly deliveryDeadlineMs?: number;
}

/** Result of evaluating whether a candidate release satisfies the artifact publication gate. */
export interface ArtifactPublicationVerdict {
  readonly ok: boolean;
  readonly message: string;
}

/** Decision taken on a channel after activating a deployed commit. */
export interface ArtifactChannelAction {
  readonly kind: 'current' | 'publish' | 'refuse';
  readonly reason: string;
}

/** Bounded HTTP observation of one downloadable artifact asset. */
export interface ArtifactAssetMeasurement {
  readonly status: number;
  readonly contentType: string | null;
  readonly headBytes: Uint8Array;
}

const MAX_PUBLICATION_TIMEOUT_MS = 86_400_000;

const HttpUrlSchema = z.url().refine(
  (value) => {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  },
  { error: 'URL must use http or https protocol' },
);

const NonEmptyTextSchema = z.string().trim().min(1);

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const SafeRelativeCwdSchema = NonEmptyTextSchema.refine(
  (value) =>
    !hasAsciiControlChar(value) &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.includes('//') &&
    !value.split('/').some((segment) => segment === '..'),
  { error: 'cwd must be a safe relative path inside the repository source root' },
);

const ArtifactSecretFileSchema = z.strictObject({
  file: absolutePath('secret file must be an absolute path'),
  as: z.enum(['value', 'path']),
});

const ArtifactUnpublishedStateSchema = z.strictObject({
  status: z.number().int().min(100).max(599),
  bodyIncludes: z.string().min(1),
});

const ArtifactUnpublishedStateInputSchema = z.union([
  ArtifactUnpublishedStateSchema,
  z.literal('stitchkit-cli-distribution'),
]);

const CommandTupleSchema = z.tuple([NonEmptyTextSchema]).rest(z.string());

const ArtifactChannelPublicationSchema = z.strictObject({
  baseUrl: HttpUrlSchema,
  distributionDir: absolutePath('distributionDir must be an absolute path'),
  command: z.union([
    CommandTupleSchema,
    z.custom<(input: ArtifactPublicationCommandInput) => readonly [string, ...string[]]>(
      (value) => typeof value === 'function',
      {
        error: 'command must be a non-empty argv tuple or function',
      },
    ),
  ]),
  cwd: SafeRelativeCwdSchema.optional(),
  secrets: z.record(NonEmptyTextSchema, ArtifactSecretFileSchema).optional(),
  env: z.record(NonEmptyTextSchema, z.string()).optional(),
  timeoutMs: z.number().int().positive().max(MAX_PUBLICATION_TIMEOUT_MS).optional(),
});

const ReleaseArtifactChannelSchema = z
  .strictObject({
    id: NonEmptyTextSchema,
    artifactName: NonEmptyTextSchema,
    label: NonEmptyTextSchema,
    manifestUrl: HttpUrlSchema,
    readDeployedCommit: z.custom<(signal: AbortSignal) => Promise<string>>(
      (value) => typeof value === 'function',
      { error: 'readDeployedCommit must be a function' },
    ),
    versionAt: z.custom<(sha: string, repositoryRoot: string) => Promise<string>>(
      (value) => typeof value === 'function',
      { error: 'versionAt must be a function' },
    ),
    candidateVersion: z
      .custom<(repositoryRoot: string) => Promise<string>>(
        (value) => typeof value === 'function',
        { error: 'candidateVersion must be a function' },
      )
      .optional(),
    changedSincePublished: z
      .custom<
        (publishedCommit: string, repositoryRoot: string) => Promise<readonly string[]>
      >((value) => typeof value === 'function', {
        error: 'changedSincePublished must be a function',
      })
      .optional(),
    versionFile: NonEmptyTextSchema.optional(),
    probeId: NonEmptyTextSchema.optional(),
    publication: ArtifactChannelPublicationSchema.optional(),
    manualRecovery: NonEmptyTextSchema,
    unpublishedState: ArtifactUnpublishedStateInputSchema.optional(),
    requireSignature: z.boolean().optional(),
    requireCompression: z.enum(['gzip', 'none']).optional(),
    trust: CliTrustRootSchema.optional(),
    deployedCommitTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(MAX_PUBLICATION_TIMEOUT_MS)
      .optional(),
    deliveryDeadlineMs: z
      .number()
      .int()
      .positive()
      .max(MAX_PUBLICATION_TIMEOUT_MS)
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.requireSignature === false && value.trust !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['trust'],
        message: 'trust cannot be provided when requireSignature is false',
      });
    }
  });

/** Validate a release artifact channel declaration eagerly at definition time. */
export function defineReleaseArtifactChannel(
  channel: ReleaseArtifactChannel,
): ReleaseArtifactChannel {
  ReleaseArtifactChannelSchema.parse(channel);
  return channel;
}

/** Parse an untrusted runtime value (e.g. a CLI-loaded module export) as a channel declaration. */
export function parseReleaseArtifactChannel(value: unknown): ReleaseArtifactChannel {
  return ReleaseArtifactChannelSchema.parse(value);
}

/** Validate an artifact publication block for direct callers of `publishArtifactFromRepository`. */
export function parseArtifactChannelPublication(
  value: unknown,
): ArtifactChannelPublication {
  return ArtifactChannelPublicationSchema.parse(value);
}
