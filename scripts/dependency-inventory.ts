import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';

/** Filename for generated runtime third-party license notices. */
export const THIRD_PARTY_NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

const PackageManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  license: z.union([z.string(), z.object({ type: z.string() })]).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});

interface RuntimeDependencyNotice {
  name: string;
  version: string;
  license: string;
  noticeText: string;
}

const LICENSE_FILE_PATTERN = /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i;

function licenseString(
  raw: z.infer<typeof PackageManifestSchema>['license'],
): string | null {
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim();
  if (typeof raw === 'object' && raw !== null && raw.type.trim() !== '')
    return raw.type.trim();
  return null;
}

async function resolveInstalledPackageRoot(
  packageName: string,
  fromDirectories: readonly string[],
): Promise<string | null> {
  for (const base of fromDirectories) {
    let cursor = path.resolve(base);
    for (;;) {
      const candidate = path.join(cursor, 'node_modules', packageName, 'package.json');
      const exists = await stat(candidate).then(
        (info) => info.isFile(),
        (error: unknown) => {
          if (isMissing(error)) return false;
          throw error;
        },
      );
      if (exists) return await realpath(path.dirname(candidate));
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return null;
}

async function readVerbatimLicenseTexts(packageRoot: string): Promise<string[]> {
  const entries = (await readdir(packageRoot, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && LICENSE_FILE_PATTERN.test(entry.name))
    .sort((left, right) => left.name.localeCompare(right.name));
  return Promise.all(
    entries.map(async (entry) =>
      (await readFile(path.join(packageRoot, entry.name), 'utf8')).trim(),
    ),
  );
}

/** Collect every declared and transitive runtime dependency of `packageRoot` from `node_modules`. */
export async function collectRuntimeDependencyNotices(input: {
  repositoryRoot: string;
  packageRoot: string;
}): Promise<RuntimeDependencyNotice[]> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const packageRoot = path.resolve(input.packageRoot);
  const rootManifest = PackageManifestSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  );

  const visited = new Map<string, RuntimeDependencyNotice>();
  const queue: Array<{ name: string; optional: boolean; from: string }> = [
    ...Object.keys(rootManifest.dependencies ?? {}).map((name) => ({
      name,
      optional: false,
      from: packageRoot,
    })),
    ...Object.keys(rootManifest.optionalDependencies ?? {}).map((name) => ({
      name,
      optional: true,
      from: packageRoot,
    })),
  ];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) break;
    const resolved = await resolveInstalledPackageRoot(current.name, [
      current.from,
      packageRoot,
      repositoryRoot,
    ]);
    if (resolved === null) {
      if (current.optional) continue;
      throw new Error(
        `dependency-inventory-missing: ${current.name} (from ${current.from})`,
      );
    }
    const manifest = PackageManifestSchema.parse(
      JSON.parse(await readFile(path.join(resolved, 'package.json'), 'utf8')),
    );
    const id = `${manifest.name}@${manifest.version}`;
    if (visited.has(id)) continue;

    const declaredLicense = licenseString(manifest.license);
    const licenseTexts = await readVerbatimLicenseTexts(resolved);
    if (declaredLicense === null && licenseTexts.length === 0) {
      throw new Error(`dependency-inventory-unlicensed: ${id}`);
    }
    visited.set(id, {
      name: manifest.name,
      version: manifest.version,
      license: declaredLicense ?? 'SEE LICENSE TEXT',
      noticeText:
        licenseTexts.length > 0
          ? licenseTexts.join('\n\n')
          : `Declared license: ${declaredLicense}`,
    });

    for (const dep of Object.keys(manifest.dependencies ?? {})) {
      queue.push({ name: dep, optional: false, from: resolved });
    }
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
      queue.push({ name: dep, optional: true, from: resolved });
    }
  }

  return [...visited.values()].sort((left, right) =>
    `${left.name}@${left.version}`.localeCompare(`${right.name}@${right.version}`),
  );
}

/** Format the collected runtime dependency notices deterministically as `THIRD_PARTY_NOTICES.txt`. */
export function formatThirdPartyNotices(
  notices: readonly RuntimeDependencyNotice[],
): string {
  const header = [
    'THIRD-PARTY SOFTWARE NOTICES AND LICENSES',
    '',
    'This file lists the runtime dependencies declared and resolved for stitchdevkit.',
    'Generated deterministically by scripts/dependency-inventory.ts.',
    '',
    `Total runtime packages: ${notices.length}`,
  ].join('\n');

  const sections = notices.map((notice) =>
    [
      '================================================================================',
      `${notice.name}@${notice.version}`,
      `License: ${notice.license}`,
      '--------------------------------------------------------------------------------',
      notice.noticeText,
    ].join('\n'),
  );
  return `${header}\n\n${sections.join('\n\n')}\n`;
}

/** Generate `THIRD_PARTY_NOTICES.txt` content for the workspace SDK package. */
export async function renderWorkspaceThirdPartyNotices(
  repositoryRoot: string,
): Promise<{ content: string; count: number }> {
  const notices = await collectRuntimeDependencyNotices({
    repositoryRoot,
    packageRoot: path.join(repositoryRoot, 'packages/sdk'),
  });
  return { content: formatThirdPartyNotices(notices), count: notices.length };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const repositoryRoot = path.resolve(import.meta.dir, '..');
  const target = path.join(repositoryRoot, THIRD_PARTY_NOTICES_FILE);
  const rendered = await renderWorkspaceThirdPartyNotices(repositoryRoot);

  if (args.includes('--check')) {
    const existing = await readFile(target, 'utf8').catch((error: unknown) => {
      // tolerates: absent notices file; reported immediately as drift below.
      if (isMissing(error)) return null;
      throw error;
    });
    if (existing !== rendered.content) {
      console.error(
        `✗ ${THIRD_PARTY_NOTICES_FILE} is out of date. Run: bun scripts/dependency-inventory.ts --write`,
      );
      process.exit(1);
    }
    console.log(
      `✓ ${THIRD_PARTY_NOTICES_FILE} is current (${rendered.count} runtime packages)`,
    );
  } else if (args.includes('--write') || args.length === 0) {
    await writeFile(target, rendered.content);
    console.log(
      `✓ wrote ${THIRD_PARTY_NOTICES_FILE} (${rendered.count} runtime packages)`,
    );
  } else {
    console.error('Usage: bun scripts/dependency-inventory.ts [--write | --check]');
    process.exit(2);
  }
}
