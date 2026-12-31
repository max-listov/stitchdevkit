import { copyFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { statOrNull } from '../../../src/fs-presence.ts';
import { keepOwner } from '../document-lock.ts';
import {
  type EvidenceManifest,
  evidenceFiles,
  evidenceMediaOf,
} from '../evidence/schema.ts';
import { sniffMediaBytes } from '../media-signature.ts';
import { isRecording } from './draft.ts';
import { encodeMp4, encodeWebp, freeName, sizeOf } from './tools.ts';

const HEAD_BYTES = 64;
const RECORDING_QUALITY = 26;
const HEAVY_QUALITY = 30;

/** What a build did to the folder, so that a refusal can take it back and a success can finish it. */
export interface MediaChanges {
  readonly created: string[];
  readonly replaced: string[];
  readonly notes: string[];
}

const extensionOf = (file: string): string => file.split('.').at(-1)?.toLowerCase() ?? '';
const stemOf = (file: string): string => file.replace(/\.[^.]+$/u, '');

function rename(manifest: EvidenceManifest, from: string, to: string): void {
  for (const { items } of manifest.rounds)
    for (const { shots } of items)
      for (const shot of shots) if (shot.file === from) shot.file = to;
}

/**
 * The shots of the last round in the form a repository keeps: a still as a lossless WebP, a recording and a film over
 * its limit as mp4, and a name that says what the file is. A new file is written beside the one it stands for, which
 * goes only after the manifest is written. Earlier rounds are not touched.
 */
export async function storeLastRound(
  manifest: EvidenceManifest,
  folder: string,
  options: { readonly keepStills: boolean },
): Promise<MediaChanges> {
  const changes: MediaChanges = { created: [], replaced: [], notes: [] };
  const files = new Set(manifest.rounds.at(-1)?.items.flatMap(evidenceFiles) ?? []);
  try {
    for (const file of files) await storeFile(manifest, folder, file, options, changes);
  } catch (error) {
    await takeBack(folder, changes);
    throw error;
  }
  return changes;
}

/** Remove what this build created: the folder is as its author left it. */
export async function takeBack(folder: string, changes: MediaChanges): Promise<void> {
  for (const file of changes.created) await rm(path.join(folder, file), { force: true });
}

async function storeFile(
  manifest: EvidenceManifest,
  folder: string,
  declared: string,
  options: { readonly keepStills: boolean },
  changes: MediaChanges,
): Promise<void> {
  const at = (file: string) => path.join(folder, file);
  /* A missing file and one that is no file are named by the check of the whole folder. */
  if (!(await statOrNull(at(declared)))?.isFile()) return;
  const become = async (from: string, to: string, why: string) => {
    await keepOwner(at(to), await stat(folder));
    if (!changes.created.includes(to)) changes.created.push(to);
    changes.replaced.push(from);
    changes.notes.push(`${from} → ${to}: ${why}`);
    rename(manifest, from, to);
  };

  let file = declared;
  const head = new Uint8Array(
    await Bun.file(at(file)).slice(0, HEAD_BYTES).arrayBuffer(),
  );
  const really = sniffMediaBytes(head);
  const said = extensionOf(file) === 'jpeg' ? 'jpg' : extensionOf(file);
  const media = evidenceMediaOf(file)?.media;
  if (
    really !== null &&
    really !== said &&
    (media === 'image' || media === 'video') &&
    evidenceMediaOf(`x.${really}`) !== null
  ) {
    const honest = await freeName(folder, stemOf(file), really);
    await copyFile(at(file), at(honest));
    await become(file, honest, `the content is ${really}, the name said .${said}`);
    file = honest;
  }

  const size = await sizeOf(at(file));
  const kind = extensionOf(file);
  if (kind === 'png' || kind === 'jpg' || kind === 'jpeg') {
    if (options.keepStills) return;
    const target = await freeName(folder, stemOf(file), 'webp');
    const encoded = await encodeWebp(at(file), at(target));
    if ('reason' in encoded) {
      await rm(at(target), { force: true });
      changes.notes.push(`${file}: kept as it is, ${encoded.reason}`);
      return;
    }
    const smaller = await sizeOf(at(target));
    if (smaller >= size) return void (await rm(at(target), { force: true }));
    await become(
      file,
      target,
      `${size} → ${smaller} bytes, lossless, by ${encoded.encoder}`,
    );
    return;
  }

  const film = kind === 'mp4' || kind === 'webm' || kind === 'gif';
  const heavy = film && size > (evidenceMediaOf(file)?.max ?? 0);
  if (!isRecording(file) && !heavy) return;
  const target = await freeName(folder, stemOf(file), 'mp4');
  const encoded = await encodeMp4(
    at(file),
    at(target),
    heavy && kind !== 'gif' ? HEAVY_QUALITY : RECORDING_QUALITY,
  );
  if (!encoded.ok) {
    await rm(at(target), { force: true });
    throw new Error(
      `evidence-recording-not-encoded: ${file}: ffmpeg could not make an mp4 of it: ${encoded.reason}`,
    );
  }
  await become(file, target, `${size} → ${await sizeOf(at(target))} bytes, H.264`);
}
