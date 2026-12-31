import type { z } from 'zod';
import {
  contractGitSha,
  contractNonEmptyString,
  contractNonNegInt,
  contractString,
  contractUtcInstant,
} from '../contract/node-contract-primitives.ts';
import {
  contractArray,
  contractNullable,
  contractObject,
  contractOptional,
} from '../contract/node-contract-shape.ts';
import { NodeReleaseCommitContract } from './commit-contract.ts';

const UpcomingUnitContract = contractObject({
  /** The `releaseUnits` that come out together; empty for a project that declares none. */
  units: contractArray(contractNonEmptyString(128)),
  /** The last release: the tag of a package, the deployment of an application. */
  released: contractObject({
    version: contractNullable(contractNonEmptyString(128)),
    sha: contractGitSha(),
    at: contractUtcInstant(),
  }),
  /** Commits since then that touch what ships; `null` when the checkout went another way. */
  commitCount: contractNullable(contractNonNegInt()),
  /** The newest 50 of them, when the texts of one project were asked for. */
  commits: contractOptional(contractArray(NodeReleaseCommitContract)),
  /** What the changelog says now and did not say in that release, the newest first; uncommitted words too. */
  sections: contractArray(
    contractObject({
      /** A version, or `Unreleased`. */
      version: contractNonEmptyString(128),
      date: contractNullable(contractNonEmptyString(32)),
      summary: contractNullable(contractString()),
      /** The whole text, when the texts of one project were asked for. */
      notes: contractOptional(contractString()),
    }),
  ),
});

/** A project of this machine with changes nobody has released. */
const UpcomingReleaseContract = contractObject({
  project: contractNonEmptyString(200),
  productName: contractNullable(contractNonEmptyString(200)),
  repository: contractNullable(contractNonEmptyString(256)),
  /** The checkout the answer was read from. */
  directory: contractNonEmptyString(4_096),
  parts: contractArray(UpcomingUnitContract),
  /** The tasks closed since the last release, the newest first and 100 at most. */
  closedTasks: contractArray(
    contractObject({
      name: contractNonEmptyString(512),
      title: contractNonEmptyString(1_024),
      completed: contractNullable(contractNonEmptyString(64)),
    }),
  ),
  /** What could not be read, when something could not. */
  problem: contractNullable(contractString()),
});
export type UpcomingRelease = z.infer<typeof UpcomingReleaseContract.writer>;

export const UpcomingReleasesContract = contractObject({
  releases: contractArray(UpcomingReleaseContract),
  /** Why the projects of this machine are not known, when they are not: an empty list then says nothing. */
  problem: contractNullable(contractString()),
});
export type UpcomingReleases = z.infer<typeof UpcomingReleasesContract.writer>;
