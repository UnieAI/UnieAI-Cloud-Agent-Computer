#!/bin/sh
# Mount the SeaweedFS bucket root, resolving the filer's address at START TIME.
#
# WHY THIS SCRIPT EXISTS. The unit used to carry the filer's address as a
# literal `Environment=AVA_FILER=172.20.0.4:8888`. Container IPs are assigned at
# start, so the machine rebooted on 2026-09-07 and the filer came back as
# 172.20.0.3 — while the unit still asked for .4. `weed mount` does not exit on
# a bad address: it retries forever ("wait for N seconds..."), so systemd
# reported `active (running)` with nothing in /proc/mounts, and every cloud
# sandbox returned `workspace_tree_not_mounted` 503. Active and mounted are
# different claims, and only one of them was true.
#
# The filer publishes NO ports to the host (every entry in .NetworkSettings.Ports
# is null), so its container address is the only route and it cannot be pinned.
# Resolving it here — once per start, with the unit's own Restart=always as the
# retry — is the fix. `AVA_FILER` still overrides, for a deployment where the
# filer is reachable at a fixed address.
set -eu

MOUNT_ROOT="${MOUNT_ROOT:-/mnt/ava}"
FILER_CONTAINER="${AVA_FILER_CONTAINER:-uac2-seaweedfs}"
WEED="${AVA_WEED:-/home/ubuntu/.local/bin/weed}"

# FOLLOWING THE FILER WHILE MOUNTED (2026-11-12). Resolving at start fixed the
# reboot case, not the other one: the filer container was RECREATED at 16:51
# (new IP .3) while this mount kept running against the old .4. weed does not
# notice — the root stays listed and answers from cache, but every lookup it
# has to ask the filer about returns EIO ("dial tcp …:18888: connection
# refused" in the unit's journal), so sandbox-runtime refused every new cloud
# sandbox as `workspace_tree_mount_dead` for 3.7 hours, until somebody
# restarted this unit by hand. The cloud browser runs inside those sandboxes,
# so it reported itself unreachable for the same 3.7 hours.
#
# So while weed runs, this script keeps resolving the container's address and,
# when it changes, stops weed and exits 75: systemd's Restart=always remounts
# against the new address within RestartSec. A container that is merely DOWN
# (empty answer) is not a move — weed reconnects by itself if it comes back at
# the same address, and we remount once it comes back at another.
#
#   AVA_FILER_WATCH=on|off            (default on; ignored with AVA_FILER, a fixed address has nothing to follow)
#   AVA_FILER_WATCH_INTERVAL_SEC=<n>  seconds between looks (default 30)
FILER_WATCH="${AVA_FILER_WATCH:-on}"
case "$FILER_WATCH" in
  on|off) ;;
  *) echo "AVA_FILER_WATCH must be 'on' or 'off', got '$FILER_WATCH'" >&2; exit 2 ;;
esac
WATCH_INTERVAL="${AVA_FILER_WATCH_INTERVAL_SEC:-30}"
case "$WATCH_INTERVAL" in
  ''|*[!0-9]*|0) echo "AVA_FILER_WATCH_INTERVAL_SEC must be a positive whole number of seconds, got '$WATCH_INTERVAL'" >&2; exit 2 ;;
esac

# WHICH NETWORK (2026-11-12). The old lookup joined every network's IP with no
# separator: uac2-seaweedfs is on two (copilot-v2_default 192.168.32.3 and
# copilot-v2_sites-storage 10.251.2.2), so it produced `192.168.32.310.251.2.2`
# and weed dialed nonsense. Now the lookup lists `network=ip` per line and:
#   · AVA_FILER_NETWORK=<name> picks that network's address (the prod script's
#     convention, ava-prod-workspace-mount.sh);
#   · unset, a container on exactly one network uses it;
#   · unset, a container on several is REFUSED (exit 2, naming them) — guessing
#     the wrong one mounts a tree that answers nothing.
FILER_NETWORK="${AVA_FILER_NETWORK:-}"

filer_networks() {
  docker inspect "$FILER_CONTAINER" \
    --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}}{{"\n"}}{{end}}' 2>/dev/null || true
}

# Prints the address (empty = container down / not found). Returns 3 when the
# container is on several networks and AVA_FILER_NETWORK does not say which.
resolve_filer_ip() {
  lines="$(filer_networks)"
  if [ -n "$FILER_NETWORK" ]; then
    printf '%s\n' "$lines" | awk -F= -v n="$FILER_NETWORK" '$1 == n { print $2; exit }'
    return 0
  fi
  ips="$(printf '%s\n' "$lines" | awk -F= 'NF >= 2 && $2 != "" { print $2 }')"
  if [ "$(printf '%s\n' "$ips" | grep -c .)" -gt 1 ]; then
    echo "'$FILER_CONTAINER' is on several networks ($(printf '%s\n' "$lines" | awk -F= 'NF >= 2 && $2 != "" { printf "%s ", $0 }')) — set AVA_FILER_NETWORK to the one this host reaches" >&2
    return 3
  fi
  printf '%s\n' "$ips"
}

if [ -n "${AVA_FILER:-}" ]; then
  filer="$AVA_FILER"
  FILER_WATCH=off
else
  rc=0
  ip="$(resolve_filer_ip)" || rc=$?
  if [ "$rc" -eq 3 ]; then exit 2; fi
  if [ -z "$ip" ]; then
    # Exit non-zero rather than mounting nothing: systemd restarts us, and the
    # runtime keeps refusing allocation with a reason. A unit that stays
    # "active" while unmounted is the failure this whole file is about.
    echo "cannot resolve the filer address from container '$FILER_CONTAINER'${FILER_NETWORK:+ on network '$FILER_NETWORK'} — is it running?" >&2
    exit 1
  fi
  filer="$ip:8888"
fi

echo "mounting /buckets from filer $filer at $MOUNT_ROOT"
mkdir -p "$MOUNT_ROOT"

# -volumeServerAccess=filerProxy, not `direct`: the master advertises the volume
# server under a name only the compose network resolves, and `direct` fails
# SILENTLY from the host — the mount comes up, writes return 0, and the files
# are 0 bytes.
#
# NO -map.uid HERE — and this is a security property, not an omission.
#
# 2026-09-14 added `-map.uid=1000:0 -map.gid=1000:0` so the sandbox user (uid
# 1000 inside the container) could read files the S3 API wrote as uid 0. On a
# host whose login account is ALSO uid 1000 (this one: `ubuntu`, which runs
# ava-app, ava-sandbox and everything else), that map makes the host account the
# OWNER of every tenant's workspace. Owner bits beat the 0770 tenant-parent fence
# (runtime/apps/sandbox-runtime/src/cube/host-filer-exposure.mjs), so any process
# running as that account could read and write every tenant's files.
# Installed 2026-09-26 14:58 → the live isolation check
# (host-filer-exposure.test.mjs, "no unprivileged process on THIS host …") went
# red in the next verify and blocked the deploy; reverted 15:54 UTC (~56 min).
#
# -map.gid=<AVA_WORKSPACE_GID>:0 — the GROUP, and only the group (2026-09-26,
# UAT B1-D1). The S3 API writes everything as filer uid 0 / gid 0, mode 0660.
# This shows filer gid 0 on the host as a dedicated gid that no host account is
# in, and sandbox-runtime adds that gid to every sandbox container
# (`--group-add`). The sandbox reads and writes S3-written files through its
# group bits; a host account is "other" and gets nothing. Syntax is
# <local_gid>:<filer_gid>, parsed independently of -map.uid (weed 4.41,
# weed/mount/meta_cache/id_mapper.go). The default must equal
# DEFAULT_WORKSPACE_GID in runtime/apps/sandbox-runtime/src/cube/workspace-group.mjs;
# workspace-group.test.mjs runs this script to prove it.
#
# The guard below refuses to map a gid that any host account already has — as a
# member or as its primary group — because that would be today's incident again
# with a group instead of a uid. It then mounts WITHOUT the map rather than not
# at all: uploads are unreadable in the sandbox again (and verify-storage says
# so), but nothing is exposed and cloud sandboxes keep working.
#
# -defaultPermissions=true is weed's default, passed explicitly because the
# design depends on it: with it the KERNEL checks access using the caller's real
# groups, a container's --group-add included. Without it weed checks access
# itself, against THIS host's group database, and the container's group is
# invisible to it (weed/mount/weedfs_file_mkrm.go:339).
WORKSPACE_GID="${AVA_WORKSPACE_GID:-2468}"
gid_map=""
case "$WORKSPACE_GID" in
  ''|*[!0-9]*|0*)
    reason="is not a plain positive integer"
    ;;
  *)
    members="$(getent group "$WORKSPACE_GID" | cut -d: -f4)"
    primary="$(getent passwd | awk -F: -v g="$WORKSPACE_GID" '$4 == g { printf "%s ", $1 }')"
    if [ -n "$members" ]; then
      reason="has members on this host ($members)"
    elif [ -n "$primary" ]; then
      reason="is the primary group of: $primary"
    else
      gid_map="-map.gid=${WORKSPACE_GID}:0"
      reason=""
    fi
    ;;
esac
if [ -z "$gid_map" ]; then
  echo "NOT mapping the workspace group: gid '$WORKSPACE_GID' $reason. Mounting without it —" \
    "files written through S3 stay unreadable to the sandbox, and nothing is exposed." \
    "See docs/ops/ava-workspace-group-access.md" >&2
fi

# Not `exec`: this shell stays as the unit's main process so it can follow the
# filer (above). systemd still stops weed with the rest of the unit's cgroup.
"$WEED" mount \
  -filer="$filer" \
  -filer.path=/buckets \
  -dir="$MOUNT_ROOT" \
  -allowOthers=true \
  -volumeServerAccess=filerProxy \
  -defaultPermissions=true \
  ${gid_map:+"$gid_map"} \
  -dirAutoCreate &
weed_pid=$!
# A stop is a clean exit (0): this shell exits by itself after stopping weed, and systemd would count 143 as a failure.
trap 'kill -TERM "$weed_pid" 2>/dev/null || true; wait "$weed_pid" 2>/dev/null || true; exit 0' TERM INT

if [ "$FILER_WATCH" = on ]; then
  while kill -0 "$weed_pid" 2>/dev/null; do
    # Backgrounded so a TERM from systemd is handled now, not after the sleep.
    sleep "$WATCH_INTERVAL" &
    wait $! || true
    kill -0 "$weed_pid" 2>/dev/null || break
    # An ambiguous answer (rc 3) is not a move: start already proved one network.
    current="$(resolve_filer_ip 2>/dev/null)" || current=""
    if [ -n "$current" ] && [ "$current:8888" != "$filer" ]; then
      echo "the filer moved: mounted from $filer, '$FILER_CONTAINER' is now at $current:8888 — stopping so systemd remounts against it" >&2
      kill -TERM "$weed_pid" 2>/dev/null || true
      wait "$weed_pid" 2>/dev/null || true
      exit 75
    fi
  done
fi

status=0
wait "$weed_pid" || status=$?
exit "$status"
