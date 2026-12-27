import {
  PROCESS_NAME_ENVIRONMENT,
  PROCESS_NAME_LIMIT,
  PROCESS_NAMES_PLACE,
} from '../../../../src/process-names.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../../supervisor/launchd-labels.ts';

/** `stitchdevkit-launcher <option> <directory> <name>` makes the named runtimes and starts nothing. */
export const NAME_RUNTIMES_OPTION = '--name-runtimes';

/**
 * The part of the launcher that gives a job its name (`src/process-names.ts` has the why and the
 * layout). launchd tells a job its label in `XPC_SERVICE_NAME`, so a job is named without a word in
 * its plist, and one written by an earlier DevKit is named at its next start.
 *
 * - `bun` and `node` are the first ones on the `PATH` of the job, or the one its command names. A
 *   wrapper script or a shim is left as it is: it decides by its own name what to run.
 * - Bun runs as Node or as `bunx` when its own name ends so; such a name gets `-bun`.
 * - Node tools ask for a program whose name ends in `node` (Tauri takes any other for its own argument),
 *   so a long name is cut before `-node`, and a dot, after which they see an extension, is a dash.
 * - Beside the named file lie links under the usual names, `npm` and `npx` of that Node included: a
 *   program that starts tools with its own runtime puts the directory of `process.execPath` on `PATH`.
 *   They are links to the named file, because macOS names a process after the file a link leads to.
 * - The named file is a clone, not a hard link. A link changes the runtime itself (its link count and
 *   change time), and an update that verifies it at that moment refuses; and the system answers with
 *   any of the paths of a linked file when it is asked where a process runs from. A clone takes no
 *   space on APFS, and the signature is inside its bytes. Its time is the time of the runtime: another
 *   one is an upgrade, and the clone is made anew.
 * - A name is no reason not to start: whatever fails is said in the log of the job, and it runs under
 *   the name of the runtime.
 */
export const LAUNCHER_NAMES_SOURCE = `
#define NAMES_PLACE "/${PROCESS_NAMES_PLACE}/"

static char *concat(const char *a, const char *b, const char *c) {
  size_t length = strlen(a) + strlen(b) + strlen(c) + 1;
  char *joined = malloc(length);
  if (joined == NULL) {
    fprintf(stderr, "stitchdevkit-launcher: out of memory\\n");
    exit(126);
  }
  (void)strcpy(joined, a);
  (void)strcat(joined, b);
  (void)strcat(joined, c);
  return joined;
}

static int ends_with(const char *text, const char *end) {
  size_t length = strlen(text);
  size_t tail = strlen(end);
  return length >= tail && strcmp(text + length - tail, end) == 0;
}

static int unnamed(const char *what, const char *file) {
  fprintf(stderr, "stitchdevkit-launcher: process not named: %s %s: %s\\n", what, file, strerror(errno));
  return -1;
}

static int make_directories(const char *directory) {
  char *partial = concat(directory, "", "");
  for (char *at = partial + 1;; at++) {
    if (*at != '/' && *at != '\\0') continue;
    char kept = *at;
    *at = '\\0';
    if (mkdir(partial, 0755) != 0 && errno != EEXIST) return unnamed("mkdir", partial);
    if (kept == '\\0') break;
    *at = kept;
  }
  free(partial);
  return 0;
}

/* The runtime itself behind a candidate, or NULL: a script and a shim choose by their own name. */
static char *runtime_behind(const char *candidate, const char *tool) {
  char *real = realpath(candidate, NULL);
  if (real == NULL) return NULL;
  const char *base = strrchr(real, '/') + 1;
  size_t length = strlen(tool);
  char start[2] = { 0, 0 };
  FILE *file = NULL;
  if (strncmp(base, tool, length) == 0
      && (base[length] == '\\0' || base[length] == '-' || base[length] == '.')
      && access(real, X_OK) == 0) {
    file = fopen(real, "rb");
  }
  size_t got = file == NULL ? 0 : fread(start, 1, 2, file);
  if (file != NULL) (void)fclose(file);
  if (got == 2 && !(start[0] == '#' && start[1] == '!')) return real;
  free(real);
  return NULL;
}

static char *runtime_on_path(const char *path, const char *tool) {
  char *entries = concat(path, "", "");
  char *rest = entries;
  char *found = NULL;
  for (char *entry = strsep(&rest, ":"); entry != NULL; entry = strsep(&rest, ":")) {
    if (entry[0] != '/' || strstr(entry, NAMES_PLACE) != NULL) continue;
    char *candidate = concat(entry, "/", tool);
    struct stat info;
    int here = stat(candidate, &info) == 0 && S_ISREG(info.st_mode) && access(candidate, X_OK) == 0;
    if (here) found = runtime_behind(candidate, tool);
    free(candidate);
    if (here) break;
  }
  free(entries);
  return found;
}

#ifdef __APPLE__
#define CHANGED_AT(info) ((info).st_mtimespec)
static int clone_bytes(const char *source, const char *file) {
  return copyfile(source, file, NULL, COPYFILE_CLONE);
}
#else
#define CHANGED_AT(info) ((info).st_mtim)
static int clone_bytes(const char *source, const char *file) {
  int from = open(source, O_RDONLY | O_CLOEXEC);
  int to = from < 0 ? -1 : open(file, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0755);
  struct stat info;
  int result = to < 0 || fstat(from, &info) != 0 ? -1 : 0;
  off_t left = result == 0 ? info.st_size : 0;
  while (left > 0) {
    ssize_t sent = sendfile(to, from, NULL, (size_t)left);
    if (sent < 0 && errno == EINTR) continue;
    if (sent <= 0) {
      result = -1;
      break;
    }
    left -= sent;
  }
  if (from >= 0) (void)close(from);
  if (to >= 0 && close(to) != 0) result = -1;
  return result;
}
#endif

/* Two starts of one name never share an unfinished file. */
static char *staged_beside(const char *file) {
  char suffix[32];
  (void)snprintf(suffix, sizeof(suffix), ".%ld.new", (long)getpid());
  char *staged = concat(file, suffix, "");
  (void)unlink(staged);
  return staged;
}

static int place(char *staged, const char *file) {
  int result = rename(staged, file) == 0 ? 0 : unnamed("rename", staged);
  if (result != 0) (void)unlink(staged);
  free(staged);
  return result;
}

static int clone_file(const char *source, const char *file) {
  struct stat wanted;
  struct stat present;
  if (stat(source, &wanted) != 0) return unnamed("stat", source);
  if (lstat(file, &present) == 0 && S_ISREG(present.st_mode) && present.st_size == wanted.st_size
      && CHANGED_AT(present).tv_sec == CHANGED_AT(wanted).tv_sec
      && CHANGED_AT(present).tv_nsec == CHANGED_AT(wanted).tv_nsec)
    return 0;
  char *staged = staged_beside(file);
  struct timespec times[2] = { CHANGED_AT(wanted), CHANGED_AT(wanted) };
  if (clone_bytes(source, staged) != 0 || utimensat(AT_FDCWD, staged, times, 0) != 0) {
    (void)unnamed("clone", source);
    (void)unlink(staged);
    free(staged);
    return -1;
  }
  return place(staged, file);
}

static int link_symbolic(const char *target, const char *file) {
  char *staged = staged_beside(file);
  if (symlink(target, staged) != 0) return unnamed("symlink", staged);
  return place(staged, file);
}

/* A link in a directory of a named file, unless the file itself has that name. */
static int link_beside(const char *home, const char *tool, const char *target) {
  if (strcmp(tool, target) == 0) return 0;
  char *file = concat(home, "/", tool);
  int result = link_symbolic(target, file);
  free(file);
  return result;
}

static char *name_bun(const char *directory, const char *name, const char *source) {
  const char *suffix = ends_with(name, "node") || ends_with(name, "bunx") ? "-bun" : "";
  char *home = concat(directory, "/bun", "");
  char *base = concat("/", name, suffix);
  char *file = concat(home, base, "");
  char *target = concat("../bun", base, "");
  char *bun = concat(directory, "/path/bun", "");
  char *bunx = concat(directory, "/path/bunx", "");
  if (make_directories(home) != 0 || clone_file(source, file) != 0) return NULL;
  if (link_beside(home, "bun", base + 1) != 0 || link_beside(home, "bunx", base + 1) != 0) return NULL;
  if (link_symbolic(target, bun) != 0 || link_symbolic(target, bunx) != 0) return NULL;
  return file;
}

static char *name_node(const char *directory, const char *name, const char *source) {
  char *kept = concat(name, "", "");
  size_t length = strlen(kept);
  if (length > ${PROCESS_NAME_LIMIT - '-node'.length}) length = ${PROCESS_NAME_LIMIT - '-node'.length};
  while (length > 1 && strchr("-._", kept[length - 1]) != NULL) length--;
  kept[length] = '\\0';
  for (char *at = kept; *at != '\\0'; at++) if (*at == '.') *at = '-';
  char *home = concat(directory, "/node/bin", "");
  char *base = concat("/", kept, "-node");
  char *file = concat(home, base, "");
  char *target = concat("../node/bin", base, "");
  char *node = concat(directory, "/path/node", "");
  char *installed = concat(source, "", "");
  *strrchr(installed, '/') = '\\0';
  char *programs = concat(installed, "", "");
  if (strrchr(installed, '/') != NULL) *strrchr(installed, '/') = '\\0';
  char *library = concat(installed, "/lib", "");
  char *beside = concat(directory, "/node/lib", "");
  if (make_directories(home) != 0 || link_symbolic(library, beside) != 0) return NULL;
  if (clone_file(source, file) != 0 || link_beside(home, "node", base + 1) != 0) return NULL;
  static const char *tools[] = { "npm", "npx" };
  for (int i = 0; i < 2; i++) {
    char *tool = concat(programs, "/", tools[i]);
    if (access(tool, X_OK) != 0) (void)unlink(concat(home, "/", tools[i]));
    else if (link_beside(home, tools[i], tool) != 0) return NULL;
  }
  if (link_symbolic(target, node) != 0) return NULL;
  return file;
}

/* Makes the named runtimes and answers with the one to start in place of the command, or NULL. */
static char *name_runtimes(const char *directory, const char *name, const char *command) {
  const char *path = getenv("PATH");
  char *links = concat(directory, "/path", "");
  char *start = NULL;
  int named = 0;
  if (name[0] == '\\0' || strchr(name, '/') != NULL || make_directories(links) != 0) return NULL;
  /* When the name was last asked for: a run has no plist that says it is still wanted. */
  (void)utimensat(AT_FDCWD, directory, NULL, 0);
  static const char *tools[] = { "bun", "node" };
  for (int i = 0; i < 2; i++) {
    char *own = command == NULL || strchr(command, '/') == NULL ? NULL : runtime_behind(command, tools[i]);
    char *source = own != NULL ? own : runtime_on_path(path == NULL ? "" : path, tools[i]);
    char *file = source == NULL ? NULL
      : i == 0 ? name_bun(directory, name, source) : name_node(directory, name, source);
    if (file == NULL) {
      /* A link left by an earlier start would stand before the runtime that is there now. */
      char *stale = concat(links, "/", tools[i]);
      (void)unlink(stale);
      if (i == 0) (void)unlink(concat(links, "/bunx", ""));
      continue;
    }
    named = 1;
    if (own != NULL) start = file;
  }
  if (named && setenv("PATH", concat(links, ":", path == NULL ? "/usr/bin:/bin" : path), 1) != 0)
    return NULL;
  return start;
}

/* The same for a job of launchd: its name is its label without the prefix, or the short one it declares. */
static char *name_job(const char *command) {
  static const char *prefixes[] = { "${DEV_STAND_LAUNCHD_LABEL_PREFIX}", "${QUICK_RUN_LAUNCHD_LABEL_PREFIX}" };
  const char *label = getenv("XPC_SERVICE_NAME");
  const char *home = getenv("HOME");
  const char *declared = getenv("${PROCESS_NAME_ENVIRONMENT}");
  if (label == NULL || home == NULL || home[0] != '/' || strchr(label, '/') != NULL) return NULL;
  for (int i = 0; i < 2; i++) {
    size_t length = strlen(prefixes[i]);
    if (strncmp(label, prefixes[i], length) != 0) continue;
    const char *name = declared != NULL && declared[0] != '\\0' ? declared : label + length;
    return name_runtimes(concat(home, NAMES_PLACE, label), name, command);
  }
  return NULL;
}
`;
