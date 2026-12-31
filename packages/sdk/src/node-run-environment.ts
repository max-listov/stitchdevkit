/** The variable that tells a process which run it was admitted to. A leaf, so any scope that admits a run can set it. */
export const NODE_RUN_ENVIRONMENT = 'DEVKIT_NODE_RUN';

/** The same on a machine without budgets: the live run place an ancestor holds. */
export const NODE_RUN_QUEUE_ENVIRONMENT = 'DEVKIT_NODE_RUN_QUEUE';
/** Names the open file in which a run that slept in the line left what it knew (`command-rest.ts`). */
export const RUN_REST_ENVIRONMENT = 'STITCHDEVKIT_RUN_REST';

/** Comma-separated shared resources (`--needs`) already serialized for this admitted run. */
export const NODE_RUN_NEEDS_ENVIRONMENT = 'DEVKIT_RUN_NEEDS';
