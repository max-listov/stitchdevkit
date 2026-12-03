import { expect } from 'bun:test';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ARTIFACT_STREAM_SCRIPT } from '../src/transports/artifact-delivery.ts';
import { targetSsh } from '../src/transports/target-ssh.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

const tempRoot = temporaryRoots();

/*
 * The producer is bsdtar, as on a Mac, and the node GNU tar, as on a Linux node. An extended
 * attribute is set on every file, as macOS sets `com.apple.provenance`; on Linux bsdtar writes
 * a `user.*` one into the same kind of pax header (`LIBARCHIVE.xattr.<name>`) and GNU tar knows
 * neither.
 */
const producerTest = testRequiring(
  missingFrom(needs.linux(), needs.command('bsdtar'), needs.command('python3')),
);

const WARNING = 'Ignoring unknown extended header keyword';
/** The negative control: the stream without the attribute flags, as bsdtar was given it before. */
const WITHOUT_ATTRIBUTE_FLAGS =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a bash expansion of the positional parameters, not a template
  'set -o pipefail; COPYFILE_DISABLE=1 tar -cf - -C "$1" --null -T "$2" | "${@:3}"';

async function world() {
  const root = await tempRoot('artifact-attributes-');
  const artifact = path.join(root, 'artifact');
  await mkdir(path.join(artifact, 'media'), { recursive: true });
  const files = {
    'index.html': '<!doctype html><title>site</title>\n',
    'media/film.bin': 'x'.repeat(4096),
    'run.sh': '#!/bin/sh\necho run\n',
  };
  for (const [name, text] of Object.entries(files))
    await writeFile(path.join(artifact, name), text);
  await chmod(path.join(artifact, 'run.sh'), 0o755);
  await requireProcess(
    [
      'python3',
      '-c',
      "import os, sys\nfor f in sys.argv[1:]: os.setxattr(f, 'user.provenance', b'\\x01\\x02')",
      ...Object.keys(files).map((name) => path.join(artifact, name)),
    ],
    root,
  );
  const names = path.join(root, 'names');
  await writeFile(
    names,
    Object.keys(files)
      .map((name) => `${name}\0`)
      .join(''),
  );
  /* The producer's `tar` is bsdtar. */
  const producerBin = path.join(root, 'producer-bin');
  await mkdir(producerBin);
  await symlink(Bun.which('bsdtar') ?? 'bsdtar', path.join(producerBin, 'tar'));
  /* `ssh <options> -- <host> <command>`: the node's shell, whose `tar` is the system's GNU tar. */
  const ssh = path.join(root, 'ssh');
  await writeFile(ssh, openSshStandIn('shift\nexec env PATH=/usr/bin:/bin bash -c "$*"'));
  await chmod(ssh, 0o755);
  return { root, artifact, names, producerBin, ssh, files };
}

async function stream(
  w: Awaited<ReturnType<typeof world>>,
  script: string,
  destination: string,
) {
  await mkdir(destination);
  const unpack = await targetSsh({
    ssh: w.ssh,
    target: { sshHost: 'node.invalid' },
    remote: `tar -xf - --no-same-owner -C '${destination}'`,
  });
  return runProcess(
    [
      'bash',
      '-c',
      script,
      'artifact-delivery',
      w.artifact,
      w.names,
      unpack.command,
      ...unpack.args,
    ],
    w.root,
    {
      environmentWith: {
        PATH: `${w.producerBin}:${Bun.env.PATH ?? '/usr/bin:/bin'}`,
      },
    },
  );
}

producerTest(
  'a stream from bsdtar carries no attribute of its files, and the node says nothing about one',
  async () => {
    const w = await world();
    const delivered = path.join(w.root, 'delivered');
    const result = await stream(w, ARTIFACT_STREAM_SCRIPT, delivered);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain(WARNING);
    for (const [name, text] of Object.entries(w.files)) {
      expect(await readFile(path.join(delivered, name), 'utf8')).toBe(text);
      expect((await stat(path.join(delivered, name))).mode & 0o777).toBe(
        (await stat(path.join(w.artifact, name))).mode & 0o777,
      );
    }
    const attributes = await runProcess(
      [
        'python3',
        '-c',
        'import os, sys\nprint(sum(len(os.listxattr(f)) for f in sys.argv[1:]))',
        ...Object.keys(w.files).map((name) => path.join(delivered, name)),
      ],
      w.root,
    );
    expect(attributes.stdout).toBe('0');

    /* The command before, on the same files: one warning for each of them. */
    const before = await stream(w, WITHOUT_ATTRIBUTE_FLAGS, path.join(w.root, 'before'));
    expect(before.exitCode).toBe(0);
    expect(
      before.stderr.split('\n').filter((line) => line.includes(WARNING)),
    ).toHaveLength(Object.keys(w.files).length);
  },
);
