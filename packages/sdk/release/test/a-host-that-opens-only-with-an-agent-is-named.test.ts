import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  describeReleaseHosts,
  inspectReleaseHosts,
  ReleaseHostsSchema,
} from '../src/node/release-hosts.ts';

const roots = temporaryRoots();

async function machine(bound: Record<string, string>) {
  const root = await roots('release-hosts-');
  for (const [project, node] of Object.entries(bound)) {
    const directory = path.join(root, 'deployments', project);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'production.json'),
      JSON.stringify({
        schema: 'deployment-binding/v1',
        project,
        environment: 'production',
        node,
      }),
    );
  }
  /*
   * A stand-in that answers as ssh does: `keyed` accepts a key of the machine, `forwarded` only an
   * agent, `gone` nobody, `refusing` lets in and fails the command, `here` is this machine. An open
   * master would let anybody in, so a call that may join one is let in everywhere.
   */
  const ssh = path.join(root, 'ssh');
  await writeFileExactMode(
    ssh,
    `#!/bin/sh
all="$*"
case "$all" in
  *" -G "*)
    case "$all" in *" here") echo "hostname 127.0.0.1";; *) echo "hostname 192.0.2.1";; esac
    exit 0;;
esac
case "$all" in *"-o ControlPath=none"*) ;; *) exit 0;; esac
case "$all" in
  *"-- keyed true") exit 0;;
  *"-- refusing true") exit 1;;
  *"-- forwarded true")
    case "$all" in *IdentityAgent=none*) ;; *) exit 0;; esac;;
esac
echo "banner" >&2
echo "root@192.0.2.1: Permission denied (publickey)." >&2
exit 255
`,
    { mode: 0o755 },
  );
  return { policyDirectory: root, ssh };
}

test('each host is asked without an agent first, and the one that needs it is named with its projects', async () => {
  const found = await inspectReleaseHosts(
    await machine({
      shop: 'forwarded',
      blog: 'forwarded',
      site: 'keyed',
      wiki: 'refusing',
      desk: 'here',
      lost: 'gone',
    }),
  );
  const denied = 'root@192.0.2.1: Permission denied (publickey).';
  expect(ReleaseHostsSchema.parse(found).hosts).toEqual([
    { host: 'forwarded', projects: ['blog', 'shop'], entry: 'agent-only', said: denied },
    { host: 'gone', projects: ['lost'], entry: 'unreachable', said: denied },
    { host: 'here', projects: ['desk'], entry: 'this-machine', said: null },
    { host: 'keyed', projects: ['site'], entry: 'own-key', said: null },
    { host: 'refusing', projects: ['wiki'], entry: 'own-key', said: null },
  ]);
  const said = describeReleaseHosts(found);
  expect(said).toContain(
    '✗ forwarded (blog, shop): opens only while an ssh agent answers',
  );
  expect(said).toContain("sshAgent: 'none'");
  expect(said).toContain('✓ keyed (site): opens with a key of this machine');
});

test('a machine that releases nowhere has nothing to say about hosts', async () => {
  const found = await inspectReleaseHosts(await machine({}));
  expect(found.hosts).toEqual([]);
  expect(describeReleaseHosts(found)).toBe(
    'No project of this machine is bound to a host it releases to.',
  );
});
