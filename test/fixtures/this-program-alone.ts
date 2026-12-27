import {
  type InstalledSystem,
  installedSystemHere,
} from '../../scripts/release/installed-program.ts';

export const THIS_SYSTEM: InstalledSystem = installedSystemHere();

/**
 * What a test gives `assemblePublicRelease` to get the program of this computer alone and to ask nothing of the
 * network: the programs for other computers say nothing more about the release.
 */
export const THIS_PROGRAM_ALONE = {
  systems: [THIS_SYSTEM],
  bunLicense: 'the license of Bun\n',
};
