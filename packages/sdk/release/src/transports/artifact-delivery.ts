import {
  copyFile,
  lstat,
  mkdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/index.ts';
import { shellQuote } from '../../../src/shell-quote.ts';
import {
  artifactFilesHeld,
  type PortableArtifact,
} from '../artifact/hermetic-artifact.ts';
import type { StaticServing } from '../contract/static-site-contract.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
} from '../engine/command.ts';
import {
  readReleaseArtifactManifest,
  releaseArtifactGateReceiptFile,
  releaseArtifactManifestFile,
  releaseHeldByNode,
} from '../engine/release-artifact.ts';
import {
  judgeSiteAddresses,
  type ServedSitePages,
  ServedSitePagesSchema,
  servedSitePages,
} from '../static-site/site-addresses.ts';
import { TRANSPORT_ARTIFACT_DIRECTORY } from './artifact-channel.ts';
import type { TransportExecutables } from './executables.ts';
import { portableNodeScript } from './portable-userland.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { type SshTarget, targetScp, targetSsh } from './target-ssh.ts';
import type { TransportSteps } from './transport-steps.ts';

/**
 * How the built bytes reach a node: only the files it does not hold, in one stream.
 *
 * The artifact used to be copied as a directory, file after file, whole on every release. A site
 * of two thousand files and 340 MB moved at a file a second — half an hour for a release that
 * changed one page — because each file paid its own round of the copy protocol, and the node
 * already had all but a few of them in the release it was serving.
 *
 * So the transport asks first. The manifest travels alone; the node compares every file it names
 * with the release its link points at, by length and digest, and answers with the ones it holds.
 * The rest goes as one tar stream through one connection, whose speed is the channel's and not
 * the count of files. The receiver then proves every byte of the release against the manifest,
 * the delivered and the held alike, so what did not travel is trusted no more than what did.
 */

export const ArtifactHeldSchema = z.strictObject({
  schema: z.literal('artifact-held/v2'),
  /** The release the node compared with, or none: a first release, or the same one again. */
  release: GitShaSchema.nullable(),
  held: z.array(z.string().min(1)),
  /** The pages the node serves for a site today, when the question named the site's names. */
  served: ServedSitePagesSchema.nullable(),
  /**
   * The node's refusal of the release before anything travels: it sealed this commit's release for
   * another plan (`candidate-composition-mismatch`). Absent when the node admits it.
   */
  refusal: z
    .strictObject({ code: z.string().min(1), detail: z.string().min(1) })
    .optional(),
});

/** What a site's delivery compares: its names, how its candidate serves, and what it retires. */
export interface SiteAddressCheck {
  domains: readonly string[];
  /** How the candidate serves its files: its `root` is the directory of the artifact that is the site. */
  serving: StaticServing;
  retiredAddresses: readonly string[];
}

/**
 * Refuse a candidate that would take an address away from the live site, before anything
 * travels; otherwise say what it found.
 */
function assertSiteKeepsItsAddresses(
  manifest: PortableArtifact,
  site: SiteAddressCheck,
  served: ServedSitePages | null,
): void {
  if (served === null)
    throw new Error(
      'site-addresses-unanswered: the node did not say which pages it serves for the site',
    );
  const prefix = `${site.serving.root.replace(/\/+$/, '')}/`;
  const verdict = judgeSiteAddresses({
    served,
    candidateFiles: manifest.files
      .filter((file) => file.path.startsWith(prefix))
      .map((file) => file.path.slice(prefix.length)),
    rules: site.serving,
    retired: site.retiredAddresses,
  });
  if (verdict.refusal !== null) throw new Error(verdict.refusal);
  for (const line of verdict.lines) console.log(line);
}

/** The two files that describe an artifact; they always travel, and the checksums name them. */
export const TRANSPORT_ARTIFACT_METADATA: readonly string[] = [
  releaseArtifactManifestFile(TRANSPORT_ARTIFACT_DIRECTORY),
  releaseArtifactGateReceiptFile(TRANSPORT_ARTIFACT_DIRECTORY),
];

export interface ArtifactDelivery {
  /** Paths inside the artifact that travel, in manifest order. */
  travel: string[];
  travelBytes: number;
  files: number;
  bytes: number;
  /** The release of the node that holds the rest, when any file stays. */
  heldIn: string | null;
}

/**
 * The producer's half of the stream: `$1` the artifact, `$2` the NUL-separated names, `$3` and
 * everything after it the ssh command that unpacks on the node (`targetSsh`: the executable, its
 * options, the host and the remote command), passed on as they are.
 *
 * The names go to tar in a file, separated by NUL: a name is any bytes but that one. Only the
 * bytes and modes the manifest states travel, never a file's extended attributes. macOS tar
 * (bsdtar) writes a second entry beside a file that carries them unless `COPYFILE_DISABLE` is set,
 * and the receiver would refuse that entry as a file nobody declared; it also writes each
 * attribute into a pax header of the file's own entry (`LIBARCHIVE.xattr.com.apple.provenance`
 * is on every file a Mac built or downloaded), and GNU tar on the node prints a warning for every
 * header it does not know — one line per file, two thousand in the release of a site, burying the
 * lines a reader looks for. So bsdtar is told to write no attribute of any kind; GNU tar writes
 * none unless asked.
 */
export const ARTIFACT_STREAM_SCRIPT = [
  'set -o pipefail',
  'attributes=()',
  'case "$(tar --version 2>/dev/null)" in *bsdtar*) attributes=(--no-xattrs --no-mac-metadata --no-acls --no-fflags) ;; esac',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a bash array expansion, not a template
  'COPYFILE_DISABLE=1 tar "${attributes[@]}" -cf - -C "$1" --null -T "$2" | "${@:3}"',
].join('; ');

/** What travels, given the files and symlinks the node said it holds. */
export function planArtifactDelivery(
  manifest: PortableArtifact,
  held: { release: string | null; held: readonly string[] },
): ArtifactDelivery {
  const stays = new Set(held.held);
  const travelFiles = manifest.files.filter((file) => !stays.has(file.path));
  const travelSymlinks = (manifest.symlinks ?? []).filter(
    (link) => !stays.has(link.path),
  );
  const totalEntries = manifest.files.length + (manifest.symlinks?.length ?? 0);
  const travel = [
    ...travelFiles.map((file) => file.path),
    ...travelSymlinks.map((link) => link.path),
  ];
  return {
    travel,
    travelBytes: travelFiles.reduce((sum, file) => sum + file.bytes, 0),
    files: totalEntries,
    bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
    heldIn: travel.length === totalEntries ? null : held.release,
  };
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

/** The line a release prints about its delivery: the numbers a slow release is read by. */
export function describeArtifactDelivery(delivery: ArtifactDelivery): string {
  const sent = `${delivery.travel.length} of ${delivery.files} files travel, ${megabytes(delivery.travelBytes)} of ${megabytes(delivery.bytes)} MB`;
  return delivery.heldIn === null
    ? `→ artifact delivery: ${sent}; the node holds none of them yet`
    : `→ artifact delivery: ${sent}; the node holds the rest in release ${delivery.heldIn}`;
}

/**
 * The same delivery where the node is this machine: the files its release already holds are not
 * copied into the staging either, and the receiver takes them from that release.
 */
export async function deliverArtifactLocally(input: {
  artifactRoot: string;
  stagingRoot: string;
  runtimeRoot: string;
  site?: SiteAddressCheck & {
    effectiveConfig: Parameters<typeof servedSitePages>[0]['effectiveConfig'];
  };
}): Promise<ArtifactDelivery> {
  const staged = path.join(input.artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY);
  const manifest = await readReleaseArtifactManifest(staged);
  if (input.site)
    assertSiteKeepsItsAddresses(
      manifest,
      input.site,
      await servedSitePages({
        runtimeRoot: input.runtimeRoot,
        domains: input.site.domains,
        rules: input.site.serving,
        effectiveConfig: input.site.effectiveConfig,
      }),
    );
  const heldRoot = await releaseHeldByNode(
    input.runtimeRoot,
    manifest.identity.release.sha,
  );
  const delivery = planArtifactDelivery(manifest, {
    release: heldRoot === null ? null : path.basename(heldRoot),
    held: await artifactFilesHeld(heldRoot, manifest),
  });
  console.log(describeArtifactDelivery(delivery));
  for (const name of [
    ...TRANSPORT_ARTIFACT_METADATA,
    ...delivery.travel.map((file) => path.join(TRANSPORT_ARTIFACT_DIRECTORY, file)),
  ]) {
    const source = path.join(input.artifactRoot, name);
    const destination = path.join(input.stagingRoot, name);
    await mkdir(path.dirname(destination), { recursive: true });
    if ((await lstat(source)).isSymbolicLink()) {
      await rm(destination, { recursive: true, force: true });
      await symlink(await readlink(source), destination);
    } else {
      await copyFile(source, destination);
    }
  }
  return delivery;
}

/**
 * Carry the staged artifact to a node's staging directory over ssh.
 *
 * The launcher's files are already there and verified by their checksums, which is what lets the
 * node's own runner answer the question. Nothing here writes outside the staging directory.
 */
export async function deliverArtifactOverSsh(input: {
  artifactRoot: string;
  projectRoot: string;
  target: SshTarget;
  remoteRoot: string;
  executables: Pick<TransportExecutables, 'ssh' | 'scp' | 'bash'>;
  site?: SiteAddressCheck;
  /** Where each step of the delivery is timed; by default nowhere. */
  steps?: TransportSteps;
  /** The description already travelled with the launcher's files; it is not sent again. */
  descriptionStaged?: boolean;
}): Promise<ArtifactDelivery> {
  const time = <T>(name: string, action: () => Promise<T>): Promise<T> =>
    input.steps ? input.steps.time(name, action) : action();
  const staged = path.join(input.artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY);
  const remoteArtifact = `${input.remoteRoot}/${TRANSPORT_ARTIFACT_DIRECTORY}`;
  const manifest = await readReleaseArtifactManifest(staged);
  if (!input.descriptionStaged) {
    const description = await targetScp({
      scp: input.executables.scp,
      target: input.target,
      sources: TRANSPORT_ARTIFACT_METADATA.map((name) =>
        path.join(input.artifactRoot, name),
      ),
      destination: `${remoteArtifact}/`,
    });
    await time('artifact description', () =>
      runStageCommand({
        command: description.command,
        args: description.args,
        cwd: input.projectRoot,
        descendants: description.descendants,
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    );
  }
  const question = await targetSsh({
    ssh: input.executables.ssh,
    target: input.target,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      portableNodeScript(
        `cd ${input.remoteRoot} && devkit_sha256_check_quiet checksums.sha256 && bun release-runner.js artifact-held --release-artifact ${remoteArtifact} --plan-file ${input.remoteRoot}/release-plan.json${(input.site?.domains ?? []).map((domain) => ` --site-domain ${shellQuote(domain)}`).join('')}`,
      ),
    ]),
  });
  const asked = await time('artifact question', () =>
    runStageCommand({
      command: question.command,
      args: question.args,
      cwd: input.projectRoot,
      descendants: question.descendants,
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      output: { capture: { maxBytes: 64 * STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    }),
  );
  if (asked.exitCode !== 0)
    throw new Error(
      `artifact-held-unanswered: the node did not say which files it holds: ${asked.stderr || asked.stdout}`,
    );
  const answer = ArtifactHeldSchema.parse(JSON.parse(asked.stdout));
  if (answer.refusal) throw new Error(answer.refusal.detail);
  if (input.site) assertSiteKeepsItsAddresses(manifest, input.site, answer.served);
  const delivery = planArtifactDelivery(manifest, answer);
  console.log(describeArtifactDelivery(delivery));
  if (delivery.travel.length === 0) return delivery;
  const names = path.join(input.artifactRoot, 'release-artifact.travel');
  await writeFile(names, delivery.travel.map((name) => `${name}\0`).join(''));
  try {
    const unpack = await targetSsh({
      ssh: input.executables.ssh,
      target: input.target,
      remote: buildRemoteShellCommand([
        'tar',
        '-xf',
        '-',
        '--no-same-owner',
        '-C',
        remoteArtifact,
      ]),
    });
    await time('artifact stream', () =>
      runStageCommand({
        command: input.executables.bash,
        args: [
          '-c',
          ARTIFACT_STREAM_SCRIPT,
          'artifact-delivery',
          staged,
          names,
          unpack.command,
          ...unpack.args,
        ],
        cwd: input.projectRoot,
        descendants: unpack.descendants,
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    );
  } finally {
    await rm(names, { force: true });
  }
  return delivery;
}
