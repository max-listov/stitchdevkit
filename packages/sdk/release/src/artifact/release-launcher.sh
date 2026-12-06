#!/usr/bin/env bash
set -euo pipefail

# --- portable userland (begin)
# The launcher runs where GNU coreutils and util-linux are installed, and where they are not: macOS
# ships shasum and perl instead of sha256sum and flock. Each function below uses the GNU tool when the
# host has it, so a Linux host runs exactly the commands it always ran, and otherwise the one tool the
# other userland provides for the same job. This block is the one copy: the transports prepend it to
# every script they run on a node over ssh (`transports/portable-userland.ts`).
if command -v sha256sum >/dev/null 2>&1; then
  devkit_sha256() { sha256sum "$@"; }
  devkit_sha256_check() { sha256sum --check "$@"; }
  devkit_sha256_check_quiet() { sha256sum --check --quiet "$@"; }
else
  devkit_sha256() { shasum -a 256 "$@"; }
  devkit_sha256_check() { shasum -a 256 -c "$@"; }
  # shasum's own quiet flag is newer than the oldest one in the field: say nothing on success by hand.
  devkit_sha256_check_quiet() {
    local report
    report=$(shasum -a 256 -c "$@" 2>&1) || {
      printf '%s\n' "$report" >&2
      return 1
    }
  }
fi

# Wait for an exclusive lock on descriptor 9, which the caller has already opened on the lock file.
# The lock belongs to the open file description, not to the process that took it, so the helper may
# exit while the shell's own descriptor keeps the lock for the rest of the run.
devkit_lock_descriptor() {
  if command -v flock >/dev/null 2>&1; then
    flock --exclusive --wait "$1" 9
  else
    # shellcheck disable=SC2016
    perl -MFcntl=:flock -e '
      open(my $lock, ">&=", 9) or die "release-lock-descriptor-unavailable: $!\n";
      my $deadline = time + $ARGV[0];
      until (flock($lock, LOCK_EX | LOCK_NB)) {
        die "release-lock-wait-timed-out\n" if time >= $deadline;
        select(undef, undef, undef, 0.1);
      }
    ' "$1"
  fi
}
# The path a link finally resolves to. GNU readlink and a recent BSD one take -f; an older macOS
# readlink does not, and perl's realpath answers the same question there.
devkit_resolve_path() {
  if readlink -f / >/dev/null 2>&1; then
    readlink -f "$1"
  else
    perl -MCwd=realpath -e 'my $real = realpath($ARGV[0]); defined $real or exit 1; print "$real\n"' "$1"
  fi
}
# The home directory of an account by its uid. macOS has no getent; perl reads the same account
# database through getpwuid there.
devkit_home_directory() {
  if command -v getent >/dev/null 2>&1; then
    getent passwd "$1" | cut -d: -f6
  else
    perl -e 'my @account = getpwuid($ARGV[0]); print "$account[7]\n" if @account' "$1"
  fi
}
# --- portable userland (end)

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CONFIRMED_RUNNER=false

# The runner a rollback to this SHA will run. Both launch paths retain the same checked closure.
persist_runner() {
  devkit_sha256_check_quiet "$SCRIPT_DIR/checksums.sha256" || return
  RUNNER_ROOT="$RUNTIME_ROOT/state/runtime/runners/$SHA"
  if [ -L "$RUNNER_ROOT" ] || { [ -e "$RUNNER_ROOT" ] && [ ! -d "$RUNNER_ROOT" ]; }; then
    echo "Persistent runner path is not a directory: $RUNNER_ROOT" >&2
    return 1
  fi
  PREPARING_ROOT="$RUNNER_ROOT.preparing-$$"
  rm -rf "$PREPARING_ROOT"
  mkdir -p "$PREPARING_ROOT"
  RUNTIME_FILES=(runtime-outputs.tsv)
  while IFS=$'\t' read -r ENTRY DIGEST RUNTIME_FILE; do
    [ "$ENTRY" = "release-runner.js" ] || continue
    if ! [[ "$DIGEST" =~ ^[a-f0-9]{64}$ && "$RUNTIME_FILE" =~ ^[a-zA-Z0-9._/-]+$ &&
      "$RUNTIME_FILE" != /* && "/$RUNTIME_FILE/" != *"/../"* && "/$RUNTIME_FILE/" != *"/./"* ]]; then
      echo "Persistent runtime output inventory refused" >&2
      return 1
    fi
    mkdir -p "$PREPARING_ROOT/$(dirname "$RUNTIME_FILE")"
    cp "$SCRIPT_DIR/$RUNTIME_FILE" "$PREPARING_ROOT/$RUNTIME_FILE"
    [ "$(devkit_sha256 "$PREPARING_ROOT/$RUNTIME_FILE" | awk '{print $1}')" = "$DIGEST" ] || {
      echo "Persistent runtime output changed during copy" >&2
      return 1
    }
    RUNTIME_FILES+=("$RUNTIME_FILE")
  done < "$SCRIPT_DIR/runtime-outputs.tsv"
  awk -F '\t' '$1 == "release-runner.js"' "$SCRIPT_DIR/runtime-outputs.tsv" > "$PREPARING_ROOT/runtime-outputs.tsv"
  [ -f "$PREPARING_ROOT/release-runner.js" ] || {
    echo "Persistent runner entrypoint inventory missing" >&2
    return 1
  }
  cp "$SCRIPT_DIR/release-launcher.sh" "$PREPARING_ROOT/release-launcher.sh"
  cp "$SCRIPT_DIR/release-sha" "$PREPARING_ROOT/release-sha"
  (cd "$PREPARING_ROOT" && devkit_sha256 "${RUNTIME_FILES[@]}" release-launcher.sh release-sha > checksums.sha256)
  chmod 0755 "$PREPARING_ROOT/release-launcher.sh"
  if [ -e "$RUNNER_ROOT" ]; then
    if ! (cd "$RUNNER_ROOT" && devkit_sha256_check checksums.sha256); then
      rm -rf "$PREPARING_ROOT"
      return 1
    fi
    if [ "${CONFIRMED_RUNNER:-false}" = "true" ] &&
      ! cmp -s "$PREPARING_ROOT/checksums.sha256" "$RUNNER_ROOT/checksums.sha256"; then
      echo "Existing retained runner differs from the confirmed runner" >&2
      rm -rf "$PREPARING_ROOT"
      return 1
    fi
    rm -rf "$PREPARING_ROOT"
  else
    mv "$PREPARING_ROOT" "$RUNNER_ROOT"
  fi
}

# The local installer already owns the deploy lock and supplies its admitted runtime root.
if [ "${1:-}" = "--retain-runner" ]; then
  if [ "$#" -ne 3 ] || ! [[ "$2" =~ ^[a-f0-9]{40}$ && "$3" == /* && "$3" != / ]]; then
    echo "Invalid retained runner identity or runtime root" >&2
    exit 1
  fi
  SHA="$2"
  RUNTIME_ROOT="$3"
  CONFIRMED_RUNNER=true
  cd "$SCRIPT_DIR"
  if [ "$(devkit_resolve_path "$RUNTIME_ROOT")" != "$RUNTIME_ROOT" ] ||
    [ "$(tr -d '\n' < release-sha)" != "$SHA" ]; then
    echo "Retained runner does not match the admitted runtime and SHA" >&2
    exit 1
  fi
  persist_runner
  exit
fi

EPHEMERAL="false"
case "$SCRIPT_DIR" in
  /tmp/release-*|/tmp/stitchdevkit-release-*) EPHEMERAL="true" ;;
  */state/runtime/runners/*)
    [ "$(basename "$SCRIPT_DIR")" = "$(tr -d '\n' < "$SCRIPT_DIR/release-sha")" ] || {
      echo "Persistent runner directory does not match its release SHA"
      exit 1
    }
    ;;
  *)
    # Naming the allowed set matters most here: this fires during bootstrap on a
    # host with no running release, where the operator cannot look the rule up.
    echo "Invalid release artifact directory: $SCRIPT_DIR"
    echo "A launcher runs only from a verified artifact: /tmp/release-*, /tmp/stitchdevkit-release-*, or <runtime>/state/runtime/runners/<sha>."
    exit 1
    ;;
esac

if [ "$EPHEMERAL" = "true" ]; then
  trap 'rm -rf "$SCRIPT_DIR"' EXIT
fi
cd "$SCRIPT_DIR"
devkit_sha256_check checksums.sha256

launcher_phase() {
  if [ -n "${DEVKIT_RELEASE_LAUNCHER_PHASE_FILE:-}" ]; then
    printf '"%s"\n' "$1" > "$DEVKIT_RELEASE_LAUNCHER_PHASE_FILE.next"
    mv "$DEVKIT_RELEASE_LAUNCHER_PHASE_FILE.next" "$DEVKIT_RELEASE_LAUNCHER_PHASE_FILE"
  fi
}

SHA=""
SOURCE_BUNDLE=""
RELEASE_ARTIFACT=""
TRANSPORT_RUN_ID=""
INVOCATION_ID=""
PLAN_FILE=""
GATE_EVIDENCE_FILE=""
PUBLICATION_FILE=""
RELEASE_INTENT_FILE=""
ACTOR_FILE=""
OPERATOR_TIMING_FILE=""
PREDECESSOR_REPLACEMENTS_FILE=""
SNAPSHOT_BASE=""
SNAPSHOT_PARENT=""
LINEAGE_ANCHOR=""
MODE="auto"
DETACH="false"
DETACHED="false"
BUN_COMMAND="${DEVKIT_RELEASE_BUN:-bun}"
while [ $# -gt 0 ]; do
  case "$1" in
    --detach) DETACH="true"; shift ;;
    --detached) DETACHED="true"; shift ;;
    --sha) SHA="$2"; shift 2 ;;
    --source-bundle) SOURCE_BUNDLE="$2"; shift 2 ;;
    --release-artifact) RELEASE_ARTIFACT="$2"; shift 2 ;;
    --transport-run-id) TRANSPORT_RUN_ID="$2"; shift 2 ;;
    --invocation-id) INVOCATION_ID="$2"; shift 2 ;;
    --plan-file) PLAN_FILE="$2"; shift 2 ;;
    --gate-evidence-file) GATE_EVIDENCE_FILE="$2"; shift 2 ;;
    --publication-file) PUBLICATION_FILE="$2"; shift 2 ;;
    --release-intent-file) RELEASE_INTENT_FILE="$2"; shift 2 ;;
    --actor-file) ACTOR_FILE="$2"; shift 2 ;;
    --operator-timing-file) OPERATOR_TIMING_FILE="$2"; shift 2 ;;
    --predecessor-replacements-file) PREDECESSOR_REPLACEMENTS_FILE="$2"; shift 2 ;;
    --snapshot-base) SNAPSHOT_BASE="$2"; shift 2 ;;
    --snapshot-parent) SNAPSHOT_PARENT="$2"; shift 2 ;;
    --lineage-anchor) LINEAGE_ANCHOR="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    *)
      echo "Unknown launcher argument: $1"
      echo "The launcher accepts --detach, --sha, --source-bundle, --release-artifact, --plan-file, --gate-evidence-file, --publication-file, --release-intent-file, --actor-file, --operator-timing-file, --predecessor-replacements-file, --snapshot-base, --snapshot-parent, --lineage-anchor, --transport-run-id, --invocation-id and --mode auto|prewarm."
      exit 1
      ;;
  esac
done

case "$MODE" in
  auto|prewarm) ;;
  *) echo "Invalid launcher mode: $MODE"; exit 1 ;;
esac

if [ "$DETACH" = "true" ] && [ "$DETACHED" = "true" ]; then
  echo "A release launcher cannot be both a detach request and its detached execution"
  exit 1
fi

if [ -n "$PLAN_FILE" ]; then
  [ "$PLAN_FILE" = "$SCRIPT_DIR/release-plan.json" ] || {
    echo "Release plan must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$GATE_EVIDENCE_FILE" ]; then
  [ "$GATE_EVIDENCE_FILE" = "$SCRIPT_DIR/gate-evidence.json" ] || {
    echo "Gate evidence must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$PUBLICATION_FILE" ]; then
  [ "$PUBLICATION_FILE" = "$SCRIPT_DIR/publication.json" ] || {
    echo "Publication evidence must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$RELEASE_INTENT_FILE" ]; then
  [ "$RELEASE_INTENT_FILE" = "$SCRIPT_DIR/release-intent.json" ] || {
    echo "Release intent must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$ACTOR_FILE" ]; then
  [ "$ACTOR_FILE" = "$SCRIPT_DIR/actor.json" ] || {
    echo "Release actor must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$OPERATOR_TIMING_FILE" ]; then
  [ "$OPERATOR_TIMING_FILE" = "$SCRIPT_DIR/operator-timing.json" ] || {
    echo "Operator timing must belong to the verified artifact"
    exit 1
  }
fi

if [ -n "$PREDECESSOR_REPLACEMENTS_FILE" ]; then
  [ "$MODE" = "auto" ] || {
    echo "Predecessor replacement is available only for an auto release"
    exit 1
  }
  if [ "$PREDECESSOR_REPLACEMENTS_FILE" != "$SCRIPT_DIR/predecessor-replacements.json" ] ||
    [ ! -f "$PREDECESSOR_REPLACEMENTS_FILE" ] ||
    [ -L "$PREDECESSOR_REPLACEMENTS_FILE" ] ||
    ! grep -Eq '^[0-9a-f]{64}  predecessor-replacements\.json$' checksums.sha256; then
    echo "Predecessor replacements must belong to the checksummed verified artifact"
    exit 1
  fi
fi

printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$' || {
  echo "Invalid release SHA"
  exit 1
}

ARTIFACT_SHA=$(tr -d '\n' < release-sha)
[ "$ARTIFACT_SHA" = "$SHA" ] || {
  echo "Release artifact SHA $ARTIFACT_SHA does not match requested SHA $SHA"
  exit 1
}

ARGS=("$MODE" --sha "$SHA")
RUNNER_SHA256=$(devkit_sha256 release-runner.js | awk '{print $1}')
ARGS+=(--runner-sha256 "$RUNNER_SHA256")
if [ -n "$SNAPSHOT_BASE" ] || [ -n "$SNAPSHOT_PARENT" ]; then
  printf '%s' "$SNAPSHOT_BASE" | grep -Eq '^[0-9a-f]{40}$' || {
    echo "Invalid snapshot base SHA"
    exit 1
  }
  printf '%s' "$SNAPSHOT_PARENT" | grep -Eq '^[0-9a-f]{40}$' || {
    echo "Invalid snapshot parent SHA"
    exit 1
  }
  ARGS+=(--snapshot-base "$SNAPSHOT_BASE" --snapshot-parent "$SNAPSHOT_PARENT")
fi
if [ -n "$LINEAGE_ANCHOR" ]; then
  printf '%s' "$LINEAGE_ANCHOR" | grep -Eq '^[0-9a-f]{40}$' || {
    echo "Invalid production lineage anchor"
    exit 1
  }
  ARGS+=(--lineage-anchor "$LINEAGE_ANCHOR")
fi
if [ -n "$TRANSPORT_RUN_ID" ]; then
  ARGS+=(--transport-run-id "$TRANSPORT_RUN_ID")
fi
if [ -n "$INVOCATION_ID" ]; then
  printf '%s' "$INVOCATION_ID" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' || {
    echo "Invalid release invocation ID"
    exit 1
  }
  ARGS+=(--invocation-id "$INVOCATION_ID")
fi
# The JSON travels as the verified files themselves: one argument is bounded at 128 KiB.
if [ -n "$PLAN_FILE" ]; then
  ARGS+=(--plan-file "$PLAN_FILE")
fi
if [ -n "$GATE_EVIDENCE_FILE" ]; then
  ARGS+=(--gate-evidence-file "$GATE_EVIDENCE_FILE")
fi
if [ -n "$PUBLICATION_FILE" ]; then
  ARGS+=(--publication-file "$PUBLICATION_FILE")
fi
if [ -n "$RELEASE_INTENT_FILE" ]; then
  ARGS+=(--release-intent-file "$RELEASE_INTENT_FILE")
fi
if [ -n "$ACTOR_FILE" ]; then
  ARGS+=(--actor-file "$ACTOR_FILE")
fi
if [ -n "$OPERATOR_TIMING_FILE" ]; then
  ARGS+=(--operator-timing-file "$OPERATOR_TIMING_FILE")
fi
if [ -n "$PREDECESSOR_REPLACEMENTS_FILE" ]; then
  ARGS+=(--predecessor-replacements-file "$PREDECESSOR_REPLACEMENTS_FILE")
fi
if [ -n "$SOURCE_BUNDLE" ]; then
  [ "$SOURCE_BUNDLE" = "$SCRIPT_DIR/source.bundle" ] || {
    echo "Source bundle must belong to the verified artifact"
    exit 1
  }
  ARGS+=(--source-bundle "$SOURCE_BUNDLE")
fi
# The built bytes travel inside the checksummed artifact, so they are already
# proven by the check above; the fence keeps the runner from being pointed at a
# directory that arrived some other way.
if [ -n "$RELEASE_ARTIFACT" ]; then
  [ "$RELEASE_ARTIFACT" = "$SCRIPT_DIR/release-artifact" ] || {
    echo "Release artifact must belong to the verified artifact"
    exit 1
  }
  ARGS+=(--release-artifact "$RELEASE_ARTIFACT")
fi

# Units run the bash running this script ($BASH): a fixed /usr/bin/bash is absent on macOS.
# A direct transport asks production to own the long-running launcher before
# the operator starts observing it. The unit is named only by the validated
# invocation identity; every file argument still belongs to this checksummed
# artifact, and the detached launcher retains the artifact cleanup trap.
if [ "$DETACH" = "true" ]; then
  [ "$EPHEMERAL" = "true" ] || {
    echo "Only an ephemeral verified artifact can transfer launcher ownership"
    exit 1
  }
  [ "$MODE" = "auto" ] || {
    echo "Only an auto release can run detached"
    exit 1
  }
  [ -n "$INVOCATION_ID" ] || {
    echo "A detached release requires an invocation ID"
    exit 1
  }
  # The release outlives this command only if a service manager owns it: systemd-run on Linux, launchd on
  # macOS. A host with neither is refused here, before the guardian accepts the invocation, so nothing is
  # left half-admitted.
  if command -v systemd-run >/dev/null 2>&1; then
    DETACH_OWNER=systemd
  elif [ "$(uname -s)" = Darwin ] && [ -x /bin/launchctl ]; then
    DETACH_OWNER=launchd
  else
    echo "release-detach-unsupported: this host has no systemd-run or launchd to own a detached release; run the release in the foreground" >&2
    exit 1
  fi
  DETACHED_ARGS=(
    --detached
    --sha "$SHA"
    --transport-run-id "$TRANSPORT_RUN_ID"
    --invocation-id "$INVOCATION_ID"
    --plan-file "$PLAN_FILE"
  )
  if [ -n "$GATE_EVIDENCE_FILE" ]; then
    DETACHED_ARGS+=(--gate-evidence-file "$GATE_EVIDENCE_FILE")
  fi
  if [ -n "$PUBLICATION_FILE" ]; then
    DETACHED_ARGS+=(--publication-file "$PUBLICATION_FILE")
  fi
  if [ -n "$RELEASE_INTENT_FILE" ]; then
    DETACHED_ARGS+=(--release-intent-file "$RELEASE_INTENT_FILE")
  fi
  if [ -n "$ACTOR_FILE" ]; then
    DETACHED_ARGS+=(--actor-file "$ACTOR_FILE")
  fi
  if [ -n "$OPERATOR_TIMING_FILE" ]; then
    DETACHED_ARGS+=(--operator-timing-file "$OPERATOR_TIMING_FILE")
  fi
  if [ -n "$PREDECESSOR_REPLACEMENTS_FILE" ]; then
    DETACHED_ARGS+=(--predecessor-replacements-file "$PREDECESSOR_REPLACEMENTS_FILE")
  fi
  if [ -n "$SNAPSHOT_BASE" ]; then
    DETACHED_ARGS+=(--snapshot-base "$SNAPSHOT_BASE" --snapshot-parent "$SNAPSHOT_PARENT")
  fi
  if [ -n "$LINEAGE_ANCHOR" ]; then
    DETACHED_ARGS+=(--lineage-anchor "$LINEAGE_ANCHOR")
  fi
  DETACHED_ARGS+=(--source-bundle "$SOURCE_BUNDLE")
  if [ -n "$RELEASE_ARTIFACT" ]; then
    DETACHED_ARGS+=(--release-artifact "$RELEASE_ARTIFACT")
  fi
  BUN_BIN=$(command -v bun)
  EVIDENCE_ROOT=$("$BUN_BIN" "$SCRIPT_DIR/release-launcher-guardian.js" accept "$INVOCATION_ID" "$SHA")
  # Ownership is uncertain during dispatch; disconnect must never remove its artifact.
  trap - EXIT
  # A system service starts without HOME, and builds are promised one (HERMETIC_BUILD_BASE_NAMES):
  # a toolchain that keeps a native cache under the home directory fails without it.
  # An account the database does not know makes getent exit 2; that is the unknown home below, not an exit here.
  RELEASE_HOME=$(devkit_home_directory "$(id -u)") || RELEASE_HOME=""
  if [ -z "$RELEASE_HOME" ]; then
    echo "release-home-unknown: the account $(id -u) has no home directory to give the release engine" >&2
    "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" reject "$INVOCATION_ID" "$SHA" || true
    exit 1
  fi
  if [ "$DETACH_OWNER" = launchd ]; then
    if "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" launchd "$INVOCATION_ID" "$SHA" "$RELEASE_HOME" "$BUN_BIN" \
      "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" run "$INVOCATION_ID" "$SHA" \
      "$BASH" "$SCRIPT_DIR/release-launcher.sh" "${DETACHED_ARGS[@]}"; then
      exit 0
    fi
    "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" reject "$INVOCATION_ID" "$SHA" || true
    exit 1
  fi
  # The release runs in the node scope of this launcher; a service manager starts it with nothing of
  # the caller's environment, so the scope that names another node root or PM2 home is carried.
  SCOPE_ENV=()
  for name in DEVKIT_NODE_ROOT PM2_HOME; do
    if [ -n "${!name:-}" ]; then SCOPE_ENV+=("--setenv=${name}=${!name}"); fi
  done
  if systemd-run \
    --quiet \
    --collect \
    --property=Type=exec \
    --unit "stitchdevkit-release-${INVOCATION_ID}" \
    --setenv="PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    --setenv="HOME=$RELEASE_HOME" \
    --setenv="DEVKIT_RELEASE_BUN=$BUN_BIN" \
    ${SCOPE_ENV[@]+"${SCOPE_ENV[@]}"} \
    "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" run "$INVOCATION_ID" "$SHA" \
    "$BASH" "$SCRIPT_DIR/release-launcher.sh" "${DETACHED_ARGS[@]}"; then
    exit 0
  else
    "$BUN_BIN" "$EVIDENCE_ROOT/observer.js" reject "$INVOCATION_ID" "$SHA" || true
    exit 1
  fi
fi

launcher_phase lock-file
# One load of the runner answers the three scalars the launcher needs: the lock file, the lock wait
# and the runtime root, one per line.
LAUNCHER_SETTINGS=$("$BUN_COMMAND" "$SCRIPT_DIR/release-runner.js" launcher-settings)
{
  IFS= read -r LOCK_FILE
  IFS= read -r LOCK_WAIT_SECONDS
  IFS= read -r SETTLED_RUNTIME_ROOT
} <<<"$LAUNCHER_SETTINGS"
if [ -z "$LOCK_FILE" ] || [ -z "$LOCK_WAIT_SECONDS" ] || [ -z "$SETTLED_RUNTIME_ROOT" ]; then
  echo "launcher-settings-incomplete: the runner answered $(printf '%s' "$LAUNCHER_SETTINGS" | wc -l) line(s) of 3" >&2
  exit 1
fi
# Bootstrap runs before anything has created the runtime root, and the lock is
# taken before the engine starts. Creating the directory of the launcher's own
# lock file is not provisioning the application; without it the documented
# first release fails on a host that is merely empty.
mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
launcher_phase lock-wait
devkit_lock_descriptor "$LOCK_WAIT_SECONDS"
launcher_phase engine
set +e
"$BUN_COMMAND" "$SCRIPT_DIR/release-runner.js" "${ARGS[@]}"
ENGINE_STATUS=$?
set -e

if [ "$MODE" = "prewarm" ]; then
  exit "$ENGINE_STATUS"
fi

# A command can switch `current` and then fail — a post-activation probe, a
# verification the operator fixes afterwards. That release serves traffic, and
# without its runner nothing can ever roll back to it. So it keeps its runner
# before the failure is reported; the phase stays `engine`, because that is
# where the run failed. Keeping it is best effort: the engine's verdict is the
# exit status either way.
if [ "$ENGINE_STATUS" -ne 0 ]; then
  RUNTIME_ROOT=$SETTLED_RUNTIME_ROOT
  if [ "$(basename "$(devkit_resolve_path "$RUNTIME_ROOT/current" 2>/dev/null || true)")" = "$SHA" ]; then
    persist_runner || echo "runner of activated release $SHA could not be kept" >&2
  fi
  exit "$ENGINE_STATUS"
fi

launcher_phase finalization
RUNTIME_ROOT=$SETTLED_RUNTIME_ROOT
persist_runner

# Housekeeping is durable before this point and runs as a transient unit.
# It deliberately does not own the deploy lock: inventory yields when a release
# owns admission, and deletion only quarantines exact artifacts while holding
# the bounded registry mutation lock. Physical byte draining is outside it.
#
# Housekeeping yields the machine to whatever is serving or releasing. Measured
# after a wave of four releases: one run spent 116 s of CPU hashing release roots
# and two overlapped the next project's gates. Idle CPU weight, idle IO class and
# nice 19 make it take what others leave. It still holds the registry mutation
# lock while it quarantines, so a release that needs that lock waits for it.
# `CPUWeight=idle` needs a recent systemd; an older one refuses the property,
# and a refusal must not mean no housekeeping at all, so it is retried plain.
BUN_BIN="$BUN_COMMAND"
# The housekeeping shell is a new process, so it carries the one checksum function it needs.
# Its positional parameters belong to that shell, so they stay unexpanded here.
# shellcheck disable=SC2016
GC_SCRIPT="$(declare -f devkit_sha256_check_quiet)"$'\n''cd "$1" && devkit_sha256_check_quiet checksums.sha256 && exec "$2" release-runner.js gc --sha "$3"'
GC_UNIT="stitchdevkit-release-gc-${SHA:0:12}"
if ! command -v systemd-run >/dev/null 2>&1; then
  # No service manager to hand the housekeeping to: a background process of its own, at the lowest
  # priority and out of this session's reach, which is all a unit's idle weights would have added.
  nohup nice -n 19 "$BASH" -c "$GC_SCRIPT" release-gc "$RUNNER_ROOT" "$BUN_BIN" "$SHA" >/dev/null 2>&1 &
  disown "$!" 2>/dev/null || true
elif ! systemd-run \
  --quiet \
  --collect \
  --unit "$GC_UNIT" \
  --property=CPUWeight=idle \
  --property=IOSchedulingClass=idle \
  --nice=19 \
  "$BASH" -c "$GC_SCRIPT" release-gc "$RUNNER_ROOT" "$BUN_BIN" "$SHA" &&
  ! systemd-run \
    --quiet \
    --collect \
    --unit "$GC_UNIT" \
    "$BASH" -c "$GC_SCRIPT" release-gc "$RUNNER_ROOT" "$BUN_BIN" "$SHA"; then
  echo "Release GC scheduling failed; durable pending intent will be retried by the next maintenance run" >&2
fi
