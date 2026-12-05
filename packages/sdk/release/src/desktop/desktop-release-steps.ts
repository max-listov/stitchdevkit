import path from 'node:path';
import { z } from 'zod';
import {
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandEnvironment,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from '../../../src/command.ts';
import { parseCodeSignature } from '../runtime/driver/macos-third-party.ts';
import { type DesktopReleaseData, teamOf } from './desktop-release-declaration.ts';
import { isPlistEntitlementGranted, parsePlistDict } from './plist.ts';

/** One external command of a desktop release, named so a refusal says which step failed. */
export interface DesktopStep {
  name: string;
  argv: [string, ...string[]];
  timeoutMs: number;
  cwd?: string;
  /** Added to the releasing environment. */
  environment?: Record<string, string>;
  /** Names removed from the releasing environment before the command starts. */
  withoutEnvironment?: readonly string[];
  /**
   * `'capture'` (default) captures bounded stdout/stderr for steps whose output is parsed;
   * `'tail'` streams arbitrary volume and retains the trailing bytes so verbose builds do not abort.
   */
  output?: 'capture' | 'tail';
}

export interface DesktopStepResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type DesktopStepRunner = (step: DesktopStep) => Promise<DesktopStepResult>;

export interface DesktopReleaseHost {
  run: DesktopStepRunner;
  /** The platform the release runs on; only macOS signs, notarizes and runs `sandbox-exec`. */
  platform: NodeJS.Platform;
}

export const defaultDesktopReleaseHost = (): DesktopReleaseHost => ({
  run: runDesktopStep,
  platform: process.platform,
});

const STEP_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
const BUILD_TAIL_MAX_BYTES = 256 * 1024;
const MINUTE = 60_000;
/** Apple's notary service answers in minutes and sometimes in most of an hour. */
export const NOTARIZATION_TIMEOUT_MS = 60 * MINUTE;
const LOCAL_TIMEOUT_MS = 10 * MINUTE;

function createTailBuffer(maxBytes: number) {
  let chunks: Uint8Array[] = [];
  let total = 0;
  return {
    push(bytes: Uint8Array): void {
      if (bytes.byteLength === 0) return;
      if (bytes.byteLength >= maxBytes) {
        chunks = [bytes.slice(bytes.byteLength - maxBytes)];
        total = maxBytes;
        return;
      }
      chunks.push(bytes.slice());
      total += bytes.byteLength;
      while (total > maxBytes && chunks.length > 0) {
        const first = chunks[0];
        if (!first) break;
        const overflow = total - maxBytes;
        if (first.byteLength <= overflow) {
          chunks.shift();
          total -= first.byteLength;
        } else {
          chunks[0] = first.subarray(overflow);
          total -= overflow;
        }
      }
    },
    text(): string {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder('utf-8', { fatal: false }).decode(merged);
    },
  };
}

/** Build the declared environment for a desktop step: ambient minus inspector and excluded keys, plus explicit additions. */
export function desktopStepEnvironment(
  step: Pick<DesktopStep, 'environment' | 'withoutEnvironment'>,
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): CommandEnvironment {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(ambient))
    if (
      value !== undefined &&
      !Object.hasOwn(BUN_INSPECTOR_STRIPPED_ENVIRONMENT, name) &&
      !step.withoutEnvironment?.includes(name)
    )
      environment[name] = value;
  return { declared: { ...environment, ...step.environment } };
}

/** The releasing user's environment, as the build and the Apple tools expect it. */
export const runDesktopStep: DesktopStepRunner = async (step) => {
  const environment = desktopStepEnvironment(step);
  if (step.output === 'tail') {
    const stdout = createTailBuffer(BUILD_TAIL_MAX_BYTES);
    const stderr = createTailBuffer(BUILD_TAIL_MAX_BYTES);
    const outcome = await runFiniteCommand({
      argv: step.argv,
      ...(step.cwd ? { cwd: step.cwd } : {}),
      environment,
      descendants: 'terminate-after-leader',
      output: {
        stream: (bytes, channel) => {
          if (channel === 'stdout') stdout.push(bytes);
          else stderr.push(bytes);
        },
      },
      timeoutMs: step.timeoutMs,
    });
    return {
      exitCode: outcome.exitCode ?? -1,
      stdout: stdout.text(),
      stderr: stderr.text(),
    };
  }
  const outcome = await runFiniteCommand({
    argv: step.argv,
    ...(step.cwd ? { cwd: step.cwd } : {}),
    environment,
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: STEP_OUTPUT_MAX_BYTES } },
    timeoutMs: step.timeoutMs,
  });
  const decoder = new TextDecoder();
  return {
    exitCode: outcome.exitCode ?? -1,
    stdout: decoder.decode(outcome.stdout),
    stderr: decoder.decode(outcome.stderr),
  };
};

/** Runs a step and returns its combined output; a non-zero exit is a refusal naming the step. */
export async function requireStep(
  run: DesktopStepRunner,
  step: DesktopStep,
): Promise<DesktopStepResult> {
  const result = await run(step);
  if (result.exitCode !== 0)
    throw new Error(
      `desktop-release-step-failed: ${step.name} (${step.argv.join(' ')}) exited ${result.exitCode}\n${result.stdout}${result.stderr}`.trimEnd(),
    );
  return result;
}

/**
 * Nested binaries are signed before the bundle and the deepest first: signing a container seals
 * what is inside it, so a binary signed after its container breaks the container's signature.
 */
export function signingSteps(
  release: DesktopReleaseData,
  appPath: string,
  projectRoot: string,
): DesktopStep[] {
  const identity = release.signing.identity;
  const sign = (name: string, target: string, entitlements: string): DesktopStep => ({
    name,
    argv: [
      'codesign',
      '--force',
      '--timestamp',
      '--options',
      'runtime',
      '--entitlements',
      path.join(projectRoot, entitlements),
      '--sign',
      identity,
      target,
    ],
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  const nested = [...release.nested].sort(
    (left, right) => right.path.split('/').length - left.path.split('/').length,
  );
  return [
    ...nested.map((binary) =>
      sign(`sign ${binary.path}`, path.join(appPath, binary.path), binary.entitlements),
    ),
    sign('sign bundle', appPath, release.app.entitlements),
  ];
}

/** The bundle goes to Apple as a zip of itself; the ticket is stapled into the bundle after. */
export function notarizationSteps(input: {
  appPath: string;
  archive: string;
  keychainProfile: string;
}): { archive: DesktopStep; submit: DesktopStep; staple: DesktopStep } {
  return {
    archive: {
      name: 'notarization archive',
      argv: ['ditto', '-c', '-k', '--keepParent', input.appPath, input.archive],
      timeoutMs: LOCAL_TIMEOUT_MS,
    },
    submit: {
      name: 'notarize',
      argv: [
        'xcrun',
        'notarytool',
        'submit',
        input.archive,
        '--keychain-profile',
        input.keychainProfile,
        '--wait',
        '--output-format',
        'json',
      ],
      timeoutMs: NOTARIZATION_TIMEOUT_MS,
    },
    staple: {
      name: 'staple',
      argv: ['xcrun', 'stapler', 'staple', input.appPath],
      timeoutMs: LOCAL_TIMEOUT_MS,
    },
  };
}

/** The part of notarytool's JSON answer the verdict reads. */
const NotarySubmissionSchema = z.object({ status: z.unknown(), id: z.unknown() });

/**
 * `notarytool submit --wait` exits zero for a submission Apple rejected: the status is the verdict,
 * and a rejected bundle stapled nothing that Gatekeeper would accept.
 */
export function judgeNotarization(stdout: string): { id: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(
      `desktop-release-notarization-unreadable: notarytool answered ${stdout.trim()}`,
    );
  }
  const record = NotarySubmissionSchema.parse(parsed ?? {});
  if (record.status !== 'Accepted')
    throw new Error(
      `desktop-release-notarization-rejected: Apple answered ${String(record.status)} for submission ${String(record.id)}; xcrun notarytool log ${String(record.id)} names the reason`,
    );
  return { id: String(record.id) };
}

/** Every binary the release signs, with the boundary its signature must show. */
function signedBinaries(release: DesktopReleaseData, appPath: string) {
  return [
    {
      label: 'main executable',
      file: path.join(appPath, 'Contents/MacOS', release.executable),
      required: release.app.required,
      forbidden: release.app.forbidden,
    },
    ...release.nested.map((binary) => ({
      label: binary.path,
      file: path.join(appPath, binary.path),
      required: binary.required,
      forbidden: binary.forbidden,
    })),
  ];
}

const readSignature = (file: string): DesktopStep => ({
  name: `signature of ${path.basename(file)}`,
  argv: ['codesign', '-dv', '--verbose=4', file],
  timeoutMs: LOCAL_TIMEOUT_MS,
});

/** The identity, the team and the hardened runtime of one signature (`codesign -dv` on stderr). */
export function judgeSignature(input: {
  label: string;
  display: string;
  identity: string;
}): void {
  const signature = parseCodeSignature(input.display);
  const team = teamOf(input.identity);
  const authority = /^Authority=(.+)$/m.exec(input.display)?.[1]?.trim();
  if (!signature || authority !== input.identity || signature.teamId !== team)
    throw new Error(
      `desktop-release-signature-foreign: ${input.label} is signed by ${authority ?? 'nobody'}, not ${input.identity}`,
    );
  if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/m.test(input.display))
    throw new Error(
      `desktop-release-hardened-runtime-missing: ${input.label} is signed without the hardened runtime, which notarization requires`,
    );
}

/** The entitlements a signature carries, judged against the declared boundary. */
export function judgeEntitlements(input: {
  label: string;
  plist: string;
  required: readonly string[];
  forbidden: readonly string[];
}): void {
  let entries: ReturnType<typeof parsePlistDict>;
  try {
    entries = parsePlistDict(input.plist);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `desktop-release-entitlements-invalid: ${input.label} entitlements plist is invalid (${reason})`,
      { cause },
    );
  }
  const grantedKey = (key: string) => isPlistEntitlementGranted(entries.get(key));
  const missing = input.required.filter((key) => !grantedKey(key));
  const granted = input.forbidden.filter((key) => grantedKey(key));
  if (missing.length > 0)
    throw new Error(
      `desktop-release-entitlement-missing: ${input.label} is signed without ${missing.join(', ')}`,
    );
  if (granted.length > 0)
    throw new Error(
      `desktop-release-entitlement-forbidden: ${input.label} is signed with ${granted.join(', ')}`,
    );
}

/**
 * Verifies the bundle as a person's Mac will: the whole signature, Info.plist executable,
 * every declared binary's identity, hardened runtime and entitlements, and, for a notarized
 * release, the stapled ticket and Gatekeeper naming a notarized Developer ID. Gatekeeper exits
 * zero for more than one kind of acceptance, so its text is the evidence.
 */
export async function verifyDesktopBundle(input: {
  release: DesktopReleaseData;
  appPath: string;
  notarized: boolean;
  run: DesktopStepRunner;
}): Promise<void> {
  const { release, appPath, run } = input;
  const bundleExecutable = (
    await requireStep(run, bundleExecutableStep(appPath))
  ).stdout.trim();
  if (bundleExecutable !== release.executable)
    throw new Error(
      `desktop-release-executable-mismatch: declaration names ${release.executable}, Info.plist CFBundleExecutable says ${bundleExecutable}`,
    );
  await requireStep(run, {
    name: 'bundle signature',
    argv: ['codesign', '--verify', '--deep', '--strict', '--verbose=2', appPath],
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  judgeSignature({
    label: 'bundle',
    display: (await requireStep(run, readSignature(appPath))).stderr,
    identity: release.signing.identity,
  });
  for (const binary of signedBinaries(release, appPath)) {
    if (binary.label !== 'main executable')
      judgeSignature({
        label: binary.label,
        display: (await requireStep(run, readSignature(binary.file))).stderr,
        identity: release.signing.identity,
      });
    const entitlements = await requireStep(run, {
      name: `entitlements of ${binary.label}`,
      argv: ['codesign', '-d', '--entitlements', '-', '--xml', binary.file],
      timeoutMs: LOCAL_TIMEOUT_MS,
    });
    judgeEntitlements({
      label: binary.label,
      plist: entitlements.stdout,
      required: binary.required,
      forbidden: binary.forbidden,
    });
  }
  if (!input.notarized) return;
  await requireStep(run, {
    name: 'stapled ticket',
    argv: ['xcrun', 'stapler', 'validate', appPath],
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  const assessment = await requireStep(run, {
    name: 'gatekeeper',
    argv: ['spctl', '--assess', '-vv', '--type', 'execute', appPath],
    timeoutMs: LOCAL_TIMEOUT_MS,
  });
  if (
    !`${assessment.stdout}${assessment.stderr}`.includes('source=Notarized Developer ID')
  )
    throw new Error(
      `desktop-release-gatekeeper-unnotarized: Gatekeeper accepted ${appPath} without naming a notarized Developer ID:\n${assessment.stdout}${assessment.stderr}`.trimEnd(),
    );
}

/**
 * The update package carries no extended attributes and no `._` files: macOS tar adds them
 * otherwise, and an extra file inside a bundle after unpacking breaks its signature.
 */
export function packStep(appPath: string, packagePath: string): DesktopStep {
  return {
    name: 'update package',
    argv: [
      TAR_EXECUTABLE,
      '--no-mac-metadata',
      '--no-xattrs',
      '-czf',
      packagePath,
      '-C',
      path.dirname(appPath),
      path.basename(appPath),
    ],
    /* The archiver's compressor is found on the system path too, whatever the releasing user's PATH holds. */
    environment: { ...TAR_ENVIRONMENT, COPYFILE_DISABLE: '1' },
    timeoutMs: LOCAL_TIMEOUT_MS,
  };
}

export function unpackStep(packagePath: string, directory: string): DesktopStep {
  return {
    name: 'unpack update',
    argv: [TAR_EXECUTABLE, '-xzf', packagePath, '-C', directory],
    environment: TAR_ENVIRONMENT,
    timeoutMs: LOCAL_TIMEOUT_MS,
  };
}

function bundlePlistKeyStep(name: string, appPath: string, key: string): DesktopStep {
  return {
    name,
    argv: ['plutil', '-extract', key, 'raw', path.join(appPath, 'Contents/Info.plist')],
    timeoutMs: LOCAL_TIMEOUT_MS,
  };
}

export function bundleVersionStep(appPath: string): DesktopStep {
  return bundlePlistKeyStep('bundle version', appPath, 'CFBundleShortVersionString');
}

function bundleExecutableStep(appPath: string): DesktopStep {
  return bundlePlistKeyStep('bundle executable', appPath, 'CFBundleExecutable');
}

/**
 * The minisign signature bound to the version: an updater that requires a signed version refuses
 * a package signed for another. The key travels by path only, so a key in the inherited
 * environment cannot be signed with instead.
 */
export function updateSignatureStep(input: {
  release: DesktopReleaseData;
  projectRoot: string;
  packagePath: string;
  version: string;
}): DesktopStep {
  const [executable, ...args] = input.release.update.signer;
  return {
    name: 'update signature',
    argv: [
      executable ?? 'bun',
      ...args,
      '--app-version',
      input.version,
      '--private-key-path',
      path.join(input.projectRoot, input.release.update.privateKeyFile),
      '--password',
      '',
      input.packagePath,
    ],
    cwd: input.projectRoot,
    withoutEnvironment: [
      'TAURI_SIGNING_PRIVATE_KEY',
      'TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
    ],
    timeoutMs: LOCAL_TIMEOUT_MS,
  };
}
