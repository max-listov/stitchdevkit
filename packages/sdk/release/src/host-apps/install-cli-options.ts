/**
 * The arguments of `devkit apps-install`: their usage text, their schema and their parse. The
 * installer itself is `install-cli.ts`.
 */
import { createPublicKey } from 'node:crypto';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import { NodeUpdateAbsolutePathSchema } from '../node/update/contract.ts';

const MAX_KEY_FILE_BYTES = 64 * 1024;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export async function assertReadableEd25519PublicKeyFile(
  filePath: string,
  flag: string,
): Promise<void> {
  let pem: string;
  try {
    pem = await readBoundedRegularFile(filePath, MAX_KEY_FILE_BYTES);
  } catch (cause) {
    throw new Error(`devkit apps-install: ${flag} cannot be read: ${filePath}`, {
      cause,
    });
  }
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error(
        `key type is ${key.asymmetricKeyType ?? 'unknown'}, expected ed25519`,
      );
    }
  } catch (cause) {
    throw new Error(
      `devkit apps-install: ${flag} is not a valid Ed25519 public key PEM: ${filePath}`,
      { cause },
    );
  }
}

/** Human-readable CLI help printed on `--help` / `-h`. */
export function formatHostAppsInstallUsage(): string {
  return [
    'Usage: devkit apps-install [options]',
    '',
    'Install or update the StitchDevKit host apps node surface and profile.',
    '',
    'Options:',
    '  --node-id <id>                              Stable node identity (lowercase DNS-style slug)',
    '  --environment <env>                         Node environment (e.g. production, development)',
    '  --profile <systemd|launchd>                 Primary supervisor mode for this node',
    '  --github-releases <owner/repo>              Inline signed GitHub Releases update source (no JSON file needed)',
    '  --update-public-key <abs-path>              Ed25519 public key PEM for --github-releases',
    '  --update-root-public-key <abs-path>         Ed25519 root public key PEM for --github-releases key ring',
    '  --update-source-declaration <abs-path>      JSON file declaring surfaceUpdateSource (mutually exclusive with --github-releases)',
    '  --target-root <abs-path>                    Stage installation under a custom root directory',
    '  --home-directory <abs-path>                 Override operator home directory (macOS)',
    '  --origin-root <abs-path>                    Signed release origin root (requires --trust-key)',
    '  --trust-key <abs-path>                      Ed25519 public key trusting --origin-root',
    '  --allow-behind-origin                       Permit binding even when origin is behind installed version',
    '  --exposure-addresses <abs-path>             JSON file with route exposure addresses',
    '  --runtime-owner-declaration <abs-path>      JSON file declaring runtime owner callers',
    '  --node-observation-declaration <abs-path>   JSON file naming who reads this node and the topic it announces releases on',
    '  --consumer-update-issuer-declaration <path> JSON file declaring consumer update issuer',
    '  --expected-authority <abs-path>             Updater authority receipt JSON (used by devkit update)',
    '  --cancellation-file <abs-path>              Cancellation signal file (used by devkit update)',
    '  --signing-identity <identity>               Developer ID signing identity for macOS app bundle',
    '  --force-bundle                              Rebuild and re-sign the macOS app bundle',
    '  --dev-build-hash <sha256>                   Install into a tree dev-delivery generation slot',
    '  --traffic-switch-asset <abs-path>           Signed traffic switch binary for this machine (used by devkit update)',
    '  --traffic-switch-sha256 <sha256>            Its digest in the signed SHA256SUMS (with --traffic-switch-asset)',
    '  --register-program                          Register the installed devkit command in ~/.config/stitchmux/programs and exit 0',
    '  -h, --help                                  Show this help and exit 0',
  ].join('\n');
}

const InstallOptionsSchema = z
  .strictObject({
    help: z.literal(true).optional(),
    targetRoot: NodeUpdateAbsolutePathSchema.optional(),
    homeDirectory: NodeUpdateAbsolutePathSchema.optional(),
    expectedAuthority: NodeUpdateAbsolutePathSchema.optional(),
    updateSourceDeclaration: NodeUpdateAbsolutePathSchema.optional(),
    githubReleases: z
      .string()
      .regex(GITHUB_REPOSITORY_PATTERN)
      .refine(
        (value) =>
          value.split('/').every((segment) => segment !== '.' && segment !== '..'),
        'github repository segments must not be "." or ".."',
      )
      .optional(),
    updatePublicKey: NodeUpdateAbsolutePathSchema.optional(),
    updateRootPublicKey: NodeUpdateAbsolutePathSchema.optional(),
    cancellationFile: NodeUpdateAbsolutePathSchema.optional(),
    trafficSwitchAsset: NodeUpdateAbsolutePathSchema.optional(),
    trafficSwitchSha256: Sha256HexSchema.optional(),
    profileMode: z.enum(['systemd', 'launchd']).optional(),
    /*
     * The same vocabulary the identity contract uses, checked here so the
     * refusal arrives before anything is written. The installer once accepted
     * an id with capitals against its own looser pattern and refused it several
     * steps later, deep inside identity assignment — the node could not be
     * upgraded, and the message arrived after the work.
     */
    nodeId: ReleaseNodeIdSchema.optional(),
    environment: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    /**
     * Bind this machine to a signed origin, both flags or neither.
     *
     * An origin without the key it is trusted by is not a binding, it is a path
     * — and a machine bound to a key it cannot read refuses to update at all,
     * which is worse than the unbound state it was trying to leave.
     */
    originRoot: absolutePath('origin root must be an absolute path').optional(),
    trustKey: absolutePath('trust key must be an absolute path').optional(),
    /** Bind even when the store offers less than the version being installed. */
    allowBehind: z.literal(true).optional(),
    /** Operator-authored caller and target grants to persist in the node profile. */
    runtimeOwnerDeclaration: absolutePath(
      'runtime owner declaration must be an absolute path',
    ).optional(),
    /** One file for every node of a fleet: the readers of the node and the topic of its releases. */
    nodeObservationDeclaration: absolutePath(
      'node observation declaration must be an absolute path',
    ).optional(),
    consumerUpdateIssuerDeclaration: NodeUpdateAbsolutePathSchema.optional(),
    /** Absolute path to a strict exposure-address object owned by the node operator. */
    exposureAddresses: absolutePath(
      'exposure addresses declaration must be an absolute path',
    ).optional(),
    /** Developer ID Application signing identity for `StitchDevKit Service.app` on macOS. */
    signingIdentity: z.string().optional(),
    /** Force rebuilding and re-signing `StitchDevKit Service.app` even when current. */
    forceBundle: z.literal(true).optional(),
    /** Dedicated `<version>-dev.<shortHash>` generation slot for tree dev delivery. */
    devBuildHash: Sha256HexSchema.optional(),
    /** Register the installed `devkit` command in `~/.config/stitchmux/programs`. */
    registerProgram: z.literal(true).optional(),
  })
  .superRefine((parsed, context) => {
    if ((parsed.originRoot === undefined) !== (parsed.trustKey === undefined)) {
      context.addIssue({
        code: 'custom',
        message: '--origin-root and --trust-key are given together or not at all',
      });
    }
    if (parsed.updatePublicKey !== undefined && parsed.githubReleases === undefined) {
      context.addIssue({
        code: 'custom',
        message: '--update-public-key requires --github-releases',
      });
    }
    if (parsed.updateRootPublicKey !== undefined && parsed.githubReleases === undefined) {
      context.addIssue({
        code: 'custom',
        message: '--update-root-public-key requires --github-releases',
      });
    }
    if (
      parsed.updatePublicKey !== undefined &&
      parsed.updateRootPublicKey !== undefined
    ) {
      context.addIssue({
        code: 'custom',
        message:
          '--update-public-key and --update-root-public-key are mutually exclusive',
      });
    }
    if (
      parsed.updateSourceDeclaration !== undefined &&
      (parsed.githubReleases !== undefined ||
        parsed.updatePublicKey !== undefined ||
        parsed.updateRootPublicKey !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          '--update-source-declaration cannot be combined with --github-releases, --update-public-key or --update-root-public-key',
      });
    }
  });

/**
 * The installer's arguments. A node runs the installer of the version it is moving to, called by
 * the updater of the version it is on, so the invocation an older updater makes is a contract:
 * `--target-root`, `--expected-authority`, `--cancellation-file`, `--home-directory`, and the
 * terminal `node-surface-install-terminal/v1` with exit 0, 130 or another code. A later
 * installer may accept more; it may not refuse these
 * (`a-new-installer-accepts-what-an-old-updater-sends.test.ts`).
 */
export function parseHostAppsInstallOptions(args: string[]) {
  const values: Record<string, string | true> = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === '--help' || flag === '-h') {
      values.help = true;
      continue;
    }
    if (flag === '--allow-behind-origin') {
      values.allowBehind = true;
      continue;
    }
    if (flag === '--force-bundle') {
      values.forceBundle = true;
      continue;
    }
    if (flag === '--register-program') {
      values.registerProgram = true;
      continue;
    }
    index += 1;
    const value = args[index];
    if (!flag || value === undefined)
      throw new Error('Usage: devkit apps-install [bounded options]');
    if (flag === '--profile') values.profileMode = value;
    else if (flag === '--target-root') values.targetRoot = value;
    else if (flag === '--home-directory') values.homeDirectory = value;
    else if (flag === '--expected-authority') values.expectedAuthority = value;
    else if (flag === '--update-source-declaration')
      values.updateSourceDeclaration = value;
    else if (flag === '--github-releases') values.githubReleases = value;
    else if (flag === '--update-public-key') values.updatePublicKey = value;
    else if (flag === '--update-root-public-key') values.updateRootPublicKey = value;
    else if (flag === '--cancellation-file') values.cancellationFile = value;
    else if (flag === '--node-id') values.nodeId = value;
    else if (flag === '--environment') values.environment = value;
    else if (flag === '--origin-root') values.originRoot = value;
    else if (flag === '--trust-key') values.trustKey = value;
    else if (flag === '--runtime-owner-declaration')
      values.runtimeOwnerDeclaration = value;
    else if (flag === '--node-observation-declaration')
      values.nodeObservationDeclaration = value;
    else if (flag === '--consumer-update-issuer-declaration')
      values.consumerUpdateIssuerDeclaration = value;
    else if (flag === '--exposure-addresses') values.exposureAddresses = value;
    else if (flag === '--signing-identity') values.signingIdentity = value;
    else if (flag === '--dev-build-hash') values.devBuildHash = value;
    else if (flag === '--traffic-switch-asset') values.trafficSwitchAsset = value;
    else if (flag === '--traffic-switch-sha256') values.trafficSwitchSha256 = value;
    else
      throw new Error(
        `Usage: devkit apps-install [bounded options] (unknown option: ${flag})`,
      );
  }
  return InstallOptionsSchema.parse(values);
}
