#!/usr/bin/env -S bun --no-env-file
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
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
import { RuntimeOwnerServiceSchema } from '../runtime/owner/owner-declaration.ts';
import { installHostApps } from './install.ts';
import { RouteExposureAddressesSchema } from './profile.ts';

const InstallOptionsSchema = z
  .strictObject({
    targetRoot: NodeUpdateAbsolutePathSchema.optional(),
    homeDirectory: NodeUpdateAbsolutePathSchema.optional(),
    expectedAuthority: NodeUpdateAbsolutePathSchema.optional(),
    updateSourceDeclaration: NodeUpdateAbsolutePathSchema.optional(),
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
  .refine(
    (parsed) => (parsed.originRoot === undefined) === (parsed.trustKey === undefined),
    { error: '--origin-root and --trust-key are given together or not at all' },
  );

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
    else if (flag === '--cancellation-file') values.cancellationFile = value;
    else if (flag === '--node-id') values.nodeId = value;
    else if (flag === '--environment') values.environment = value;
    else if (flag === '--adapters') values.adapters = value;
    else if (flag === '--pm2-command') values.pm2Command = value;
    else if (flag === '--origin-root') values.originRoot = value;
    else if (flag === '--trust-key') values.trustKey = value;
    else if (flag === '--runtime-owner-declaration')
      values.runtimeOwnerDeclaration = value;
    else if (flag === '--consumer-update-issuer-declaration')
      values.consumerUpdateIssuerDeclaration = value;
    else if (flag === '--exposure-addresses') values.exposureAddresses = value;
    else if (flag === '--signing-identity') values.signingIdentity = value;
    else if (flag === '--dev-build-hash') values.devBuildHash = value;
    else throw new Error(`Unknown apps installer option: ${flag}`);
  }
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
  const expectedAuthority = parsed.expectedAuthority
    ? NodeUpdateAuthoritySchema.parse(
        JSON.parse(await readFile(parsed.expectedAuthority, 'utf8')),
      )
    : undefined;
  const surfaceUpdateSource = parsed.updateSourceDeclaration
    ? NodeUpdateSourceSchema.parse(
        JSON.parse(await readFile(parsed.updateSourceDeclaration, 'utf8')),
      )
    : undefined;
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
  if (platform !== 'darwin' && (input.uid ?? process.getuid?.()) !== 0) {
    throw new Error('devkit-apps-install requires the host root privilege boundary');
  }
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
