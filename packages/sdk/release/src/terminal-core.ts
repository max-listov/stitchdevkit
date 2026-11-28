/** Internal build entry for the terminal reducer; no renderer or native binding. */
// biome-ignore lint/performance/noBarrelFile: The packer replaces this internal build entry with the private core bundle.
// biome-ignore lint/performance/noReExportAll: The internal bundle and its declarations retain the upstream core export contract.
export * from 'stitchkit-tui/core';
