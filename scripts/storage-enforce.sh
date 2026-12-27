#!/usr/bin/env bash

set -euo pipefail

service_user=${1:-}
config=/etc/codex-web-ui/codex-web-ui.env
guard=/usr/local/libexec/codex-web-ui-storage-guard

[[ ${EUID:-$(id -u)} -eq 0 ]] || {
  printf 'codex-web-ui storage enforcement must run as root\n' >&2
  exit 1
}
[[ $service_user =~ ^[a-z_][a-z0-9_-]{0,30}$ && $service_user != root ]] || {
  printf 'invalid service user\n' >&2
  exit 2
}

unit="codex-web-ui@${service_user}.service"
marker="/run/codex-web-ui-guard-${service_user}/low-space"
rc=0
"$guard" --config "$config" --enforce || rc=$?
if (( rc != 0 )); then
  if (( rc != 75 )); then rm -f -- "$marker" "$marker.ok"; fi
  rm -f -- "$marker.ok"
  if systemctl is-active --quiet "$unit"; then
    echo "storage boundary violated; stopping $unit" >&2
    systemctl stop "$unit"
    if (( rc == 75 )); then
      systemctl show -p InactiveEnterTimestampMonotonic --value "$unit" > "$marker"
    fi
  fi
  exit 1
fi
[[ -s $marker ]] || exit 0
# The original stop must still be current. Two clean timer ticks avoid oscillation.
if [[ $(systemctl show -p ActiveState --value "$unit") != inactive ]] ||
   [[ $(systemctl show -p InactiveEnterTimestampMonotonic --value "$unit") != "$(<"$marker")" ]] ||
   ! systemctl is-enabled --quiet "$unit"; then
  rm -f -- "$marker" "$marker.ok"
  exit 0
fi
if [[ ! -f $marker.ok ]]; then touch "$marker.ok"; exit 0; fi
systemctl start "$unit"
rm -f -- "$marker" "$marker.ok"
