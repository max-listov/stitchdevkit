import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/index.ts';
import { SemanticVersionSchema } from '../../../src/semantic-version.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { LeadingAlnumIdentifierSchema } from '../contract/primitives.ts';

const EntitlementSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

/**
 * The identity every binary of the bundle is signed with. Only a Developer ID Application
 * certificate is accepted outside the App Store, and its common name carries the team, so the
 * team the verification demands is read from the identity rather than declared beside it.
 */
export const DeveloperIdentitySchema = z
  .string()
  .regex(
    /^Developer ID Application: .+ \([A-Z0-9]{10}\)$/,
    'a desktop release is signed with a Developer ID Application identity: "Developer ID Application: <name> (<TEAMID>)"',
  );

/** What a signed binary must and must not be granted, read back from its own signature. */
const EntitlementBoundarySchema = z.strictObject({
  /** The plist this binary is signed with. */
  entitlements: RelativePathSchema,
  /** Keys the signed binary must carry: a JIT runtime crashes under a hardened runtime without them. */
  required: z.array(EntitlementSchema).default([]),
  /** Keys it must not carry: a helper process does not get the application's keychain or identity. */
  forbidden: z.array(EntitlementSchema).default([]),
});

/**
 * A binary inside the bundle that is signed on its own, before the bundle: a compiled Bun
 * process, a helper. A bundle signature does not reliably apply entitlements to a nested
 * executable, so each is signed with its own boundary and verified against it.
 */
const NestedBinarySchema = EntitlementBoundarySchema.extend({
  /** Path inside the `.app`, such as `Contents/MacOS/desktop-runtime`. */
  path: RelativePathSchema.refine((value) => value.startsWith('Contents/'), {
    error:
      'a nested binary is named by its path inside the bundle, starting at Contents/',
  }),
});

/**
 * A host name that is this machine however it is written: by name, with or without the root dot,
 * as an IPv4 loopback or unspecified address (the URL parser has already turned `127.1` and
 * `2130706433` into dotted form), as their IPv6 forms, or as IPv4 mapped into IPv6.
 */
function pointsAtThisMachine(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
    return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host) || host === '0.0.0.0') return true;
  if (!host.startsWith('[')) return false;
  const address = host.slice(1, -1);
  if (address === '::1' || address === '::') return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (!mapped) return false;
  const high = Number.parseInt(mapped[1] ?? '', 16);
  const low = Number.parseInt(mapped[2] ?? '', 16);
  return high >> 8 === 127 || (high === 0 && low === 0);
}

/**
 * An update channel is a plain https origin the application reads its updates from. A build
 * that looks for updates on this machine or without TLS cannot be repaired by an update.
 */
const ChannelUrlSchema = z.url().superRefine((raw, context) => {
  /* What is not a URL at all is already refused by `z.url()`, by name; there is nothing to read from it. */
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.protocol !== 'https:')
    context.addIssue({ code: 'custom', message: `an update channel uses https: ${raw}` });
  if (pointsAtThisMachine(url.hostname))
    context.addIssue({
      code: 'custom',
      message: `an update channel does not point at this machine: ${raw}`,
    });
  if (url.search || url.hash || url.username || url.password)
    context.addIssue({
      code: 'custom',
      message: `an update channel is a plain origin and path: ${raw}`,
    });
});

export const DesktopReleaseDataSchema = z
  .strictObject({
    schema: z.literal('desktop-release/v1').default('desktop-release/v1'),
    /** Names the package file and the receipt; the application's own id, not a bundle id. */
    id: LeadingAlnumIdentifierSchema,
    /** The `.app` the build leaves, relative to the project root. */
    appBundle: RelativePathSchema.refine((value) => value.endsWith('.app'), {
      error: 'appBundle names the built .app directory',
    }),
    /** The bundle's main executable: `Contents/MacOS/<executable>`. */
    executable: z
      .string()
      .regex(/^[^/]+$/)
      .refine((value) => value !== '.' && value !== '..', {
        error: 'executable names a file, not a relative directory segment',
      }),
    /** The boundary of the main executable, which the bundle signature carries. */
    app: EntitlementBoundarySchema,
    nested: z.array(NestedBinarySchema).default([]),
    signing: z.strictObject({ identity: DeveloperIdentitySchema }),
    notarization: z.strictObject({
      /** The `notarytool store-credentials` profile in the releasing user's keychain. */
      keychainProfile: z.string().min(1),
    }),
    update: z.strictObject({
      platform: z.enum(['darwin-aarch64', 'darwin-x86_64']),
      /** The minisign private key, relative to the project root; it is never committed. */
      privateKeyFile: RelativePathSchema,
      /** The signer that writes `<package>.sig`; Tauri's by default. */
      signer: z
        .array(z.string().min(1))
        .min(1)
        .default(['bun', 'run', 'tauri', 'signer', 'sign']),
      /** Environment name to the origin its build reads updates from. */
      channels: z
        .record(LeadingAlnumIdentifierSchema, ChannelUrlSchema)
        .refine((channels) => Object.keys(channels).length > 0, {
          error: 'a desktop release declares at least one update channel',
        }),
    }),
  })
  .superRefine((value, context) => {
    const paths = value.nested.map((binary) => binary.path);
    for (const duplicate of new Set(paths.filter((p, i) => paths.indexOf(p) !== i)))
      context.addIssue({
        code: 'custom',
        path: ['nested'],
        message: `${duplicate} is declared twice`,
      });
    if (paths.includes(`Contents/MacOS/${value.executable}`))
      context.addIssue({
        code: 'custom',
        path: ['nested'],
        message: 'the main executable is signed with the bundle, not as a nested binary',
      });
  });
export type DesktopReleaseData = z.infer<typeof DesktopReleaseDataSchema>;

/** The build the project runs for one channel and version; DevKit signs what it leaves. */
export interface DesktopBuildRequest {
  version: string;
  channel: string;
  /** The update origin of that channel, which the build compiles into the application. */
  channelUrl: string;
}

export interface DesktopBuildCommand {
  argv: [string, ...string[]];
  /** Added to the releasing environment; signing variables are the project's own business. */
  environment?: Record<string, string>;
}

/** What the project's smoke is handed: the unpacked application, and a home of its own. */
export interface DesktopSmokeRequest {
  /** The `.app` unpacked from the update package, the way the updater unpacks it. */
  appPath: string;
  /** Its main executable, `Contents/MacOS/<executable>`. */
  executablePath: string;
  /** An empty home for this start; DevKit also sets it as `HOME`. */
  home: string;
}

export interface DesktopSmokeCommand {
  argv: [string, ...string[]];
  cwd?: string;
  environment?: Record<string, string>;
  /** How long the start may take before it is a refusal; five minutes by default. */
  timeoutMs?: number;
}

/** What a prepared update hands to the project's publisher. */
export interface PreparedDesktopUpdateDelivery {
  receipt: PreparedDesktopUpdate;
  packagePath: string;
}

export const PreparedDesktopUpdateSchema = z.strictObject({
  schema: z.literal('desktop-prepared-update/v2'),
  applicationId: LeadingAlnumIdentifierSchema,
  channel: LeadingAlnumIdentifierSchema,
  channelUrl: ChannelUrlSchema,
  version: SemanticVersionSchema,
  platform: z.enum(['darwin-aarch64', 'darwin-x86_64']),
  sourceSha: GitShaSchema,
  notes: z.string().min(1),
  packageFile: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/)
    .refine((value) => value !== '.' && value !== '..', {
      error: 'packageFile names a file, not a relative directory segment',
    }),
  sha256: Sha256HexSchema,
  totalBytes: z.number().int().positive(),
  /** The minisign signature Tauri's updater checks, bound to the version. */
  signature: z.string().min(1),
  notarized: z.boolean(),
  /** The unpacked package started under the offline profile, and how long the start took. */
  smoke: z.strictObject({
    offline: z.literal(true),
    durationMs: z.number().int().nonnegative(),
  }),
});
export type PreparedDesktopUpdate = z.infer<typeof PreparedDesktopUpdateSchema>;

export interface DesktopReleaseInput {
  release: z.input<typeof DesktopReleaseDataSchema>;
  build: (request: DesktopBuildRequest) => DesktopBuildCommand;
  /**
   * Starts the application unpacked from its update package and exits zero once it is up. DevKit
   * runs it under the offline `sandbox-exec` profile with an empty home, after the package
   * verifies and before the receipt exists; a release that does not start is not prepared.
   * Because macOS `sandbox-exec` refuses setuid binaries (for example `/bin/ps` fails with
   * `EPERM` / `Operation not permitted`), inspect child processes with non-setuid tools such as
   * `/usr/bin/pgrep`.
   */
  smoke: (request: DesktopSmokeRequest) => DesktopSmokeCommand;
  /**
   * Moves a channel to a prepared update. The channel is the project's server, so DevKit does
   * not write it: it hands over bytes it has re-hashed against the receipt. Absent means the
   * project publishes the prepared directory by its own means.
   */
  publish?: (delivery: PreparedDesktopUpdateDelivery) => Promise<void>;
}

export interface DesktopRelease {
  declaration: DesktopReleaseData;
  build: DesktopReleaseInput['build'];
  smoke: DesktopReleaseInput['smoke'];
  publish?: DesktopReleaseInput['publish'];
}

export function defineDesktopRelease(input: DesktopReleaseInput): DesktopRelease {
  return {
    declaration: DesktopReleaseDataSchema.parse(input.release),
    build: input.build,
    smoke: input.smoke,
    ...(input.publish ? { publish: input.publish } : {}),
  };
}

export function teamOf(identity: string): string {
  const team = /\(([A-Z0-9]{10})\)$/.exec(identity)?.[1];
  if (!team) throw new Error(`desktop-release-identity-unreadable: ${identity}`);
  return team;
}

export function semanticVersion(value: string): string {
  return SemanticVersionSchema.parse(value);
}
