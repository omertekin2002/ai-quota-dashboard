#!/usr/bin/env bash
# Fast-forwards the dashboard checkout from origin/main and restarts the
# dashboard service when HEAD moved, or when the running dashboard reports a
# different commit than the checkout (e.g. one committed straight in it). It
# refuses (non-zero exit, nothing changed) on any local change, on a branch
# other than main, or when local main has commits origin/main doesn't. It never
# resets, rebases, stashes, checks out or cleans. Run by
# ai-quota-dashboard-update.service; see README.
set -euo pipefail

repo=${AQD_UPDATE_REPO:-$HOME/ai-quota-dashboard}
remote=${AQD_UPDATE_REMOTE:-origin}
branch=${AQD_UPDATE_BRANCH:-main}
service=${AQD_UPDATE_SERVICE:-ai-quota-dashboard.service}
systemctl_cmd=${AQD_UPDATE_SYSTEMCTL:-systemctl}
lock=${AQD_UPDATE_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/ai-quota-dashboard-update.lock}
fetch_timeout=${AQD_UPDATE_FETCH_TIMEOUT:-60}
version_url=${AQD_UPDATE_VERSION_URL:-http://127.0.0.1:7417/api/version}

log() { printf 'ai-quota-dashboard-update: %s\n' "$*"; }
refuse() { printf 'ai-quota-dashboard-update: refusing: %s\n' "$*" >&2; exit 1; }

# Never prompt: no terminal, no askpass helper, ssh in batch mode. Configured
# credential helpers (e.g. gh) still work. GIT_OPTIONAL_LOCKS=0 stops
# `git status` from rewriting the index.
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never GIT_ASKPASS=false
export GIT_SSH_COMMAND='ssh -o BatchMode=yes' GIT_OPTIONAL_LOCKS=0
unset SSH_ASKPASS
exec </dev/null

exec 9>"$lock"
if ! flock -n 9; then
  log "another update holds $lock; skipping this run"
  exit 0
fi

g() { git -C "$repo" "$@"; }

# The short SHA the running dashboard says it started from (version.mjs), or
# nothing when it doesn't answer or doesn't know.
running_commit() {
  curl -fs --noproxy '*' --max-time 5 "$version_url" 2>/dev/null \
    | sed -n 's/.*"commit":"\([0-9a-f]\{7,\}\)".*/\1/p' || true
}

# Refuses unless the checkout is on $branch at commit $1 with nothing changed.
check_checkout() {
  local current changes
  current=$(g symbolic-ref --quiet --short HEAD) || refuse "$repo is not on a branch (detached HEAD)"
  [[ $current == "$branch" ]] || refuse "$repo is on branch '$current', not '$branch'"
  [[ -z $1 || $(g rev-parse --verify HEAD) == "$1" ]] || refuse "$branch moved from ${1:0:7} while fetching"
  changes=$(g status --porcelain --untracked-files=all)
  [[ -z $changes ]] || refuse "$repo has local changes:"$'\n'"$changes"
}

[[ -d $repo ]] || refuse "$repo does not exist"
check_checkout ''
old=$(g rev-parse --verify HEAD)
timeout --kill-after=5 "$fetch_timeout" git -C "$repo" fetch --quiet --no-tags "$remote" "$branch" \
  || refuse "git fetch $remote $branch failed or timed out after ${fetch_timeout}s"
target=$(g rev-parse --verify 'FETCH_HEAD^{commit}')
# The fetch can take a while: check again that nobody switched branch,
# committed or edited files in the meantime.
check_checkout "$old"

# Set before a restart and removed once it succeeds, so a failed restart is
# retried by the next run even though HEAD no longer moves.
pending=$lock.restart-pending

if [[ $old != "$target" ]]; then
  g merge-base --is-ancestor "$old" "$target" \
    || refuse "local $branch (${old:0:7}) has commits $remote/$branch (${target:0:7}) doesn't; can't fast-forward"
  g merge --ff-only --quiet "$target"
  : >"$pending"
  log "fast-forwarded ${old:0:7} → $(g rev-parse --short HEAD)"
elif [[ -e $pending ]]; then
  log "already at $remote/$branch (${old:0:7}), but the last restart failed; retrying it"
else
  # HEAD can move without this script, e.g. a commit made and pushed from the
  # checkout itself, so ask the dashboard which commit it runs. If it doesn't
  # answer, leave it alone: it may have been stopped on purpose.
  running=$(running_commit)
  if [[ -z $running ]]; then
    log "already at $remote/$branch (${old:0:7}); the dashboard didn't say which commit it runs, so nothing to do"
    exit 0
  elif [[ $old == "$running"* ]]; then
    log "already at $remote/$branch (${old:0:7}), which the dashboard runs; nothing to do"
    exit 0
  fi
  : >"$pending"
  log "already at $remote/$branch (${old:0:7}), but the dashboard runs $running; restarting it"
fi

"$systemctl_cmd" --user restart "$service"
rm -f "$pending"
log "restarted $service at $(g rev-parse --short HEAD)"
