import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from 'stitchdevkit/release';
import { z } from 'zod';
import { isMissing } from '../../packages/sdk/src/fs-presence.ts';

/**
 * What a machine that publishes DevKit declares about itself.
 *
 * A release needs two facts the repository cannot hold: the unprivileged account the gate stages
 * run as, and where the private half of the release signing key lives. Both are machine-local, so
 * they sit beside the node's other policy files and are never stored in a DevKit repository.
 */
const ReleasePublisherProfileSchema = z.strictObject({
  schema: z.literal('release-publisher/v1'),
  /** The unprivileged account the gate stages run as when the gates are started as root. */
  gateUser: z
    .string()
    .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
    .refine((name) => name !== 'root', 'the gate account is never root'),
  /** The Ed25519 private key PEM that signs `SHA256SUMS` of a public release. */
  signingKey: z.string().refine((file) => path.isAbsolute(file), 'an absolute path'),
});
export type ReleasePublisherProfile = z.infer<typeof ReleasePublisherProfileSchema>;

/** Beside the node's host profile: `/etc/stitchdevkit/release-publisher.json` on Linux. */
function releasePublisherProfileFile(): string {
  return path.join(
    path.dirname(hostAppsPlatformPaths({}).profileFile),
    'release-publisher.json',
  );
}

const SAMPLE = JSON.stringify({
  schema: 'release-publisher/v1',
  gateUser: '<account>',
  signingKey: '<absolute path to the Ed25519 private key PEM>',
});

/** The profile, or `null` on a machine that does not publish DevKit. */
export async function readReleasePublisherProfile(
  file = releasePublisherProfileFile(),
): Promise<ReleasePublisherProfile | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`release-publisher-profile-invalid: ${file} is not JSON`);
  }
  const parsed = ReleasePublisherProfileSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `release-publisher-profile-invalid: ${file}: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

/** The profile a release requires, refused by name when the machine has none. */
export async function requireReleasePublisherProfile(
  file = releasePublisherProfileFile(),
): Promise<ReleasePublisherProfile> {
  const profile = await readReleasePublisherProfile(file);
  if (profile === null)
    throw new Error(
      `release-publisher-profile-missing: ${file} is absent, so this machine does not publish DevKit; write ${SAMPLE} there (root-owned, mode 644)`,
    );
  return profile;
}
