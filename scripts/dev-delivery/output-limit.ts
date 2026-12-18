/**
 * The most output a dev-delivery command keeps. Its own module because the remote runner, bundled
 * and run on another node without `node_modules`, imports it: taken from `pack.ts` it would carry
 * the packer's whole import graph into that bundle, a native parser binding included.
 */
export const OUTPUT_LIMIT = 4 * 1024 * 1024;
