/*
 * What `sysctl` of macOS says on stderr of a name its kernel does not have: `sysctl: unknown oid 'vm.example'`. It
 * exits 1 for that and for every other failure, so the text alone tells a figure that is not there from one that
 * could not be read.
 */
const UNKNOWN_NAME = /^sysctl: unknown oid '[^']+'/mu;

export const isUnknownSysctlName = (stderr: string): boolean => UNKNOWN_NAME.test(stderr);
