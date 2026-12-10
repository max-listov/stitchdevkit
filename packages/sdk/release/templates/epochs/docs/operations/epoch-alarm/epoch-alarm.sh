#!/bin/sh
# Epoch slice alarm: asks the journal whether a slice is due and, when needed, calls the
# project's notification. It runs no audit and starts no LLM.
#
#   EPOCH_NOTIFY_COMMAND  the project's command: receives the message text as one argument (required)
#   EPOCH_QUALITY_COMMAND path to devkit (default ./node_modules/.bin/devkit)
#
# Exit codes of `devkit quality epochs . --due`: 0 not due, 10 due, 2 the journal cannot be read.
# Exit code 2 is notified as well: silence is the alarm's only real failure.
# A delivered reminder is a success (exit code 0); the unit turns red only when the reminder is
# not delivered or the journal cannot be read.
set -u

cd "$(dirname "$0")/../../.." || exit 2
notify="${EPOCH_NOTIFY_COMMAND:?EPOCH_NOTIFY_COMMAND is not set}"
if [ -n "${EPOCH_QUALITY_COMMAND:-}" ]; then
  report="$("$EPOCH_QUALITY_COMMAND" epochs . --due)"
else
  report="$(./node_modules/.bin/devkit quality epochs . --due)"
fi
code=$?

case "$code" in
  0) exit 0 ;;
  10) message="An epoch slice is due. Run the audit by docs/operations/production-audit.md." ;;
  *) message="The epoch journals cannot be read (exit code $code): the alarm cannot decide whether a slice is due." ;;
esac

"$notify" "$message"
notified=$?
if [ "$notified" -ne 0 ]; then
  printf '%s\n' "$report" >&2
  exit "$notified"
fi
[ "$code" -eq 10 ] && exit 0
exit "$code"
