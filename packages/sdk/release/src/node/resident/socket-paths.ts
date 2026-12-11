/** Root runtime directory for resident DevKit Unix sockets on Linux (`0750 root:stitchdevkit-read`). */
export const RESIDENT_RUN_ROOT = '/run/stitchdevkit';

/** Private root-only directory for StitchWire owner Unix sockets on Linux (`0700 root:root`). */
export const RESIDENT_WIRE_SOCKET_DIR = `${RESIDENT_RUN_ROOT}/wire`;
