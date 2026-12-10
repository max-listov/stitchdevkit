/**
 * The directories the Quality and portability tests make inside the package to be judged with its
 * own configuration. `.gitignore` names them as not source, and they come and go while other tests
 * walk or copy the tree: a walk that listed one and then opened a file in it finds nothing there.
 * Every test that reads the repository as a whole leaves them out before it looks.
 */
export const TRANSIENT_FIXTURE_DIRECTORY =
  /^\.(?:(?:quality|semantic|portability)-fixture|chromium-probe)-/u;
