import type { z } from 'zod';
import {
  contractNonEmptyString,
  contractString,
} from '../contract/node-contract-primitives.ts';
import {
  contractArray,
  contractNullable,
  contractObject,
} from '../contract/node-contract-shape.ts';

/** One package in one manifest of a project of this machine. */
const PackageUseContract = contractObject({
  project: contractNonEmptyString(200),
  repository: contractNullable(contractNonEmptyString(256)),
  /** The directory of the manifest that declares it. */
  directory: contractNonEmptyString(4_096),
  package: contractNonEmptyString(214),
  /** What the manifest asks for, as it is written: a version, a range, `catalog:`, a file. */
  declared: contractNonEmptyString(4_096),
  /** The version that directory gets now; `null` when nothing is installed for it. */
  installed: contractNullable(contractNonEmptyString(128)),
});
export type PackageUse = z.infer<typeof PackageUseContract.writer>;

export const PackageUsesContract = contractObject({
  uses: contractArray(PackageUseContract),
  /** What could not be read, when something could not: what is absent from the list may then be there. */
  problem: contractNullable(contractString()),
});
export type PackageUses = z.infer<typeof PackageUsesContract.writer>;
