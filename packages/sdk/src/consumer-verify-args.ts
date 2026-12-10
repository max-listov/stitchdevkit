/** Default public GitHub repository holding signed StitchDevKit releases (`SHA256SUMS` + `SHA256SUMS.sig`). */
export const DEFAULT_SIGNED_RELEASE_REPOSITORY = 'max-listov/stitchdevkit';

export const DEVKIT_VERIFY_USAGE =
  'Usage: devkit verify [--help] [--json] [--gate | --trust-key <public-key.pem> | --signed-release [--release-key <public-key.pem>] [--repo <owner/name>] [--github-api-base <url>]] [consumer-root]';

export type ParsedDevkitVerifyArgs =
  | { mode: 'help' }
  | { mode: 'verify'; consumerRoot?: string; trustKeyPath?: string }
  | { mode: 'gate'; consumerRoot?: string }
  | {
      mode: 'signed-release';
      consumerRoot?: string;
      releaseKeyPath?: string;
      repository: string;
      githubApiBaseUrl?: string;
    };

function takeFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(`${flag} requires a value\n${DEVKIT_VERIFY_USAGE}`);
  }
  return value;
}

/** Parse `devkit-verify` CLI arguments strictly, rejecting conflicting modes, duplicate flags or unknown arguments. */
export function parseDevkitVerifyArgs(args: readonly string[]): ParsedDevkitVerifyArgs {
  if (args.includes('--help') || args.includes('-h')) return { mode: 'help' };
  let gate = false;
  let signedRelease = false;
  let trustKeyPath: string | undefined;
  let releaseKeyPath: string | undefined;
  let repository: string | undefined;
  let githubApiBaseUrl: string | undefined;
  let consumerRoot: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === '--json') {
      continue;
    }
    if (arg === '--gate') {
      if (gate) throw new Error(`Duplicate flag: --gate\n${DEVKIT_VERIFY_USAGE}`);
      gate = true;
      continue;
    }
    if (arg === '--signed-release') {
      if (signedRelease) {
        throw new Error(`Duplicate flag: --signed-release\n${DEVKIT_VERIFY_USAGE}`);
      }
      signedRelease = true;
      continue;
    }
    if (arg === '--trust-key') {
      if (trustKeyPath !== undefined) {
        throw new Error(`Duplicate flag: --trust-key\n${DEVKIT_VERIFY_USAGE}`);
      }
      trustKeyPath = takeFlagValue(args, index, '--trust-key');
      index += 1;
      continue;
    }
    if (arg === '--release-key') {
      if (releaseKeyPath !== undefined) {
        throw new Error(`Duplicate flag: --release-key\n${DEVKIT_VERIFY_USAGE}`);
      }
      releaseKeyPath = takeFlagValue(args, index, '--release-key');
      index += 1;
      continue;
    }
    if (arg === '--repo') {
      if (repository !== undefined) {
        throw new Error(`Duplicate flag: --repo\n${DEVKIT_VERIFY_USAGE}`);
      }
      repository = takeFlagValue(args, index, '--repo');
      index += 1;
      continue;
    }
    if (arg === '--github-api-base') {
      if (githubApiBaseUrl !== undefined) {
        throw new Error(`Duplicate flag: --github-api-base\n${DEVKIT_VERIFY_USAGE}`);
      }
      githubApiBaseUrl = takeFlagValue(args, index, '--github-api-base');
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}\n${DEVKIT_VERIFY_USAGE}`);
    }
    if (consumerRoot !== undefined) {
      throw new Error(`Unexpected extra argument: ${arg}\n${DEVKIT_VERIFY_USAGE}`);
    }
    consumerRoot = arg;
  }

  const modeCount =
    Number(gate) + Number(signedRelease) + Number(trustKeyPath !== undefined);
  if (modeCount > 1) {
    throw new Error(
      `--gate, --trust-key and --signed-release are mutually exclusive\n${DEVKIT_VERIFY_USAGE}`,
    );
  }
  if (
    !signedRelease &&
    (releaseKeyPath !== undefined ||
      repository !== undefined ||
      githubApiBaseUrl !== undefined)
  ) {
    throw new Error(
      `--release-key, --repo and --github-api-base require --signed-release\n${DEVKIT_VERIFY_USAGE}`,
    );
  }
  if (gate) {
    return { mode: 'gate', ...(consumerRoot !== undefined ? { consumerRoot } : {}) };
  }
  if (signedRelease) {
    return {
      mode: 'signed-release',
      ...(consumerRoot !== undefined ? { consumerRoot } : {}),
      ...(releaseKeyPath !== undefined ? { releaseKeyPath } : {}),
      repository: repository ?? DEFAULT_SIGNED_RELEASE_REPOSITORY,
      ...(githubApiBaseUrl !== undefined ? { githubApiBaseUrl } : {}),
    };
  }
  return {
    mode: 'verify',
    ...(consumerRoot !== undefined ? { consumerRoot } : {}),
    ...(trustKeyPath !== undefined ? { trustKeyPath } : {}),
  };
}
