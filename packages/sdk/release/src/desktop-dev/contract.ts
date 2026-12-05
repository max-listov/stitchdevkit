import path from 'node:path';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import type { ProcessTableEntry } from './app-process.ts';
import { DesktopDevError } from './errors.ts';
import { singleInstanceSocketPath } from './single-instance.ts';
import { DEFAULT_DEV_APP_LOG_LEVEL, DEFAULT_NATIVE_LOG_ENV_VAR } from './stack-env.ts';

function singleSegmentName(label: string) {
  return z
    .string()
    .min(1, `${label} must be non-empty`)
    .refine(
      (value) =>
        value !== '.' &&
        value !== '..' &&
        !value.includes('/') &&
        !value.includes('\\') &&
        !value.includes('\0'),
      { message: `${label} must be a single path segment` },
    );
}

/** HTTP(S) URL schema rejecting non-HTTP protocols such as `file:` or `javascript:`. */
export function httpUrlSchema(label: string) {
  return z.url().refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === 'http:' || protocol === 'https:';
      } catch {
        // tolerates: malformed URL rejected by protocol check.
        return false;
      }
    },
    { message: `${label} must use http: or https:` },
  );
}

/** PM2 manager configuration for supervising the desktop-dev owner process. */
export const DesktopDevPm2ManagerSchema = z.strictObject({
  kind: z.literal('pm2'),
  name: z.string().min(1),
  configFile: absolutePath('manager.configFile must be absolute'),
  preservedEnvKeys: z.array(z.string().min(1)).optional(),
  dumpBackupSuffix: singleSegmentName('manager.dumpBackupSuffix').optional(),
});
export type DesktopDevPm2Manager = z.infer<typeof DesktopDevPm2ManagerSchema>;

/** launchd manager configuration for supervising the desktop-dev owner process. */
export const DesktopDevLaunchdManagerSchema = z.strictObject({
  kind: z.literal('launchd'),
  label: z.string().min(1),
  domain: z.string().min(1).optional(),
  plistPath: absolutePath('manager.plistPath must be absolute'),
});
export type DesktopDevLaunchdManager = z.infer<typeof DesktopDevLaunchdManagerSchema>;

/** Supported process managers for a desktop-dev stack owner. */
export const DesktopDevManagerSchema = z.discriminatedUnion('kind', [
  DesktopDevPm2ManagerSchema,
  DesktopDevLaunchdManagerSchema,
]);
export type DesktopDevManager = z.infer<typeof DesktopDevManagerSchema>;

/** Companion binary bundled beside the main desktop executable during thin `.app` staging. */
export const DesktopDevExtraBinarySchema = z.strictObject({
  sourcePath: absolutePath('extraBinary.sourcePath must be absolute'),
  bundleName: singleSegmentName('extraBinary.bundleName'),
  optional: z.boolean().optional(),
  entitlementsPath: absolutePath(
    'extraBinary.entitlementsPath must be absolute',
  ).optional(),
  hardenedRuntime: z.boolean().optional(),
});
export type DesktopDevExtraBinary = z.infer<typeof DesktopDevExtraBinarySchema>;

/** Sibling build variant (such as stage or production) checked for concurrent execution warnings. */
export const DesktopDevOtherVariantSchema = z.strictObject({
  productName: singleSegmentName('otherVariant.productName'),
  bundleId: singleSegmentName('otherVariant.bundleId'),
  executableName: singleSegmentName('otherVariant.executableName').optional(),
});
export type DesktopDevOtherVariant = z.infer<typeof DesktopDevOtherVariantSchema>;

/** Serializable data fields validated by `defineDesktopDevStack`. */
export const DesktopDevStackDataSchema = z.strictObject({
  repositoryRoot: absolutePath('repositoryRoot must be absolute'),
  logDirectory: absolutePath('logDirectory must be absolute'),
  appDataDirectory: absolutePath('appDataDirectory must be absolute'),
  logFileName: singleSegmentName('logFileName').optional(),
  groupFileName: singleSegmentName('groupFileName').optional(),
  nativeLogFifoName: singleSegmentName('nativeLogFifoName').optional(),
  eventsDirectory: absolutePath('eventsDirectory must be absolute').optional(),
  viteUrl: httpUrlSchema('viteUrl').optional(),
  viteUrlOverlayPath: absolutePath('viteUrlOverlayPath must be absolute').optional(),
  viteCommand: z.tuple([z.string().min(1)]).rest(z.string()),
  viteCwd: absolutePath('viteCwd must be absolute').optional(),
  appCommand: z.tuple([z.string().min(1)]).rest(z.string()),
  appCwd: absolutePath('appCwd must be absolute').optional(),
  bundleId: singleSegmentName('bundleId'),
  binaryName: singleSegmentName('binaryName'),
  productName: singleSegmentName('productName'),
  executableName: singleSegmentName('executableName').optional(),
  iconPath: absolutePath('iconPath must be absolute').optional(),
  plistMerge: absolutePath('plistMerge must be absolute').optional(),
  minimumSystemVersion: z.string().min(1).optional(),
  signingIdentity: z.string().min(1).optional(),
  entitlementsPath: absolutePath('entitlementsPath must be absolute').optional(),
  extraBinaries: z.array(DesktopDevExtraBinarySchema).optional(),
  otherVariants: z.array(DesktopDevOtherVariantSchema).optional(),
  nativeLogEnvVar: z.string().min(1).optional(),
  appLogLevel: z.string().min(1).optional(),
  cargoLockFiles: z
    .array(absolutePath('cargoLockFiles entry must be absolute'))
    .optional(),
  lockfiles: z.array(absolutePath('lockfiles entry must be absolute')).optional(),
  sealDirectory: absolutePath('restartGate.sealDirectory must be absolute'),
  manager: DesktopDevManagerSchema,
  singleInstanceSocketPath: absolutePath(
    'singleInstanceSocketPath must be absolute',
  ).optional(),
});
export type DesktopDevStackData = z.infer<typeof DesktopDevStackDataSchema>;

/** Matcher distinguishing the stack's own owner process from a recycled PID. */
export type OwnerCommandMatcher = RegExp | ((command: string) => boolean);

/** Pluggable restart-gate policy for preventing restarts while work is active. */
export interface DesktopDevRestartGateDeclaration {
  readonly sealDirectory: string;
  readonly activeWork?: () => readonly string[] | Promise<readonly string[]>;
}

/** Input declaration passed to `defineDesktopDevStack`. */
export interface DesktopDevStackInput {
  readonly repositoryRoot: string;
  readonly logDirectory: string;
  readonly appDataDirectory: string;
  readonly logFileName?: string;
  readonly groupFileName?: string;
  readonly nativeLogFifoName?: string;
  readonly eventsDirectory?: string;
  readonly viteUrl?: string | (() => string | null | Promise<string | null>);
  readonly viteUrlOverlayPath?: string;
  readonly viteCommand: readonly [string, ...string[]];
  readonly viteCwd?: string;
  readonly appCommand: readonly [string, ...string[]];
  readonly appCwd?: string;
  readonly bundleId: string;
  readonly binaryName: string;
  readonly productName: string;
  readonly executableName?: string;
  readonly iconPath?: string;
  readonly plistMerge?: string;
  readonly minimumSystemVersion?: string;
  readonly signingIdentity?: string;
  readonly entitlementsPath?: string;
  readonly extraBinaries?: readonly DesktopDevExtraBinary[];
  readonly otherVariants?: readonly DesktopDevOtherVariant[];
  readonly nativeLogEnvVar?: string;
  readonly appLogLevel?: string;
  readonly ownerCommandMatcher: OwnerCommandMatcher;
  readonly cargoLockFiles?: readonly string[];
  readonly lockfiles?: readonly string[];
  readonly restartGate: DesktopDevRestartGateDeclaration;
  readonly manager: DesktopDevManager;
  readonly runtimeProcessMatcher?: (row: ProcessTableEntry, appPid: number) => boolean;
  readonly singleInstanceSocketPath?: string;
  readonly inspectRuntime?: (appPid: number) => string | null | Promise<string | null>;
  readonly siblingApps?: () => readonly string[] | Promise<readonly string[]>;
}

/** Normalized, validated desktop-dev stack declaration consumed by all supervisor primitives. */
export interface DesktopDevStack {
  readonly repositoryRoot: string;
  readonly logDirectory: string;
  readonly appDataDirectory: string;
  readonly logFile: string;
  readonly groupFile: string;
  readonly nativeLogFifo: string;
  readonly eventsDirectory: string;
  readonly viteUrl: string | (() => string | null | Promise<string | null>) | undefined;
  readonly viteUrlOverlayPath: string | undefined;
  readonly viteCommand: readonly [string, ...string[]];
  readonly viteCwd: string;
  readonly appCommand: readonly [string, ...string[]];
  readonly appCwd: string;
  readonly bundleId: string;
  readonly binaryName: string;
  readonly productName: string;
  readonly executableName: string;
  readonly iconPath: string | undefined;
  readonly plistMerge: string | undefined;
  readonly minimumSystemVersion: string;
  readonly signingIdentity: string;
  readonly entitlementsPath: string | undefined;
  readonly extraBinaries: readonly DesktopDevExtraBinary[];
  readonly otherVariants: readonly DesktopDevOtherVariant[];
  readonly nativeLogEnvVar: string;
  readonly appLogLevel: string;
  readonly ownerCommandMatcher: OwnerCommandMatcher;
  readonly cargoLockFiles: readonly string[];
  readonly lockfiles: readonly string[];
  readonly restartGate: DesktopDevRestartGateDeclaration;
  readonly manager: DesktopDevManager;
  readonly runtimeProcessMatcher:
    | ((row: ProcessTableEntry, appPid: number) => boolean)
    | undefined;
  readonly singleInstanceSocketPath: string;
  readonly inspectRuntime:
    | ((appPid: number) => string | null | Promise<string | null>)
    | undefined;
  readonly siblingApps:
    | (() => readonly string[] | Promise<readonly string[]>)
    | undefined;
}

/** Validate and normalize a consumer-agnostic desktop-dev stack declaration. */
export function defineDesktopDevStack(input: DesktopDevStackInput): DesktopDevStack {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      'Desktop-dev stack declaration must be an object',
    );
  }
  if (
    !(input.ownerCommandMatcher instanceof RegExp) &&
    typeof input.ownerCommandMatcher !== 'function'
  ) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      'ownerCommandMatcher must be a RegExp or predicate function',
    );
  }
  if (
    input.viteUrl !== undefined &&
    typeof input.viteUrl !== 'string' &&
    typeof input.viteUrl !== 'function'
  ) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      'viteUrl must be an http(s) URL string or resolver function',
    );
  }
  if (
    typeof input.restartGate !== 'object' ||
    input.restartGate === null ||
    Array.isArray(input.restartGate)
  ) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      'restartGate must be an object with sealDirectory',
    );
  }
  if (
    input.restartGate.activeWork !== undefined &&
    typeof input.restartGate.activeWork !== 'function'
  ) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      'restartGate.activeWork must be a function',
    );
  }
  const parsed = DesktopDevStackDataSchema.safeParse({
    repositoryRoot: input.repositoryRoot,
    logDirectory: input.logDirectory,
    appDataDirectory: input.appDataDirectory,
    ...(input.logFileName === undefined ? {} : { logFileName: input.logFileName }),
    ...(input.groupFileName === undefined ? {} : { groupFileName: input.groupFileName }),
    ...(input.nativeLogFifoName === undefined
      ? {}
      : { nativeLogFifoName: input.nativeLogFifoName }),
    ...(input.eventsDirectory === undefined
      ? {}
      : { eventsDirectory: input.eventsDirectory }),
    ...(typeof input.viteUrl === 'string' ? { viteUrl: input.viteUrl } : {}),
    ...(input.viteUrlOverlayPath === undefined
      ? {}
      : { viteUrlOverlayPath: input.viteUrlOverlayPath }),
    viteCommand: Array.isArray(input.viteCommand)
      ? [...input.viteCommand]
      : input.viteCommand,
    ...(input.viteCwd === undefined ? {} : { viteCwd: input.viteCwd }),
    appCommand: Array.isArray(input.appCommand)
      ? [...input.appCommand]
      : input.appCommand,
    ...(input.appCwd === undefined ? {} : { appCwd: input.appCwd }),
    bundleId: input.bundleId,
    binaryName: input.binaryName,
    productName: input.productName,
    ...(input.executableName === undefined
      ? {}
      : { executableName: input.executableName }),
    ...(input.iconPath === undefined ? {} : { iconPath: input.iconPath }),
    ...(input.plistMerge === undefined ? {} : { plistMerge: input.plistMerge }),
    ...(input.minimumSystemVersion === undefined
      ? {}
      : { minimumSystemVersion: input.minimumSystemVersion }),
    ...(input.signingIdentity === undefined
      ? {}
      : { signingIdentity: input.signingIdentity }),
    ...(input.entitlementsPath === undefined
      ? {}
      : { entitlementsPath: input.entitlementsPath }),
    ...(input.extraBinaries === undefined
      ? {}
      : { extraBinaries: [...input.extraBinaries] }),
    ...(input.otherVariants === undefined
      ? {}
      : { otherVariants: [...input.otherVariants] }),
    ...(input.nativeLogEnvVar === undefined
      ? {}
      : { nativeLogEnvVar: input.nativeLogEnvVar }),
    ...(input.appLogLevel === undefined ? {} : { appLogLevel: input.appLogLevel }),
    ...(input.cargoLockFiles === undefined
      ? {}
      : { cargoLockFiles: [...input.cargoLockFiles] }),
    ...(input.lockfiles === undefined ? {} : { lockfiles: [...input.lockfiles] }),
    sealDirectory: input.restartGate.sealDirectory,
    manager: input.manager,
    ...(input.singleInstanceSocketPath === undefined
      ? {}
      : { singleInstanceSocketPath: input.singleInstanceSocketPath }),
  });
  if (!parsed.success) {
    throw new DesktopDevError(
      'DEV_STACK_CONFIG_INVALID',
      `Invalid desktop-dev stack declaration: ${z.prettifyError(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  const data = parsed.data;
  const logFileName = data.logFileName ?? 'desktop-dev.log';
  const groupFileName = data.groupFileName ?? 'desktop-dev-group.json';
  const nativeLogFifoName = data.nativeLogFifoName ?? 'desktop-dev-native.pipe';
  return Object.freeze({
    repositoryRoot: data.repositoryRoot,
    logDirectory: data.logDirectory,
    appDataDirectory: data.appDataDirectory,
    logFile: path.join(data.logDirectory, logFileName),
    groupFile: path.join(data.logDirectory, groupFileName),
    nativeLogFifo: path.join(data.logDirectory, nativeLogFifoName),
    eventsDirectory: data.eventsDirectory ?? path.join(data.logDirectory, 'events'),
    viteUrl: typeof input.viteUrl === 'function' ? input.viteUrl : data.viteUrl,
    viteUrlOverlayPath: data.viteUrlOverlayPath,
    viteCommand: data.viteCommand,
    viteCwd: data.viteCwd ?? data.repositoryRoot,
    appCommand: data.appCommand,
    appCwd: data.appCwd ?? data.repositoryRoot,
    bundleId: data.bundleId,
    binaryName: data.binaryName,
    productName: data.productName,
    executableName: data.executableName ?? data.productName,
    iconPath: data.iconPath,
    plistMerge: data.plistMerge,
    minimumSystemVersion: data.minimumSystemVersion ?? '14.0',
    signingIdentity: data.signingIdentity ?? '-',
    entitlementsPath: data.entitlementsPath,
    extraBinaries: data.extraBinaries ?? [],
    otherVariants: data.otherVariants ?? [],
    nativeLogEnvVar: data.nativeLogEnvVar ?? DEFAULT_NATIVE_LOG_ENV_VAR,
    appLogLevel: data.appLogLevel ?? DEFAULT_DEV_APP_LOG_LEVEL,
    ownerCommandMatcher: input.ownerCommandMatcher,
    cargoLockFiles: data.cargoLockFiles ?? [],
    lockfiles: data.lockfiles ?? [],
    restartGate: {
      sealDirectory: data.sealDirectory,
      ...(input.restartGate.activeWork === undefined
        ? {}
        : { activeWork: input.restartGate.activeWork }),
    },
    manager: data.manager,
    runtimeProcessMatcher: input.runtimeProcessMatcher,
    singleInstanceSocketPath:
      data.singleInstanceSocketPath ?? singleInstanceSocketPath(data.bundleId),
    inspectRuntime: input.inspectRuntime,
    siblingApps: input.siblingApps,
  });
}
