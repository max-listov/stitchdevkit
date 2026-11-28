/** Pure Node filesystem helpers with zero external package dependencies. */
export { mkdirExactMode } from './exact-mode-directory.ts';
export { writeFileExactMode } from './exact-mode-file.ts';
export {
  ignoreMissing,
  isMissing,
  lstatOrNull,
  orNullWhenAbsent,
  orNullWhenAbsentSync,
  type Presence,
  presenceOf,
  presenceOfSync,
  readDirentsOrEmpty,
  readDirentsOrNull,
  readdirOrEmpty,
  readdirOrEmptySync,
  readdirOrNull,
  readlinkOrNull,
  readTextOrNull,
  readTextOrNullSync,
  statOrNull,
} from './fs-presence.ts';
