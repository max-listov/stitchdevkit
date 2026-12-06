#!/usr/bin/env -S bun --no-env-file
import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ConsumerUpdateIssuerProfileSchema } from '../consumer-update/issuer-contract.ts';
import { withDiagnosticCommandOutput } from '../engine/command-output.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import {
  NodeUpdateCancelled,
  NodeUpdateCancelledInstallSchema,
  watchNodeUpdateCancellation,
} from '../node/update/cancellation.ts';
import {
  NodeUpdateAbsolutePathSchema,
  NodeUpdateAuthoritySchema,
  NodeUpdateSourceSchema,
} from '../node/update/contract.ts';
import {
  candidateProofFailed,
  INSTALL_FAILURE_CODE_LINE,
  installFailureCodeOf,
  NodeUpdateFailedInstallSchema,
} from '../node/update/install-terminal.ts';
import { normalizeGithubRepository } from '../node/update/source-github-releases.ts';
import { RuntimeOwnerServiceSchema } from '../runtime/owner/owner-declaration.ts';
import { installHostApps } from './install.ts';
import { type Pm2ManagerScope, Pm2ManagerScopeSchema } from './pm2/scope.ts';
import { RouteExposureAddressesSchema } from './profile.ts';

/** Maximum POSIX `uid_t` value (`2^32 - 2`, excluding `-1`). */
const MAX_POSIX_UID = 4_294_967_294;
const MAX_KEY_FILE_BYTES = 64 * 1024;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const STRICT_NON_NEGATIVE_INT = /^(?:0|[1-9][0-9]*)$/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const ObservedPm2ScopeArgSchema = z.strictObject({
  managerScope: absolutePath('PM2_HOME must be absolute'),
  osUid: z.number().int().nonnegative().max(MAX_POSIX_UID).optional(),
});

type ObservedPm2ScopeArg = z.infer<typeof ObservedPm2ScopeArgSchema>;

function parseObservedPm2ScopeArg(raw: string): ObservedPm2ScopeArg {
  if (raw.length === 0 || hasControlCharacter(raw)) {
    throw new Error(
      `Usage: devkit-apps-install: invalid --observed-pm2-scope '${raw}' (expected <abs-pm2-home>[:<uid>])`,
    );
  }
  const lastColon = raw.lastIndexOf(':');
  const lastSlash = raw.lastIndexOf('/');
  let managerScope = raw;
  let osUid: number | undefined;
  if (lastColon > lastSlash) {
    managerScope = raw.slice(0, lastColon);
    const uidText = raw.slice(lastColon + 1);
    if (!STRICT_NON_NEGATIVE_INT.test(uidText)) {
      throw new Error(
        `Usage: devkit-apps-install: invalid uid in --observed-pm2-scope '${raw}' (expected non-negative integer)`,
      );
    }
    const parsedUid = Number.parseInt(uidText, 10);
    if (!Number.isSafeInteger(parsedUid) || parsedUid > MAX_POSIX_UID) {
      throw new Error(
        `Usage: devkit-apps-install: uid out of range in --observed-pm2-scope '${raw}'`,
      );
    }
    osUid = parsedUid;
  }
  if (!managerScope.startsWith('/')) {
    throw new Error(
      `Usage: devkit-apps-install: --observed-pm2-scope path must be absolute: '${raw}'`,
    );
  }
  return ObservedPm2ScopeArgSchema.parse({
    managerScope,
    ...(osUid === undefined ? {} : { osUid }),
  });
}

async function assertReadableEd25519PublicKeyFile(
  filePath: string,
  flag: string,
): Promise<void> {
  let pem: string;
  try {
    pem = await readBoundedRegularFile(filePath, MAX_KEY_FILE_BYTES);
  } catch (cause) {
    throw new Error(`devkit-apps-install: ${flag} cannot be read: ${filePath}`, {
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
      `devkit-apps-install: ${flag} is not a valid Ed25519 public key PEM: ${filePath}`,
      { cause },
    );
  }
}

/** Human-readable CLI help printed on `--help` / `-h`. */
export function formatHostAppsInstallUsage(): string {
  return [
    'Usage: devkit-apps-install [options]',
    '',
    'Install or update the StitchDevKit host apps node surface and profile.',
    '',
    'Options:',
    '  --node-id <id>                              Stable node identity (lowercase DNS-style slug)',
    '  --environment <env>                         Node environment (e.g. production, development)',
    '  --profile <systemd|pm2>                     Primary supervisor mode for this node',
    '  --adapters <list>                           Comma-separated adapters (systemd, pm2)',
    '  --pm2-command <abs-path>                    Absolute path to the node PM2 binary',
    '  --observed-pm2-scope <abs-path[:uid]>       PM2_HOME scope to observe (repeatable, max 8; uid defaults to invoking uid)',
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
    '  --consumer-update-issuer-declaration <path> JSON file declaring consumer update issuer',
    '  --expected-authority <abs-path>             Updater authority receipt JSON (used by devkit update)',
    '  --cancellation-file <abs-path>              Cancellation signal file (used by devkit update)',
    '  --signing-identity <identity>               Developer ID signing identity for macOS app bundle',
    '  --force-bundle                              Rebuild and re-sign the macOS app bundle',
    '  --dev-build-hash <sha256>                   Install into a tree dev-delivery generation slot',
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
    profileMode: z.enum(['systemd', 'pm2']).optional(),
    /** Comma-separated; what this node may observe beside what it supervises. */
    adapters: z
      .string()
      .transform((value) => value.split(',').map((entry) => entry.trim()))
      .pipe(z.array(z.enum(['systemd', 'pm2'])).min(1))
      .optional(),
    /** Absolute path to this node's PM2, when a bare name would not find it. */
    pm2Command: absolutePath('pm2 command must be an absolute path').optional(),
    /** Explicit PM2 daemon homes to record in `observedScopes.pm2`. */
    observedPm2Scopes: z.array(ObservedPm2ScopeArgSchema).min(1).max(8).optional(),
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
    consumerUpdateIssuerDeclaration: NodeUpdateAbsolutePathSchema.optional(),
    /** Absolute path to a strict exposure-address object owned by the node operator. */
    exposureAddresses: absolutePath(
      'exposure addresses declaration must be an absolute path',
    ).optional(),
    /** Developer ID Application signing identity for `StitchDevKit.app` on macOS. */
    signingIdentity: z.string().optional(),
    /** Force rebuilding and re-signing `StitchDevKit.app` even when current. */
    forceBundle: z.literal(true).optional(),
    /** Dedicated `<version>-dev.<shortHash>` generation slot for tree dev delivery. */
    devBuildHash: Sha256HexSchema.optional(),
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
    if (parsed.observedPm2Scopes !== undefined) {
      const seen = new Set<string>();
      for (const entry of parsed.observedPm2Scopes) {
        const normalized = path.posix.resolve(entry.managerScope);
        if (seen.has(normalized)) {
          context.addIssue({
            code: 'custom',
            path: ['observedPm2Scopes'],
            message: `duplicate --observed-pm2-scope managerScope: ${entry.managerScope}`,
          });
        }
        seen.add(normalized);
      }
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
  const values: Record<string, string | true | ObservedPm2ScopeArg[]> = {};
  const observedPm2Scopes: ObservedPm2ScopeArg[] = [];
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
    index += 1;
    const value = args[index];
    if (!flag || value === undefined)
      throw new Error('Usage: devkit-apps-install [bounded options]');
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
    else if (flag === '--adapters') values.adapters = value;
    else if (flag === '--pm2-command') values.pm2Command = value;
    else if (flag === '--observed-pm2-scope')
      observedPm2Scopes.push(parseObservedPm2ScopeArg(value));
    else if (flag === '--origin-root') values.originRoot = value;
    else if (flag === '--trust-key') values.trustKey = value;
    else if (flag === '--runtime-owner-declaration')
      values.runtimeOwnerDeclaration = value;
    else if (flag === '--consumer-update-issuer-declaration')
      values.consumerUpdateIssuerDeclaration = value;
    else if (flag === '--exposure-addresses') values.exposureAddresses = value;
    else if (flag === '--signing-identity') values.signingIdentity = value;
    else if (flag === '--dev-build-hash') values.devBuildHash = value;
    else
      throw new Error(
        `Usage: devkit-apps-install [bounded options] (unknown option: ${flag})`,
      );
  }
  if (observedPm2Scopes.length > 0) values.observedPm2Scopes = observedPm2Scopes;
  return InstallOptionsSchema.parse(values);
}

export async function runHostAppsInstallCli(input: {
  args: string[];
  uid?: number;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  packageRoot?: string;
  install?: typeof installHostApps;
  write?: (value: string) => void;
}): Promise<number> {
  const platform = input.platform ?? process.platform;
  const parsed = parseHostAppsInstallOptions(input.args);
  if (parsed.help) {
    (input.write ?? console.log)(formatHostAppsInstallUsage());
    return 0;
  }
  const effectiveUid = input.uid ?? process.getuid?.();
  if (platform !== 'darwin' && effectiveUid !== 0) {
    throw new Error('devkit-apps-install requires the host root privilege boundary');
  }
  const expectedAuthority = parsed.expectedAuthority
    ? NodeUpdateAuthoritySchema.parse(
        JSON.parse(await readFile(parsed.expectedAuthority, 'utf8')),
      )
    : undefined;
  let surfaceUpdateSource: z.infer<typeof NodeUpdateSourceSchema> | undefined;
  if (parsed.updateSourceDeclaration) {
    surfaceUpdateSource = NodeUpdateSourceSchema.parse(
      JSON.parse(await readFile(parsed.updateSourceDeclaration, 'utf8')),
    );
  } else if (parsed.githubReleases) {
    if (parsed.updatePublicKey) {
      await assertReadableEd25519PublicKeyFile(
        parsed.updatePublicKey,
        '--update-public-key',
      );
    }
    if (parsed.updateRootPublicKey) {
      await assertReadableEd25519PublicKeyFile(
        parsed.updateRootPublicKey,
        '--update-root-public-key',
      );
    }
    surfaceUpdateSource = NodeUpdateSourceSchema.parse({
      kind: 'github-releases',
      repository: normalizeGithubRepository(parsed.githubReleases),
      ...(parsed.updatePublicKey ? { publicKeyFile: parsed.updatePublicKey } : {}),
      ...(parsed.updateRootPublicKey
        ? { rootPublicKeyFile: parsed.updateRootPublicKey }
        : {}),
    });
  }
  const observedPm2Scopes: readonly Pm2ManagerScope[] | undefined =
    parsed.observedPm2Scopes === undefined
      ? undefined
      : parsed.observedPm2Scopes.map((entry) => {
          const resolvedUid = entry.osUid ?? effectiveUid;
          if (resolvedUid === undefined) {
            throw new Error(
              `devkit-apps-install: cannot infer osUid for --observed-pm2-scope ${entry.managerScope}; pass ${entry.managerScope}:<uid>`,
            );
          }
          return Pm2ManagerScopeSchema.parse({
            managerScope: entry.managerScope,
            osUid: resolvedUid,
          });
        });
  const runtimeOwnerService = parsed.runtimeOwnerDeclaration
    ? RuntimeOwnerServiceSchema.parse(
        JSON.parse(await readFile(parsed.runtimeOwnerDeclaration, 'utf8')),
      )
    : undefined;
  const exposureAddresses = parsed.exposureAddresses
    ? RouteExposureAddressesSchema.parse(
        JSON.parse(await readFile(parsed.exposureAddresses, 'utf8')),
      )
    : undefined;
  const consumerUpdateIssuer = parsed.consumerUpdateIssuerDeclaration
    ? ConsumerUpdateIssuerProfileSchema.parse(
        JSON.parse(await readFile(parsed.consumerUpdateIssuerDeclaration, 'utf8')),
      )
    : undefined;
  const cancellation = parsed.cancellationFile
    ? await watchNodeUpdateCancellation(parsed.cancellationFile)
    : null;
  let switched = false;
  try {
    const receipt = await withDiagnosticCommandOutput(() =>
      (input.install ?? installHostApps)({
        packageRoot: input.packageRoot ?? devkitPackageRoot,
        platform,
        ...((parsed.homeDirectory ?? input.homeDirectory)
          ? { homeDirectory: parsed.homeDirectory ?? input.homeDirectory }
          : {}),
        ...(parsed.targetRoot ? { targetRoot: parsed.targetRoot } : {}),
        ...(expectedAuthority ? { expectedAuthority } : {}),
        ...(surfaceUpdateSource ? { surfaceUpdateSource } : {}),
        ...(cancellation ? { signal: cancellation.signal } : {}),
        onSwitch() {
          switched = true;
        },
        ...(parsed.profileMode ? { profileMode: parsed.profileMode } : {}),
        ...(parsed.adapters ? { adapters: parsed.adapters } : {}),
        ...(parsed.pm2Command ? { pm2Command: parsed.pm2Command } : {}),
        ...(observedPm2Scopes ? { observedPm2Scopes } : {}),
        ...(parsed.nodeId ? { nodeId: parsed.nodeId } : {}),
        ...(parsed.environment ? { environment: parsed.environment } : {}),
        ...(runtimeOwnerService ? { runtimeOwnerService } : {}),
        ...(consumerUpdateIssuer ? { consumerUpdateIssuer } : {}),
        ...(exposureAddresses ? { exposureAddresses } : {}),
        ...(parsed.signingIdentity !== undefined
          ? { signingIdentity: parsed.signingIdentity }
          : {}),
        ...(parsed.forceBundle ? { forceBundle: true } : {}),
        ...(parsed.devBuildHash ? { devBuildHash: parsed.devBuildHash } : {}),
        ...(parsed.originRoot && parsed.trustKey
          ? {
              originBinding: {
                originRoot: parsed.originRoot,
                publicKeyPath: parsed.trustKey,
                ...(parsed.allowBehind ? { allowBehind: true } : {}),
              },
            }
          : {}),
      }),
    );
    (input.write ?? console.log)(JSON.stringify(receipt));
    return 0;
  } catch (error) {
    if (cancellation?.signal.aborted && !switched) throw new NodeUpdateCancelled(error);
    throw error;
  } finally {
    cancellation?.dispose();
  }
}

/** One terminal DTO on stdout; manager/build/recovery diagnostics stay on stderr. */
export async function runHostAppsInstallProtocol(
  input: Parameters<typeof runHostAppsInstallCli>[0],
): Promise<number> {
  const write = input.write ?? console.log;
  try {
    return await runHostAppsInstallCli(input);
  } catch (error) {
    if (error instanceof NodeUpdateCancelled) {
      write(
        JSON.stringify(
          NodeUpdateCancelledInstallSchema.parse({
            schema: 'node-surface-install-terminal/v1',
            status: 'cancelled',
            phase: 'pre-switch',
          }),
        ),
      );
      return 130;
    }
    write(
      JSON.stringify(
        NodeUpdateFailedInstallSchema.parse({
          schema: 'node-surface-install-terminal/v1',
          status: 'failed',
          selfVerification: candidateProofFailed(error) ? 'failed' : 'not-run',
        }),
      ),
    );
    console.error(error);
    /* Last, after everything the failure and the commands under it printed. */
    const code = installFailureCodeOf(error);
    if (code !== undefined) console.error(`${INSTALL_FAILURE_CODE_LINE}${code}`);
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await runHostAppsInstallProtocol({ args: Bun.argv.slice(2) });
