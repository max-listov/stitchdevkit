/**
 * Fixed owner program; argv contains data, never interpolated caller shell text.
 * The flock descriptor is inherited by the command tree, so parent death cannot
 * release capacity while descendants still use it. The scope bounds that entire
 * tree, including queue wait, and its watchdog stops it when its owner disappears.
 */
export const BUILD_RESOURCE_GUARD = `
set -eu
locks=$1; slots=$2; wait_seconds=$3; owner=$4; birth=$5; unit=$6; class=$7
minimum_available=$8; slice_group=$9
shift 9
refusal_file=$1; ceiling_mb=$2; outcome_file=$3; turn_file=$4; command_label=$5
stall_seconds=$6
shift 6
read_uptime_ms() {
  local clock idle
  read -r clock idle < /proc/uptime
  now_ms=$((\${clock%.*} * 1000 + 10#\${clock#*.} * 10))
}
seconds_from_ms() {
  printf '%d.%03d' "$(($1/1000))" "$(($1%1000))"
}
read_uptime_ms
asked_ms=$now_ms
deadline_ms=$((asked_ms + wait_seconds*1000))
#
# How close the node has come to the floor, and when it last came closer. The
# floor already adds back what running builds hold, so a shortfall is memory
# owned by something that is not a build; waiting pays only while that memory
# is actually being returned. Measured on a production node: fifteen refusals
# in three weeks, every one after the full fifteen-minute queue, one of them
# 376 MiB short with no build running at all.
#
best=0
best_at_ms=$asked_ms
progress_bytes=$((64*1048576))
headroom_ok() {
  local key value suffix current
  available=0
  while read -r key value suffix; do
    if [ "$key" = 'MemAvailable:' ]; then available=$((value*1024)); break; fi
  done < /proc/meminfo
  current=0
  while read -r key value; do
    if [ "$key" = 'anon' ]; then current=$value; break; fi
  done < "$slice_group/memory.stat"
  have=$((available + current))
  if ((have >= best + progress_bytes)); then best=$have; best_at_ms=$now_ms; fi
  ((available > 0 && have >= minimum_available))
}
owner_alive() {
  local record rest
  # The owner's pipe reader may already be gone. A missing proc record must not
  # kill this watchdog with SIGPIPE while bash prints its redirection error.
  { IFS= read -r record < "/proc/$owner/stat"; } 2>/dev/null || return 1
  rest=\${record##*) }
  set -- $rest
  [ "\${20}" = "$birth" ]
}
(
  while owner_alive; do /usr/bin/sleep 0.25; done
  /usr/bin/systemctl --system kill --kill-whom=all --signal=SIGKILL "$unit"
) &
watchdog=$!
trap 'kill "$watchdog" 2>/dev/null || :; wait "$watchdog" 2>/dev/null || :' EXIT
waiting_reason=''
while :; do
  owner_alive || exit 125
  read_uptime_ms
  if ((now_ms >= deadline_ms)) && [ -n "$waiting_reason" ]; then
    # No more slots may be sampled. The previous check owns the last observed reason.
    reason=$waiting_reason
    refusal=queue-timeout
    break
  fi
  reason=serving-headroom
  if headroom_ok; then
  reason=capacity
  for ((slot=0; slot<slots && now_ms<deadline_ms; slot++)); do
    exec {lease}>"$locks/$class-$slot.lock"
    if /usr/bin/flock --exclusive --nonblock "$lease"; then
      read_uptime_ms
      if ((now_ms >= deadline_ms)); then
        exec {lease}>&-
        if [ -n "$waiting_reason" ]; then reason=$waiting_reason; fi
        break
      fi
      admitted_ms=$now_ms
      queued_ms=0
      if [ -n "$waiting_reason" ]; then queued_ms=$((admitted_ms-asked_ms)); fi
      printf '{"status":"admitted","waitMs":%d}\n' "$queued_ms" >> "$turn_file"
      set +e
      "$@" <&0 &
      command_pid=$!
      wait "$command_pid"
      result=$?
      read_uptime_ms
      run_ms=$((now_ms-admitted_ms))
      printf '{"status":"finished","durationMs":%d}\n' "$run_ms" >> "$turn_file"
      queued_seconds=$(seconds_from_ms "$queued_ms")
      run_seconds=$(seconds_from_ms "$run_ms")
      #
      # Read from inside, because the scope is started with --collect and its
      # cgroup is gone the moment the last process leaves. A ceiling nobody
      # measures against is discovered by an out-of-memory kill; every build
      # says how close it came instead.
      #
      peak=$(cat "$slice_group/$unit/memory.peak" 2>/dev/null || echo '')
      if [ -n "$peak" ]; then
        printf '{"buildResources":"finished","unit":"%s","class":"%s","commandLabel":"%s","ceilingMb":%d,"peakMb":%d,"headroomMb":%d,"waitSeconds":%s,"runSeconds":%s}\n' \
          "$unit" "$class" "$command_label" "$ceiling_mb" "$((peak/1048576))" "$((ceiling_mb-peak/1048576))" "$queued_seconds" "$run_seconds" > "$outcome_file"
      else
        #
        # Say so rather than print nothing. A node whose cgroup does not expose
        # memory.peak produced a receipt carrying admissions and no margin at
        # all, and the consumer reading it could not tell an unmeasured build
        # from a feature that never ran — they went looking for a code path of
        # theirs that was not taken. Absence of a measurement is a measurement
        # result, and it names the file it could not read.
        #
        #
        # Which of the three it is, measured at the moment of the read rather
        # than reconstructed afterwards. A consumer who looked at the slice
        # after the build found no scope and could not tell whether it had
        # never been there or had already been collected — an observation whose
        # window began after the thing it was observing. The count of scopes
        # present right now answers that from inside.
        #
        if [ ! -d "$slice_group/$unit" ]; then
          why=no-cgroup-directory
        elif [ ! -f "$slice_group/$unit/memory.peak" ]; then
          why=no-memory-peak
        else
          why=unreadable
        fi
        scopes=0
        for entry in "$slice_group"/*.scope; do
          [ -d "$entry" ] && scopes=$((scopes+1))
        done
        printf '{"buildResources":"unmeasured","unit":"%s","class":"%s","commandLabel":"%s","ceilingMb":%d,"reason":"%s","path":"%s","scopesInSlice":%d,"waitSeconds":%s,"runSeconds":%s}\n' \
          "$unit" "$class" "$command_label" "$ceiling_mb" "$why" "$slice_group/$unit/memory.peak" "$scopes" "$queued_seconds" "$run_seconds" > "$outcome_file"
      fi
      exit "$result"
    fi
    exec {lease}>&-
  done
  fi
  if ((now_ms < deadline_ms)) && [ "$reason" != "$waiting_reason" ]; then
    # The first wait advances the wave. Later changes tell the operator what keeps it waiting now.
    printf '{"status":"waiting","reason":"%s"}\n' "$reason" >> "$turn_file"
    waiting_reason=$reason
  fi
  read_uptime_ms
  refusal=queue-timeout
  if ((now_ms < deadline_ms)) && [ "$reason" = serving-headroom ] && ((now_ms-best_at_ms >= stall_seconds*1000)); then
    refusal=headroom-stalled
  fi
  if [ "$refusal" = headroom-stalled ] || ((now_ms >= deadline_ms)); then break; fi
  /usr/bin/sleep 0.1
done
# The parent reads the sampled constraint and its measurements before closing the command.
printf '{"buildAdmission":"refused","unit":"%s","reason":"%s","constraint":"%s","class":"%s","commandLabel":"%s","requiredMb":%d,"availableMb":%d,"waitedSeconds":%s}\n' \
  "$unit" "$refusal" "$reason" "$class" "$command_label" "$((minimum_available/1048576))" "$((available/1048576))" "$(seconds_from_ms "$((now_ms-asked_ms))")" > "$refusal_file"
exit 75
`;
