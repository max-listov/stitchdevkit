import { beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  assertReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
} from '../src/contract/environment.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import {
  nodeBindingEnvironment,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import {
  installActivationRoutes,
  restoreActivationRoutes,
} from '../src/engine/stages/activate-routes.ts';
import {
  type ManagedApplicationReleaseDeclaration,
  ManagedApplicationReleaseDeclarationSchema,
} from '../src/managed-application/managed-application-release-schema.ts';
import { NodeRouteDomainPolicySchema } from '../src/node/route/domain-policy.ts';
import type { NginxFragmentDriver } from '../src/node/route/driver.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import {
  application,
  LOOPBACK,
  managedBaseProject,
  threeRoleApplication,
} from './fixtures/application-roles-world.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

let shared: Awaited<ReturnType<typeof createReleaseFixture>> | null = null;

beforeAll(async () => {
  shared = await createReleaseFixture();
});

const baseProject = () => managedBaseProject(shared);

/**
 * The whole chain, in one pass, because every link of it existed already and
 * the chain did not.
 *
 * The node reserved a port for each declared name and filed ownership of it.
 * Then `runRelease` took `runtimeRoot` out of the binding and dropped the rest:
 * `nodeBindingEnvironment` was reachable only from a test, the binding
 * environment filter discarded any name that was not a state root, and route
 * activation was handed a literal `reservedPort: null`. So the registry claimed
 * a port, the role listened on whatever its own configuration said, and nginx
 * agreed with the configuration rather than with the registry.
 *
 * Nothing failed. The variable was supplied, the process started, the probe
 * answered whatever was actually listening — which is why this needs a test
 * that follows the number all the way to the bytes nginx reads.
 */
describe('the port the node issued is the port that is used', () => {
  const INCLUDE_ROOT = '/etc/stitchdevkit/nginx';
  function ownershipFor(identity: ReleaseObservationIdentity) {
    return {
      includeRoot: INCLUDE_ROOT,
      exposureAddresses: { public: '0.0.0.0', tailnet: '100.64.0.1' },
      credentialRoots: [],
      domainPolicies: placements.map(({ domain }) =>
        NodeRouteDomainPolicySchema.parse({ identity, domains: [domain] }),
      ),
    };
  }

  function nginx() {
    const files = new Map<string, string>();
    const driver: NginxFragmentDriver = {
      async readFragment(file: string) {
        return files.get(file) ?? null;
      },
      async writeFragment(file: string, contents: string) {
        files.set(file, contents);
      },
      async removeFragment(file: string) {
        files.delete(file);
      },
      async effectiveConfig() {
        return { status: 'ok', text: 'server { listen 8080; }\n' };
      },
      async test() {
        return { ok: true };
      },
      async reload() {},
    };
    return { files, driver };
  }

  function routedApplication(): ManagedApplicationReleaseDeclaration {
    const declaration = application(threeRoleApplication());
    return ManagedApplicationReleaseDeclarationSchema.parse({
      ...declaration,
      /* Roles only: the names come from the passport's placements, the ports from the node. */
      routes: [
        { id: 'web', targetId: 'web' },
        { id: 'admin', targetId: 'admin' },
      ],
    });
  }

  /* The ports a node issued these roles, for the routes of a release that holds them. */
  const ISSUED_PORTS = { WEB_PORT: '41000', ADMIN_PORT: '41001' };
  const placements = [
    {
      domain: 'shop.example.invalid',
      environment: 'production',
      target: 'web',
      servedPort: null,
    },
    {
      domain: 'admin.example.invalid',
      environment: 'production',
      target: 'admin',
      servedPort: null,
    },
  ];

  test('two roles get two ports, and both reach the process and the fragment', async () => {
    const fixture = await createReleaseFixture();
    const node = path.join(fixture.root, 'issued-node-state');
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });

    const binding = await resolveNodeBinding({
      placements,
      project: {
        ...release.project,
        runtimeRoot: undefined,
        deployment: { deploymentId: 'primary', environment: 'production' },
      },
      sha: fixture.sha,
      nodeStateRoot: node,
      nodeRuntimeBase: path.join(fixture.root, 'issued-deployments'),
    });
    const issuedPorts = nodeBindingEnvironment(binding);
    const web = issuedPorts.WEB_PORT;
    const admin = issuedPorts.ADMIN_PORT;
    if (!web || !admin) throw new Error('the node issued a port for each listener');
    /* Two names, two numbers: not one port answering for both roles. */
    expect(web).not.toBe(admin);

    /*
     * Half one. Each role's binding environment carries its own port — the
     * filter used to drop the name entirely, so the process received nothing.
     */
    const environmentOf = (processName: string) =>
      getReleaseProcessBindingEnvironment(release.project, processName, {
        sha: fixture.sha,
        releaseRoot: path.join(fixture.root, 'releases', fixture.sha),
        stateRoot: path.join(fixture.root, 'state'),
        issuedPorts,
      });
    expect(environmentOf('shop-web').WEB_PORT).toBe(web);
    expect(environmentOf('shop-web').ADMIN_PORT).toBeUndefined();
    expect(environmentOf('shop-admin').ADMIN_PORT).toBe(admin);
    /* A role that opens no port receives none, which is a complete answer. */
    expect(environmentOf('shop-worker').WEB_PORT).toBeUndefined();

    /*
     * Half two. The fragment nginx reads names the port the node holds: the route
     * of each role points at the port the node issued it, the same number the
     * process receives. The two halves of the old failure meet here: the registry's
     * number and the rendered number are the same fact read twice.
     */
    const host = nginx();
    const outcomes = await installActivationRoutes({
      identity,
      manifest: {
        routes:
          createProductionRuntimeManifest({
            project: {
              ...release.project,
              deployment: { deploymentId: 'primary', environment: 'production' },
            },
            repositoryId: 'owner/shop',
            placements,
            issuedPorts: issuedPorts,
            releaseSha: fixture.sha,
            previousSha: null,
          })?.routes ?? [],
      },
      issuedPorts,
      ownership: ownershipFor(identity),
      driver: host.driver,
      stateRoot: node,
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['installed', 'installed']);

    const rendered = [...host.files.values()].join('\n');
    expect(rendered).toContain(`${LOOPBACK}:${web}`);
    expect(rendered).toContain(`${LOOPBACK}:${admin}`);
    /* And the numbers are the node's: issued from its range, in the order of the names. */
    expect([admin, web]).toEqual(['41000', '41001']);

    /* Routes the supervisor moves through the node's switch are sent to the switch, by name. */
    const behind = nginx();
    const routes =
      createProductionRuntimeManifest({
        project: {
          ...release.project,
          deployment: { deploymentId: 'primary', environment: 'production' },
        },
        repositoryId: 'owner/shop',
        placements,
        issuedPorts,
        releaseSha: fixture.sha,
        previousSha: null,
      })?.routes ?? [];
    const switched = await installActivationRoutes({
      identity,
      manifest: { routes },
      issuedPorts,
      upstreams: { listen: `${LOOPBACK}:39280`, routes: routes.map((route) => route.id) },
      ownership: ownershipFor(identity),
      driver: behind.driver,
      stateRoot: node,
    });
    expect(switched.map((outcome) => outcome.status)).toEqual(['installed', 'installed']);
    const throughSwitch = [...behind.files.values()].join('\n');
    expect(throughSwitch).toContain(`proxy_pass http://${LOOPBACK}:39280`);
    expect(throughSwitch).not.toContain(`${LOOPBACK}:${web}`);
    expect(throughSwitch).not.toContain(`${LOOPBACK}:${admin}`);
    expect(throughSwitch).toContain('proxy_set_header Host $host;');
  }, 120_000);

  /**
   * The node writes the fragment, so the node writes down what it wrote — and
   * the writing down may never fail the activation.
   *
   * A prior ownership snapshot must be readable before mutation. Recording
   * after verified installation is fail-open; these are different boundaries.
   */
  test('an unreadable registry refuses before changing a route', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    /*
     * A working state root — the install itself needs one — with the registry's
     * own file replaced by a directory. This refuses the ownership snapshot
     * before installation, so no empty registry may be invented from it.
     */
    const node = path.join(fixture.root, 'registry-blocked-node');
    await mkdir(path.join(node, 'runtime', 'routes.json'), { recursive: true });
    const host = nginx();

    await expect(
      installActivationRoutes({
        identity,
        manifest: {
          routes:
            createProductionRuntimeManifest({
              project: {
                ...release.project,
                deployment: { deploymentId: 'primary', environment: 'production' },
              },
              repositoryId: 'owner/shop',
              placements,
              issuedPorts: ISSUED_PORTS,
              releaseSha: fixture.sha,
              previousSha: null,
            })?.routes ?? [],
        },
        issuedPorts: {},
        ownership: ownershipFor(identity),
        driver: host.driver,
        stateRoot: node,
      }),
    ).rejects.toThrow('node-route-registry-unavailable');

    expect(host.files.size).toBe(0);
  }, 120_000);

  test('a post-reload registry write failure preserves the installed route and rollback', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    const manifest = createProductionRuntimeManifest({
      project: { ...release.project, deployment: identity },
      repositoryId: 'owner/shop',
      placements,
      issuedPorts: ISSUED_PORTS,
      releaseSha: fixture.sha,
      previousSha: null,
    });
    const route = manifest?.routes[0];
    if (!route) throw new Error('Fixture route missing');
    const node = path.join(fixture.root, 'registry-write-only-fault');
    const file = path.join(node, 'runtime', 'routes.json');
    await mkdir(path.dirname(file), { recursive: true });
    const before = JSON.stringify({ schema: 'node-routes/v1', revision: 0, routes: [] });
    await writeFile(file, before);
    const host = nginx();
    const original = writeFileAtomic;
    const write: typeof writeFileAtomic = async (target, bytes, options) => {
      if (target === file) throw new Error('injected-registry-writer-failure');
      return original(target, bytes, options);
    };
    mock.module('stitchkit/files', () => ({ writeFileAtomic: write }));
    const reload = spyOn(host.driver, 'reload');
    const diagnostics = spyOn(console, 'error');
    try {
      const outcomes = await installActivationRoutes({
        identity,
        manifest: { routes: [route] },
        issuedPorts: {},
        ownership: ownershipFor(identity),
        driver: host.driver,
        stateRoot: node,
      });
      expect(outcomes[0]).toMatchObject({
        status: 'installed',
        checkpoint: { registry: { previousRoutes: [] } },
      });
      expect(reload).toHaveBeenCalledTimes(1);
      expect([...host.files.values()].join('\n')).toContain('server');
      expect(await Bun.file(file).text()).toBe(before);
      expect(
        diagnostics.mock.calls.some(([label]) => label === 'node-route-record-failed'),
      ).toBeTrue();
      await restoreActivationRoutes({
        checkpoints: outcomes.flatMap((outcome) =>
          outcome.status === 'installed' ? [outcome.checkpoint] : [],
        ),
        driver: host.driver,
        stateRoot: node,
      });
      expect(host.files.size).toBe(0);
      expect(reload).toHaveBeenCalledTimes(2);
      expect(await Bun.file(file).text()).toBe(before);
    } finally {
      mock.module('stitchkit/files', () => ({ writeFileAtomic: original }));
      reload.mockRestore();
      diagnostics.mockRestore();
    }
  }, 120_000);

  /**
   * A rollback puts the previous nginx bytes back, and refuses if they do not
   * hold.
   */
  test('a rollback restores the previous fragments and verifies them once', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const identity = ReleaseObservationIdentitySchema.parse({
      schemaVersion: 1,
      projectId: release.project.id,
      deploymentId: 'primary',
      environment: 'production',
    });
    const node = path.join(fixture.root, 'rollback-node-state');
    const host = nginx();
    const outcomes = await installActivationRoutes({
      identity,
      manifest: {
        routes:
          createProductionRuntimeManifest({
            project: {
              ...release.project,
              deployment: { deploymentId: 'primary', environment: 'production' },
            },
            repositoryId: 'owner/shop',
            placements,
            issuedPorts: ISSUED_PORTS,
            releaseSha: fixture.sha,
            previousSha: null,
          })?.routes ?? [],
      },
      issuedPorts: {},
      ownership: ownershipFor(identity),
      driver: host.driver,
      stateRoot: node,
    });
    const checkpoints = outcomes.flatMap((outcome) =>
      outcome.status === 'installed' ? [outcome.checkpoint] : [],
    );
    expect(checkpoints).toHaveLength(2);
    /* The candidate's bytes are in the tree; the checkpoints hold what they replaced. */
    expect([...host.files.values()].join('\n')).toContain('server');

    await restoreActivationRoutes({ checkpoints, driver: host.driver });

    /* Nothing the candidate wrote survives a restore of what came before it. */
    expect([...host.files.values()].join('\n')).not.toContain('admin.example.invalid');
  }, 120_000);

  /**
   * Bytes that nginx will not accept are not a restoration. Publishing them
   * would trade the failed candidate's tree for one that does not parse.
   */
  test('a restore that does not verify refuses rather than reloading', async () => {
    const host = nginx();
    const checkpoints = [
      {
        file: path.join('/etc/nginx/stitchdevkit.d', 'restore-probe.conf'),
        previousContents: null,
      },
    ];
    host.driver.test = async () => ({ ok: false, message: 'unexpected end of file' });

    await expect(
      restoreActivationRoutes({ checkpoints, driver: host.driver }),
    ).rejects.toThrow('deployment-route-restore-unverifiable');
  });

  /**
   * The other direction: a binding that names a port other than the one the
   * registry owns is refused rather than started. Otherwise the check above
   * proves only that the happy path agrees with itself.
   */
  test('a binding environment that disagrees with the reservation is refused', () => {
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const releaseRoot = '/srv/shop/releases/abc';
    const stateRoot = '/srv/shop/state';
    const sha = 'a'.repeat(40);

    expect(() =>
      assertReleaseProcessBindingEnvironment(
        release.project,
        'shop-web',
        { sha, releaseRoot, stateRoot, issuedPorts: { WEB_PORT: '41000' } },
        {
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          DEVKIT_RELEASE_IDENTITY_FILE: `${releaseRoot}/.release/managed-application-runtime-passport.json`,
          WEB_PORT: '3000',
        },
      ),
    ).toThrow(/port environment differs from the port this node issued: WEB_PORT/);
  });

  /** A role that receives no port at all is the same defect, and is named too. */
  test('a binding that omits the issued port is refused, not silently started', () => {
    const release = boundManagedApplicationRelease({
      application: routedApplication(),
      project: baseProject(),
      observation: { deploymentId: 'primary', environment: 'production' },
    });
    const releaseRoot = '/srv/shop/releases/abc';
    const stateRoot = '/srv/shop/state';
    const sha = 'b'.repeat(40);

    expect(() =>
      assertReleaseProcessBindingEnvironment(
        release.project,
        'shop-web',
        { sha, releaseRoot, stateRoot, issuedPorts: { WEB_PORT: '41000' } },
        {
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: stateRoot,
          DEVKIT_RELEASE_IDENTITY_FILE: `${releaseRoot}/.release/managed-application-runtime-passport.json`,
        },
      ),
    ).toThrow(/WEB_PORT is absent, the reservation is 41000/);
  });
});
