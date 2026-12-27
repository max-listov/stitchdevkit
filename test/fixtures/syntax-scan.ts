import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import type { SourceFile } from 'typescript/ast';
import { API } from 'typescript/async';

/*
 * The one way a guard test reads this repository's sources as syntax trees. A guard states
 * what a finding is (`inspect`) and which files it reads (`scope`); opening the two
 * TypeScript projects, de-duplicating files that several projects include, and building a
 * throwaway project for a positive or negative control of the detector live here.
 */

export interface Finding {
  file: string;
  line: number;
  reason: string;
}

type Inspect = (file: string, sourceFile: SourceFile) => Finding[];

export const repositoryRoot = path.resolve(import.meta.dir, '..', '..');

const PROJECTS: readonly string[] = ['tsconfig.json', 'packages/sdk/tsconfig.json'];
const SOURCE_FILE_FETCH_CONCURRENCY = 32;

async function scanProject(
  api: API,
  root: string,
  configFile: string,
  scope: (relative: string) => boolean,
  inspect: Inspect,
  scanned: Set<string>,
): Promise<Finding[]> {
  const snapshot = await api.createSnapshot({ openProjects: [configFile] });
  try {
    const project = snapshot.getConfiguredProject(configFile);
    if (!project) throw new Error(`typescript did not open ${configFile}`);
    const targets: Array<{ absolute: string; relative: string }> = [];
    for (const absolute of await project.program.getSourceFileNames()) {
      const relative = path.relative(root, absolute);
      if (relative.startsWith('..') || scanned.has(relative) || !scope(relative))
        continue;
      scanned.add(relative);
      targets.push({ absolute, relative });
    }
    const perFile = await mapConcurrently(targets, {
      limit: SOURCE_FILE_FETCH_CONCURRENCY,
      run: async ({ absolute, relative }) => {
        const sourceFile = await project.program.getSourceFile(absolute);
        if (!sourceFile) return [];
        return inspect(relative, sourceFile);
      },
    });
    return perFile.flat();
  } finally {
    await snapshot.dispose();
  }
}

/** Every file of this repository `scope` accepts, inspected once, with the set of files read. */
export async function scanRepository(
  scope: (relative: string) => boolean,
  inspect: Inspect,
): Promise<{ findings: Finding[]; scanned: Set<string> }> {
  const api = new API({ cwd: repositoryRoot });
  const scanned = new Set<string>();
  const findings: Finding[] = [];
  try {
    for (const config of PROJECTS)
      findings.push(
        ...(await scanProject(
          api,
          repositoryRoot,
          path.join(repositoryRoot, config),
          scope,
          inspect,
          scanned,
        )),
      );
  } finally {
    await api.close();
  }
  const unique = new Map(
    findings.map((entry) => [`${entry.file}:${entry.line}:${entry.reason}`, entry]),
  );
  return { findings: [...unique.values()], scanned };
}

/**
 * A throwaway project under `root` whose only source file is `source`, read with the same
 * `inspect` the repository scan uses: a detector is proven on a known-bad and a known-good
 * input before it is trusted on the tree.
 */
export async function scanFixture(
  root: string,
  source: string,
  inspect: Inspect,
  file = 'src/probe.ts',
): Promise<Finding[]> {
  const api = new API({ cwd: root });
  try {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ESNext', module: 'Preserve', types: [] },
        include: ['**/*.ts'],
      }),
    );
    await writeFile(path.join(root, file), source);
    return await scanProject(
      api,
      root,
      path.join(root, 'tsconfig.json'),
      (relative) => relative.endsWith('.ts'),
      inspect,
      new Set(),
    );
  } finally {
    await api.close();
  }
}
