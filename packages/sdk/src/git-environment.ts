import { currentProcessEnvironment } from './command.ts';

const DEFAULT_GIT_PATH = '/usr/local/bin:/usr/bin:/bin';

const SAFE_GIT_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SYSTEMROOT',
  'XDG_CONFIG_HOME',
];

/**
 * Build a declared environment for local read-only git commands using a strict allowlist so hook
 * variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, etc.) and
 * inspector or unrelated ambient variables can never redirect or interfere with checks anchored
 * on `cwd` or `-C <root>`.
 */
export function isolatedGitEnvironment(
  sourceEnv: Readonly<Record<string, string | undefined>> = currentProcessEnvironment(),
): { readonly declared: Readonly<Record<string, string>> } {
  const declared: Record<string, string> = {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const key of SAFE_GIT_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined && value.length > 0) {
      declared[key] = value;
    }
  }
  if (declared.PATH === undefined) {
    declared.PATH = DEFAULT_GIT_PATH;
  }
  return { declared };
}
