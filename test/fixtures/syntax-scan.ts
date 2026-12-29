import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import type { SourceFile } from 'typescript/ast';
import { API } from 'typescript/async';
import { requireProcess } from './run-process.ts';
import { temporaryRoots } from './temp-root.ts';

/*
 * The one way a guard test reads this repository's sources as syntax trees. A guard states
 * what a finding is (`inspect`), the text without which a file holds none (`mentions`) and which
 * files it reads (`scope`); listing the sources, parsing the ones that can hold a finding, and
 * building a throwaway project for a positive or negative control of the detector live here.
 */

export interface Finding {
  file: string;
  line: number;
  reason: string;
}

type Inspect = (file: string, sourceFile: SourceFile) => Finding[];

export interface Detector {
  /**
   * Text that is in every file `inspect` can report. A file without it is counted as read and is
   * not parsed: a syntax tree carried out of the compiler costs far more than a look at the text,
   * and most files mention none of what a guard is about. The controls go through it as well, so a
   * text narrower than the detector fails there. Absent when a file is a finding for what it lacks.
   */
  mentions?: RegExp;
  inspect: Inspect;
}

export const repositoryRoot = path.resolve(import.meta.dir, '..', '..');

const temporaryRoot = temporaryRoots();
const FILE_CONCURRENCY = 32;

/** Every TypeScript source of the working tree, as Git lists it: tracked, and untracked unless ignored. */
async function repositorySources(): Promise<string[]> {
  const listed = await requireProcess(
    ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.ts'],
    repositoryRoot,
  );
  const present = await mapConcurrently(
    [...new Set(listed.split('\0').filter(Boolean))],
    {
      limit: FILE_CONCURRENCY,
      run: async (relative) =>
        (await Bun.file(path.join(repositoryRoot, relative)).exists()) ? relative : null,
    },
  );
  return present.filter((relative) => relative !== null);
}

/** The findings of the named files, parsed as one project that resolves and checks nothing. */
async function inspectFiles(
  root: string,
  files: readonly string[],
  { mentions, inspect }: Detector,
): Promise<Finding[]> {
  const mentioning = await mapConcurrently(files, {
    limit: FILE_CONCURRENCY,
    run: async (relative) =>
      mentions === undefined ||
      (await readFile(path.join(root, relative), 'utf8')).search(mentions) >= 0
        ? relative
        : null,
  });
  const parsed = mentioning.filter((relative) => relative !== null);
  if (parsed.length === 0) return [];
  const configFile = path.join(await temporaryRoot('syntax-scan-'), 'tsconfig.json');
  await writeFile(
    configFile,
    JSON.stringify({
      compilerOptions: {
        target: 'ESNext',
        module: 'Preserve',
        types: [],
        noLib: true,
        noResolve: true,
      },
      files: parsed.map((relative) => path.join(root, relative)),
    }),
  );
  const api = new API({ cwd: root });
  try {
    const snapshot = await api.createSnapshot({ openProjects: [configFile] });
    try {
      const project = snapshot.getConfiguredProject(configFile);
      if (!project) throw new Error(`typescript did not open ${configFile}`);
      const perFile = await mapConcurrently(parsed, {
        limit: FILE_CONCURRENCY,
        run: async (relative) => {
          const sourceFile = await project.program.getSourceFile(
            path.join(root, relative),
          );
          if (!sourceFile) throw new Error(`typescript did not parse ${relative}`);
          return inspect(relative, sourceFile);
        },
      });
      return perFile.flat();
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}

/** Every file of this repository `scope` accepts, inspected once, with the set of files read. */
export async function scanRepository(
  scope: (relative: string) => boolean,
  detector: Detector,
): Promise<{ findings: Finding[]; scanned: Set<string> }> {
  const files = (await repositorySources()).filter(scope);
  const findings = await inspectFiles(repositoryRoot, files, detector);
  const unique = new Map(
    findings.map((entry) => [`${entry.file}:${entry.line}:${entry.reason}`, entry]),
  );
  return { findings: [...unique.values()], scanned: new Set(files) };
}

/**
 * A throwaway tree under `root` whose only source file is `source`, read with the same
 * detector the repository scan uses: it is proven on a known-bad and a known-good
 * input before it is trusted on the tree.
 */
export async function scanFixture(
  root: string,
  source: string,
  detector: Detector,
  file = 'src/probe.ts',
): Promise<Finding[]> {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), source);
  return inspectFiles(root, [file], detector);
}
