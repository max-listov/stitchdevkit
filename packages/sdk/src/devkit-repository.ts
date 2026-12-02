import { env as processEnvironment } from 'node:process';
import { devkitManifestRepository } from './devkit-version.ts';

function parseRepositorySlug(value: unknown): string | null {
  const raw =
    typeof value === 'string'
      ? value
      : typeof value === 'object' && value !== null && 'url' in value
        ? String(Reflect.get(value, 'url'))
        : '';
  const trimmed = raw
    .trim()
    .replace(/^git\+/u, '')
    .replace(/\.git$/u, '');
  const github = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/u.exec(
    trimmed,
  );
  if (github?.[1]) return github[1];
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(trimmed) ? trimmed : null;
}

/** Resolve the package's configured GitHub repository from env override or bundled `package.json`. */
function resolveDevkitRepository(
  env: Record<string, string | undefined> = processEnvironment,
): string {
  const override = parseRepositorySlug(env.DEVKIT_REPOSITORY);
  if (override !== null) return override;
  const fromManifest = parseRepositorySlug(devkitManifestRepository());
  if (fromManifest !== null) return fromManifest;
  throw new Error(
    'devkit-repository-undeclared: set DEVKIT_REPOSITORY or declare repository in package.json',
  );
}

/** DevKit's own repository identity, as nodes record the units it installs. */
export const DEVKIT_REPOSITORY = resolveDevkitRepository();
