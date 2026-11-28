import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';

const tempRoot = temporaryRoots();

/** Only the two fields this suite follows; everything else in the file is its owner's. */
const DeclarationShape = z.object({
  binding: z.object({ descriptorPath: z.string(), socketPath: z.string() }),
});

type PublishedService = {
  service: string;
  descriptor: boolean;
  declaration: boolean;
  /** Where the declaration says its descriptor is, and whether that file is there. */
  boundDescriptor: string | null;
  boundDescriptorExists: boolean;
  /** The door the declaration names, whose existence cannot be asked yet. */
  boundSocket: string | null;
};

/**
 * What this install published, per service, read from the files rather than from
 * the receipt.
 *
 * Two files make a service: `<name>.descriptor.json` says what it is, `<name>.json`
 * binds it to a socket and is what the wire agent's configuration lists. Reading
 * only the names of the descriptors answers "is the service mentioned", and a
 * service can be mentioned and still be unreachable — the descriptor present, the
 * binding absent, the agent never having heard of it. So completeness is what is
 * read here, and the declaration's own `descriptorPath` is followed to a file
 * rather than trusted as a string: a path that points at nothing is the same
 * unreachable service written a third way.
 */
async function publishedServices(
  targetRoot: string,
  platform: NodeJS.Platform,
  homeDirectory: string,
): Promise<PublishedService[]> {
  const serviceRoot = hostAppsPlatformPaths({
    platform,
    homeDirectory,
    targetRoot,
  }).serviceRoot;
  const entries = await readdir(serviceRoot).catch(() => []);
  const names = [
    ...new Set(
      entries
        .filter((entry) => entry.endsWith('.json'))
        .map((entry) => entry.replace(/(\.descriptor)?\.json$/, '')),
    ),
  ].sort();
  const services: PublishedService[] = [];
  for (const service of names) {
    const descriptorPath = path.join(serviceRoot, `${service}.descriptor.json`);
    const declarationPath = path.join(serviceRoot, `${service}.json`);
    const descriptor = (await stat(descriptorPath).catch(() => null)) !== null;
    const declarationText = await readFile(declarationPath, 'utf8').catch(() => null);
    let bound: string | null = null;
    let socket: string | null = null;
    if (declarationText !== null) {
      const parsed = DeclarationShape.safeParse(JSON.parse(declarationText));
      if (parsed.success) {
        bound = parsed.data.binding.descriptorPath;
        socket = parsed.data.binding.socketPath;
      }
    }
    services.push({
      service,
      descriptor,
      declaration: declarationText !== null,
      boundDescriptor: bound,
      boundDescriptorExists:
        bound === null
          ? false
          : (await stat(
              /* Already rooted when the install staged into a target root. */
              bound.startsWith(targetRoot)
                ? bound
                : path.join(targetRoot, bound.replace(/^\//, '')),
            ).catch(() => null)) !== null,
      boundSocket: socket,
    });
  }
  return services;
}

async function install(platform: NodeJS.Platform) {
  const targetRoot = await tempRoot.shortRoot('s');
  const homeDirectory = '/Users/example';
  /*
   * Both services are declared, because a node that declares neither publishes
   * nothing and two empty sets agree about everything. The fixture has to be a
   * node that wants these services in order for their composition to be a fact
   * this suite can read.
   */
  const nodeConfigFile = '/etc/stitchwire/node.json';
  /* The wire agent's configuration is the node's, not ours: the install lists its
   * declarations in a file that already exists, and refuses when it does not. */
  await mkdir(path.join(targetRoot, 'etc/stitchwire'), { recursive: true });
  await writeFile(
    path.join(targetRoot, 'etc/stitchwire/node.json'),
    `${JSON.stringify({ node: 'node-alpha', services: { descriptors: [] } }, null, 2)}\n`,
  );
  await installHostApps({
    packageRoot: path.resolve(import.meta.dir, '../..'),
    targetRoot,
    platform,
    homeDirectory,
    nodeId: 'node-alpha',
    observationService: { nodeConfigFile, callers: ['reader-one'] },
    runtimeOwnerService: {
      nodeConfigFile,
      callers: [
        { caller: 'reader-one', scopes: ['runtime-read'], targets: ['example-app'] },
      ],
    },
    /* This suite is about which services land, not about the bytes that serve them. */
    buildBinary: async (_source, destination) => {
      await writeFile(destination, '#!/bin/sh\nexit 0\n');
    },
  });
  return {
    targetRoot,
    services: await publishedServices(targetRoot, platform, homeDirectory),
  };
}

/*
 * Three defects of one class were found in one day, each in a different file, and
 * each only because somebody ran the product on a Mac by hand: a fixture built from
 * Linux path literals, a loader naming `libc.so.6` with no Darwin branch, and an
 * installer that handed Darwin `null` where it needed a path. In all three the
 * platform-resolving mechanism already existed a few lines away.
 *
 * So this suite does not check paths — they are legitimately different per platform —
 * and it does not forbid `null`, which is the right answer where a service genuinely
 * should not exist. It checks COMPOSITION, because what lied in every case was a
 * silent difference in it, visible only to whoever compared both sides. And
 * composition is per service and not per name: a Mac that carried the descriptor
 * and not the binding presented the same name as Linux while its wire agent still
 * refused the call, so a check reading names alone would have agreed with the
 * platform that was broken.
 */
describe('the services an install publishes', () => {
  test('are complete on each platform — a name without its binding is half a service', async () => {
    const [linux, darwin] = await Promise.all([install('linux'), install('darwin')]);
    const platforms = [
      { platform: 'linux', ...linux },
      { platform: 'darwin', ...darwin },
    ];
    for (const { platform, targetRoot, services } of platforms) {
      for (const service of services) {
        if (!service.descriptor || !service.declaration) {
          throw new Error(
            `${platform} published half of ${service.service}: descriptor ` +
              `${service.descriptor ? 'present' : 'MISSING'}, declaration ` +
              `${service.declaration ? 'present' : 'MISSING'}`,
          );
        }
        if (!service.boundDescriptorExists) {
          throw new Error(
            `${platform}: the declaration of ${service.service} binds ` +
              `${service.boundDescriptor ?? '(no path)'}, which is not a file`,
          );
        }
        /*
         * The other half, and it catches what the files alone cannot.
         *
         * Both files can be present, both names can match across platforms, and the
         * service can still be unreachable because the door named inside the
         * declaration belongs to another platform: a Mac declared its socket under
         * `/run/stitchdevkit`, a directory that does not exist there, while the
         * service was listening in the application's own run root. Existence of the
         * socket cannot be asked at install time — the service may not be up yet —
         * but belonging to this installation's root can be asked always, and it is
         * the property that was violated.
         */
        if (
          service.boundSocket === null ||
          !service.boundSocket.startsWith(`${targetRoot}/`)
        ) {
          throw new Error(
            `${platform}: the declaration of ${service.service} names the socket ` +
              `${service.boundSocket ?? '(no path)'}, which is outside this ` +
              `installation's root ${targetRoot} — a door on another platform`,
          );
        }
      }
    }
  });

  test('are the same set on Darwin as on Linux, and a difference names what is missing', async () => {
    const [linux, darwin] = await Promise.all([install('linux'), install('darwin')]);
    const names = (services: PublishedService[]) => services.map((one) => one.service);
    const missingOnDarwin = names(linux.services).filter(
      (one) => !names(darwin.services).includes(one),
    );
    const extraOnDarwin = names(darwin.services).filter(
      (one) => !names(linux.services).includes(one),
    );
    /*
     * Named in the failure rather than left to a set diff the reader performs: the
     * question "which service is a Mac missing" is the whole content of this failure.
     */
    if (missingOnDarwin.length > 0 || extraOnDarwin.length > 0) {
      throw new Error(
        'the two platforms declare different service sets — missing on Darwin: ' +
          `${missingOnDarwin.join(', ') || '(none)'}; declared only on Darwin: ` +
          `${extraOnDarwin.join(', ') || '(none)'}; Linux declared: ${names(linux.services).join(', ')}`,
      );
    }
    expect(names(darwin.services)).toEqual(names(linux.services));
    /*
     * And the set is not empty, because two empty sets are equal and prove nothing.
     * A refusal that passes by measuring nothing is the failure this repository keeps
     * finding in its own tests.
     */
    expect(linux.services.length).toBeGreaterThan(0);
  });

  test('a service the node does not declare leaves neither file behind', async () => {
    const targetRoot = await tempRoot('devkit-apps-none-');
    const homeDirectory = '/Users/example-user';
    await installHostApps({
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      platform: 'linux',
      homeDirectory,
      nodeId: 'node-alpha',
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
    });
    /*
     * A descriptor with no binding is the shape that cost a wave: it satisfies any
     * reader that asks "is this service mentioned" while the agent that dispatches
     * the call never sees it. A node that offers no such service says nothing at all.
     */
    expect(await publishedServices(targetRoot, 'linux', homeDirectory)).toEqual([]);
  });
});
