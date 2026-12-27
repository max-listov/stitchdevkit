/**
 * Program identity shared by `STITCHKIT_STEPS` and `~/.config/stitchmux/programs`.
 * Kept in its own zero-import leaf so node installers do not pull CLI step specs or quality modules.
 */
export const DEVKIT_PROGRAM = {
  name: 'devkit',
  title: 'DevKit',
} as const;
