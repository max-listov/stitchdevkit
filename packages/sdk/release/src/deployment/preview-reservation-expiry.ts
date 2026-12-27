import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseEphemeralDatabaseContext } from '../contract/database-adapters.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { probeLocalPort } from '../node/local-port-ownership.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  type DeploymentDatabaseDebt,
  deploymentDatabaseDebts,
  releaseDeploymentDatabase,
} from './database.ts';
import { readDeploymentDatabases } from './database-registry.ts';
import {
  type DeploymentReservation,
  DeploymentReservationRegistrySchema,
} from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';
import { releaseIssuedDeploymentRoot } from './roots.ts';

/**
 * Take back what a preview did not give back.
 *
 * A run that died without cleaning up must not keep a port: the next run would
 * find the range shorter for no reason anybody could see, and the shortening
 * would look like a mystery rather than a leak. Reclaimed ports serve the same
 * quarantine as any other, because who held one changes nothing about the
 * caches pointing at it.
 *
 * What it could not give back is returned beside what it did. The sweep used to
 * return only the ports: run without a way to drop a database, it erased the
 * record of one it had not dropped, and the evidence of the debt died with the
 * row. Now the debt is half of the answer.
 *
 * A lapsed lease is not a stopped process. The sweep reaches the previews of every project
 * on the node, and a project that has not run its own cleanup yet still has its process
 * serving: giving back its port would hand that port to the next run, and giving back its
 * root would let another deployment write into a directory that process is using. So it
 * takes back what belongs to the project that runs it, whose retirement came first, and a
 * reservation of another project only when the node's catalog names no deployment under it
 * and nothing listens on any port it holds. The catalog alone was not that proof: a release
 * starts its process before it registers it, so one that stopped between the two left a
 * serving preview no catalog names. Its ports are what such a process holds, so a port that
 * is listened on — or a port table that cannot be read — keeps the reservation for its owner's
 * own cleanup. A registered preview of another project is collected by that project.
 */
export async function expirePreviewReservations(input: {
  stateRoot: string;
  now?: () => Date;
  /** The project that runs the sweep. */
  projectId: string;
  /** Every deployment the node's catalog names, whichever project it belongs to. */
  registered: readonly ReleaseObservationIdentity[];
  /** Whether anyone listens on a port; the kernel's table by default, and a rejection keeps the port. */
  probe?: (port: number) => Promise<'free' | 'occupied'>;
  /**
   * How one project drops a database it was given, and which project that is.
   *
   * The pair is the point. This sweep reaches expired previews of *every*
   * project on the node and holds at most one project's capability, so a
   * capability without the name it belongs to would be aimed at whatever
   * identity the sweep happened to reach. Rows of other projects are left
   * exactly as they are — each project collects its own when it next runs —
   * rather than being marked failed on their owner's behalf.
   */
  releaseDatabase?: {
    projectId: string;
    release: (context: ReleaseEphemeralDatabaseContext) => Promise<void>;
  };
  /**
   * Expired previews whose retirement stopped part way and still holds them.
   *
   * Their route or process may still be live, so their port, root and database
   * stay with them until the retirement that names its stopped step completes;
   * reclaiming the port under a serving process would hand it to the next run.
   */
  holding?: readonly ReleaseObservationIdentity[];
}): Promise<PreviewExpiry> {
  const expired = await expirePreviewPorts(input);
  /*
   * The port was already given back; the root was not. So a run that died left
   * a directory the registry still called owned — adopted by the next preview
   * with the same key, which is bytes from a dead run under a live deployment,
   * or kept forever if that preview never came.
   *
   * Outside the reservations lock, because it takes the roots lock: two locks
   * held at once in one order is the half of a deadlock somebody else completes.
   */
  for (const identity of [
    ...new Map(
      expired.map((entry) => [canonicalJson(entry.identity), entry.identity]),
    ).values(),
  ]) {
    await releaseIssuedDeploymentRoot({
      stateRoot: input.stateRoot,
      identity,
      ...(input.now ? { now: input.now } : {}),
    });
    /*
     * And the database, which is the binding that keeps costing after the run
     * is gone. The consumer's `release` is supplied by the caller that knows
     * the project; a node sweeping on a timer has only the record, so it
     * forgets the row and says what it could not drop rather than pretending.
     */
    const capability =
      input.releaseDatabase?.projectId === identity.projectId
        ? input.releaseDatabase?.release
        : undefined;
    await releaseDeploymentDatabase({
      stateRoot: input.stateRoot,
      identity,
      ...(capability ? { release: capability } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }
  return {
    reclaimed: expired,
    owed: await deploymentDatabaseDebts({
      registry: await readDeploymentDatabases(input.stateRoot),
    }),
  };
}

/** What the sweep took back, and what it found it could not. */
interface PreviewExpiry {
  reclaimed: DeploymentReservation[];
  owed: DeploymentDatabaseDebt[];
}

async function expirePreviewPorts(input: {
  stateRoot: string;
  now?: () => Date;
  projectId: string;
  registered: readonly ReleaseObservationIdentity[];
  probe?: (port: number) => Promise<'free' | 'occupied'>;
  holding?: readonly ReleaseObservationIdentity[];
}): Promise<DeploymentReservation[]> {
  const held = new Set((input.holding ?? []).map((identity) => canonicalJson(identity)));
  const registered = new Set(input.registered.map((identity) => canonicalJson(identity)));
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-reservations',
    },
    async () => {
      const now = input.now ?? (() => new Date());
      const nowMs = now().getTime();
      const registry = await readDeploymentReservations(input.stateRoot);
      const lapsed = registry.reservations.filter(
        (entry) =>
          entry.expiresAt !== null &&
          new Date(entry.expiresAt).getTime() <= nowMs &&
          !held.has(canonicalJson(entry.identity)) &&
          (entry.identity.projectId === input.projectId ||
            !registered.has(canonicalJson(entry.identity))),
      );
      /*
       * Another project's deployment the catalog does not name is let go only when none of its
       * ports is listened on: one listening port is a process that may still serve, and the whole
       * deployment stays with it.
       */
      const probe = input.probe ?? probeLocalPort;
      const serving = new Set<string>();
      for (const entry of registry.reservations) {
        const key = canonicalJson(entry.identity);
        if (entry.identity.projectId === input.projectId || serving.has(key)) continue;
        if (!lapsed.some((candidate) => canonicalJson(candidate.identity) === key))
          continue;
        // tolerates: a port table that cannot be read; the port is kept, never read as free.
        const free = await probe(entry.port).then(
          (state) => state === 'free',
          () => false,
        );
        if (!free) serving.add(key);
      }
      const expired = lapsed.filter(
        (entry) => !serving.has(canonicalJson(entry.identity)),
      );
      if (expired.length === 0) return [];
      const expiredKeys = new Set(expired.map((entry) => canonicalJson(entry)));
      await writeDeploymentReservationRegistryUnderLock(
        input.stateRoot,
        DeploymentReservationRegistrySchema.parse({
          ...registry,
          revision: registry.revision + 1,
          reservations: registry.reservations.filter(
            (entry) => !expiredKeys.has(canonicalJson(entry)),
          ),
          quarantined: [
            ...registry.quarantined,
            ...expired.map((entry) => ({
              port: entry.port,
              releasedAt: now().toISOString(),
            })),
          ].sort((left, right) => left.port - right.port),
        }),
      );
      return expired;
    },
  );
}
