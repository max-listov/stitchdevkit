import { chmod, copyFile, cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProductInstallerDeclaration,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { demoPrivateKey, demoProduct } from './installable-demo.ts';

const releaseTemplates = temporaryRoots({
  lifetime: 'file',
  outsideRunner: 'caller-owns',
});
const sealedReleaseTemplates = new Map<string, Promise<string>>();

/** This computer, as a release names it. */
export const HERE = `${process.platform}-${process.arch}`;

export const demoInstaller = {
  product: demoProduct,
  systems: ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'],
  program: 'demo-tool-{system}',
  settle: ['install', '--settle'],
  setup: ['setup'],
} satisfies ProductInstallerDeclaration;

/** The same product as an archive: the program reads its version from a file beside it. */
export const demoArchiveInstaller = {
  ...demoInstaller,
  program: 'demo-tool-{version}-{system}.tar.gz',
  entry: 'bin/demo-tool',
} satisfies ProductInstallerDeclaration;

/** Where the demo keeps its notes. */
export const DEMO_NOTES = '.local/share/demo-tool/notes.db';

/** The parts of a demo that has notes: its data and the words that stop and start what writes them. */
export const demoData = {
  data: { paths: [DEMO_NOTES], pause: ['pause'], resume: ['resume'] },
} satisfies Partial<ProductInstallerDeclaration>;

/**
 * A program of one shell file with a service that is one file: the version that runs. `settle` starts
 * its own version there, and refuses with the code that the home folder holds for this version: with 4
 * its reason has no full stop; with 5 it says it on stdout, and with 6 it says nothing. One with
 * `silent-<version>` does not start. With `tells` in the
 * home its status names the version of the service, except that of a version with `blind-<version>`; one
 * with `content-<version>` leaves a service that runs alone. A home with `agent` has an agent beside the
 * service: `settle` takes it first of all, and `agent leave` hands it to the version that the word names,
 * unless the home has `holds-<version>`. `pause` moves the service aside, unless the home has `runs-on-<version>`;
 * `settle` leaves a paused one alone, and `resume` starts it in the version that is installed.
 * With `migrates-<version>` a version turns the notes into its own when it settles, with `stalls-<version>` its
 * service does so and does not answer, and with `reads-own-<version>` it refuses notes of another one.
 * With `waits-in-pause-<version>` a pause does not end while the notes are of that version.
 */
function program(version: string): string {
  return `#!/bin/sh
VERSION=${version}
case "$1" in
  --version) if [ -e "$HOME/silent-$VERSION" ]; then exit 1; fi; echo "demo-tool $VERSION" ;;
  status)
    if [ -e "$HOME/no-status-$VERSION" ]; then exit 1; fi
    state=not-applicable runs=null
    if [ -e "$HOME/tells" ]; then state=running; [ -e "$HOME/blind-$VERSION" ] || runs="\\"$(cat "$HOME/service")\\""; fi
    printf '{"tool":"demo-tool","version":"%s","daemonVersion":%s,"configured":false,"daemonState":"%s","update":null}\\n' "$VERSION" "$runs" "$state" ;;
  install)
    echo "settle $VERSION" >>"$HOME/calls"
    if [ -e "$HOME/says-$VERSION" ]; then cat "$HOME/says-$VERSION" >&2; fi
    while [ -e "$HOME/waits-$VERSION" ]; do : >"$HOME/waiting"; sleep 0.05; done
    [ ! -e "$HOME/agent" ] || echo "$VERSION" >"$HOME/agent"
    notes="$HOME/.local/share/demo-tool/notes.db"
    if [ -e "$HOME/migrates-$VERSION" ]; then echo "$VERSION" >"$notes"; echo "$VERSION" >"$notes-wal"; fi
    while [ -e "$HOME/waits-after-$VERSION" ]; do : >"$HOME/waiting"; sleep 0.05; done
    if [ -e "$HOME/reads-own-$VERSION" ] && [ "$(cat "$notes")" != "$VERSION" ]; then
      echo "The notes are of version $(cat "$notes")." >&2
      exit 1
    fi
    if [ -e "$HOME/refuses-$VERSION" ]; then
      code=$(cat "$HOME/refuses-$VERSION")
      case "$code" in
        4) echo "The port is taken" >&2 ;;
        5) printf 'Looking at the service\\nThe port is taken\\n\\n' ;;
        6) ;;
        *) echo "The port is taken." >&2 ;;
      esac
      exit "$code"
    fi
    [ -e "$HOME/paused" ] || echo "$VERSION" >"$HOME/service" ;;
  service)
    if [ -e "$HOME/lost-$VERSION" ]; then echo "The service is lost." >&2; exit 1; fi
    if [ -e "$HOME/content-$VERSION" ]; then echo "The service runs already."; exit; fi
    echo "started $VERSION" >>"$HOME/calls"; echo "$VERSION" >"$HOME/service"
    if [ -e "$HOME/record-ctime" ]; then
      perl -MTime::HiRes=lstat,time -e 'printf "%.6f %.6f\n", (Time::HiRes::lstat($ARGV[0]))[10], Time::HiRes::time()' "$HOME/.local/bin/demo-tool" >"$HOME/settled-ctime"
      sleep 0.02
    fi ;;
  agent)
    echo "left $VERSION" >>"$HOME/calls"
    [ ! -e "$HOME/agent" ] || echo "\${2#leave=}" >"$HOME/agent"
    if [ -e "$HOME/holds-$VERSION" ]; then echo "The agent is busy." >&2; exit 1; fi ;;
  pause)
    echo "paused by $VERSION" >>"$HOME/calls"
    if [ -e "$HOME/runs-on-$VERSION" ]; then echo "The service does not stop." >&2; exit 1; fi
    [ ! -e "$HOME/service" ] || mv "$HOME/service" "$HOME/paused"
    notes=$(cat "$HOME/.local/share/demo-tool/notes.db" 2>/dev/null)
    while [ -e "$HOME/waits-in-pause-$notes" ]; do : >"$HOME/waiting"; sleep 0.05; done ;;
  resume)
    echo "resumed by $VERSION" >>"$HOME/calls"
    [ -e "$HOME/paused" ] || exit 0
    installed=$("$HOME/.local/bin/demo-tool" --version)
    installed=\${installed#* }
    if [ -e "$HOME/stalls-$installed" ]; then
      echo "$installed" >"$HOME/.local/share/demo-tool/notes.db"
      echo "The service does not answer." >&2
      exit 1
    fi
    echo "$installed" >"$HOME/service"; rm "$HOME/paused" ;;
  setup) echo "asked" >>"$HOME/calls" ;;
esac
`;
}

/** A `.tar.gz` of the paths of a folder. */
export async function packArchive(
  file: string,
  from: string,
  paths: readonly string[],
): Promise<void> {
  const { exitCode, stderr } = await runProcess(['tar', '-czf', file, ...paths], from);
  if (exitCode !== 0) throw new Error(stderr);
}

async function writeArchives(
  folder: string,
  version: string,
  answered: string,
  systems: readonly string[],
) {
  const [first, ...rest] = systems;
  if (first === undefined) return;
  const tree = path.join(folder, 'tree');
  await mkdir(path.join(tree, 'bin'), { recursive: true });
  await writeFile(path.join(tree, 'version'), answered);
  const command = path.join(tree, 'bin/demo-tool');
  await writeFile(
    command,
    program(
      '$(p=$0; [ ! -L "$p" ] || p=$(readlink "$p"); IFS= read -r v <"${p%/*}/../version"; printf "%s" "$v")',
    ),
  );
  await chmod(command, 0o755);
  const firstArchive = path.join(folder, `demo-tool-${version}-${first}.tar.gz`);
  await packArchive(firstArchive, tree, ['bin', 'version']);
  await Promise.all(
    rest.map((system) =>
      copyFile(firstArchive, path.join(folder, `demo-tool-${version}-${system}.tar.gz`)),
    ),
  );
  await rm(tree, { recursive: true });
}

/** The programs of one release, not yet sealed, for every system it declares. */
export async function writePrograms(
  folder: string,
  version: string,
  systems: readonly string[] = demoInstaller.systems,
): Promise<string> {
  await mkdir(folder, { recursive: true });
  for (const system of systems) {
    const file = path.join(folder, `demo-tool-${system}`);
    await writeFile(file, program(version));
    await chmod(file, 0o755);
  }
  await writeFile(path.join(folder, 'licenses.txt'), 'the licenses\n');
  return folder;
}

async function buildCommonRelease(
  folder: string,
  version: string,
  declaration: ProductInstallerDeclaration,
  answered: string,
): Promise<string> {
  const isArchive = (system: string) =>
    ({
      ...declaration,
      ...(system.startsWith('darwin-') ? declaration.darwin : declaration.linux),
    }).entry !== undefined;
  const { systems } = declaration;
  await writePrograms(
    folder,
    answered,
    systems.filter((system) => !isArchive(system)),
  );
  const archives = systems.filter(isArchive);
  if (archives.length > 0) await writeArchives(folder, version, answered, archives);
  await sealInstallableRelease({
    folder,
    installer: declaration,
    release: {
      version,
      assets: [{ name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' }],
    },
    privateKeys: [demoPrivateKey],
  });
  return folder;
}

/** A sealed release of the demo with the common installer. */
export async function commonRelease(
  folder: string,
  version: string,
  declaration: ProductInstallerDeclaration = demoInstaller,
  /** What the programs answer, when it is not the version of the release. */
  answered = version,
): Promise<string> {
  /* Callers that pre-populate `folder` (for example custom Bun tarballs) must seal that folder directly. */
  const existing = await readdir(folder).catch(() => []);
  if (existing.length > 0 || declaration.bun !== undefined)
    return buildCommonRelease(folder, version, declaration, answered);
  const key = canonicalDigest({ version, answered, declaration });
  let templatePromise = sealedReleaseTemplates.get(key);
  if (templatePromise === undefined) {
    templatePromise = (async () =>
      buildCommonRelease(
        await releaseTemplates('common-release-template-'),
        version,
        declaration,
        answered,
      ))();
    sealedReleaseTemplates.set(key, templatePromise);
  }
  const template = await templatePromise;
  await cp(template, folder, { recursive: true });
  return folder;
}
