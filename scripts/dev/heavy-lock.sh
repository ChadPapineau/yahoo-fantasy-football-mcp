#!/bin/zsh
# heavy-lock.sh — run a heavy job so that it never trips over another job in this checkout.
#
# Usage:  scripts/dev/heavy-lock.sh <command> [args…]
#   e.g.  scripts/dev/heavy-lock.sh scripts/dev/with-node.sh npm run test:coverage
#
# Why: the jobs of one checkout share its node_modules/ (every job reads it; an install rewrites
# it), dist/ (a build rewrites it; the process tests and the smoke run it) and coverage/ (two
# coverage runs delete each other's reports). Jobs that only read can run side by side. The lock
# used to be one lock for the whole machine, because the old laptop rebooted twice on 2026-09-29
# under overlapping heavy jobs; that machine is retired, so jobs in other checkouts and worktrees
# no longer wait for each other. What stays machine-wide is a free-memory check.
#
# - Mode. EXCLUSIVE (alone in this checkout): installs, updates and removals with any package
#   manager, builds, any argument containing --coverage (after `--` too), --fix/--write/-u, and any
#   command not known to only read. SHARED (alongside other shared jobs): the package.json scripts
#   listed below as shared, `vitest run`, `tsc --noEmit`, `eslint`, `prettier --check`. Leading
#   `env …`, `with-node.sh`, `fnm exec … --` and `npx` are looked through. HEAVY_LOCK_EXCLUSIVE=1
#   forces exclusive. The job sees HEAVY_LOCK_MODE=shared|exclusive. HEAVY_LOCK_DRY_RUN=1 prints
#   "<mode> <reason> <lock dir>" (tab-separated) and runs nothing.
# - Memory. While free memory (macOS: `sysctl -n kern.memorystatus_level`) is below
#   HEAVY_LOCK_MIN_FREE_PCT (default 10), wait, polling every HEAVY_LOCK_MEM_POLL_S (10 s), at
#   most HEAVY_LOCK_MEM_WAIT_S (1800 s), then start anyway with a warning. No reading (Linux, CI):
#   no check. This comes first, so a job waiting on memory holds no claim and blocks nobody.
# - Lock. <this checkout's git dir>/heavy-lock (each worktree has its own; HEAVY_LOCK_DIR
#   overrides) holds one file per running job, named by this wrapper's pid: shared/<pid> or
#   exclusive/<pid>. An exclusive job files its claim (new shared jobs wait from then on), then
#   waits for the running shared jobs. A claim whose pid is dead (or, after a reboot, belongs to
#   another program) is removed. Every wait ends after
#   MAX_WAIT_S (default 5400): exit 75, naming the holders. Polls every HEAVY_LOCK_POLL_S (1 s).
# - Signals. INT, TERM and HUP reach the job; the claim is kept until the job has exited, and the
#   wrapper exits with the job's status (128 + the signal if it died of it). A signal before the
#   job starts ends the wait (exit 128 + the signal).
# - Nested calls (a job calling this wrapper again) run at once under the outer claim
#   (HEAVY_LOCK_HELD). An exclusive command inside a shared job is refused (exit 75): it would
#   wait for its own parent forever. Run it on its own, or the outer job with HEAVY_LOCK_EXCLUSIVE=1.
set -uo pipefail
setopt extended_glob no_bg_nice # no_bg_nice: a background job must not run at a lower priority
zmodload zsh/zselect
typeset -F SECONDS

# package.json scripts, by what each one's body does (tests/lint/heavy-lock.test.ts lists them all)
SHARED_SCRIPTS=(typecheck lint format:check test test:process test:all smoke pack:scan
  check:no-scripts check:licenses check:runtime-tree check:coverage check:skills)
EXCLUSIVE_SCRIPTS=(build format test:coverage build:skills)

(( $# )) || { print -u2 "usage: heavy-lock.sh <command> [args…]"; exit 64 }
: ${MAX_WAIT_S:=5400} ${HEAVY_LOCK_POLL_S:=1} ${HEAVY_LOCK_MIN_FREE_PCT:=10}
: ${HEAVY_LOCK_MEM_WAIT_S:=1800} ${HEAVY_LOCK_MEM_POLL_S:=10}
for v in MAX_WAIT_S HEAVY_LOCK_POLL_S HEAVY_LOCK_MIN_FREE_PCT HEAVY_LOCK_MEM_WAIT_S HEAVY_LOCK_MEM_POLL_S; do
  [[ ${(P)v} == [0-9]##(.[0-9]##|) ]] || { print -u2 "heavy-lock: $v must be a number, not '${(P)v}'"; exit 64 }
done
LOCK=${HEAVY_LOCK_DIR:-}
if [[ -z $LOCK ]]; then
  LOCK=$(git -C "${0:A:h}" rev-parse --absolute-git-dir 2>/dev/null)/heavy-lock ||
    { print -u2 "heavy-lock: ${0:A:h} is not in a git checkout; set HEAVY_LOCK_DIR"; exit 64 }
fi
LOCK=${LOCK:A}

# --- which mode: sets $mode and $why ------------------------------------------------------------
npm_script() { # a package.json script by name
  if (( ${SHARED_SCRIPTS[(Ie)$1]} )); then mode=shared why="npm script $1 only reads"
  elif (( ${EXCLUSIVE_SCRIPTS[(Ie)$1]} )); then why="npm script $1 writes"
  else why="unclassified npm script '$1'"; fi
}
flags() { # skip leading switches that change nothing; 1 when an unknown option stands first
  while [[ ${a[1]:-} == -* ]]; do
    [[ ${a[1]} == (-s|--silent|-q|--quiet|-d|-y|--yes|--if-present|--loglevel=*|--color=*|--no-color) ]] || return 1
    shift a
  done
}
tool() { # a tool run directly: $a is its argv
  case ${a[1]:t} in
    (vitest) [[ ${a[2]:-} == run ]] || (( ${a[(Ie)--run]} )) || return; why="vitest run" ;;
    (tsc) (( ${a[(Ie)--noEmit]} )) || return
      (( ${a[(Ie)-b]} + ${a[(Ie)--build]} + ${a[(Ie)-i]} + ${a[(Ie)--incremental]} )) && return
      why="tsc --noEmit" ;;
    (eslint) why="eslint without --fix" ;;
    (prettier) (( ${a[(Ie)--check]} + ${a[(Ie)-c]} + ${a[(Ie)--list-different]} + ${a[(Ie)-l]} )) || return
      why="prettier --check" ;;
    (*) return ;;
  esac
  mode=shared
}
classify() {
  local -a a=("$@")
  mode=exclusive why="unclassified: $*"
  [[ ${HEAVY_LOCK_EXCLUSIVE:-} == 1 ]] && { why="HEAVY_LOCK_EXCLUSIVE=1"; return }
  while (( $#a )); do # look through wrapper prefixes
    case ${a[1]:t} in
      (with-node.sh|heavy-lock.sh) shift a ;;
      (env) shift a
        while [[ ${a[1]:-} == (-i|-|--|[A-Za-z_][A-Za-z0-9_]#=*) || ${a[1]:-} == -u && $#a -ge 2 ]]; do
          [[ ${a[1]} == -u ]] && shift a
          shift a
        done ;;
      (fnm) [[ ${a[2]:-} == exec ]] || break
        shift 2 a
        while [[ ${a[1]:-} == -* ]]; do [[ ${a[1]} == -- ]] && { shift a; break }; shift a; done ;;
      (*) break ;;
    esac
  done
  local x
  for x in "${a[@]}"; do # an argument that writes settles it, wherever it stands (after -- too)
    [[ $x == *--coverage* ]] && { why="coverage argument $x"; return }
    [[ $x == (--fix*|--write|-u|--update*) ]] && { why="writes files: $x"; return }
  done
  local cmd=${a[1]:-}; (( $#a )) && shift a
  case ${cmd:t} in
    (npm) flags || { why="unclassified npm option ${a[1]}"; return }
      case ${a[1]:-} in
        (ci|clean-install|ic|install|i|in|install-test|it|install-ci-test|cit|add|uninstall|un|unlink|remove|rm|r|update|up|upgrade|rebuild|rb|dedupe|ddp|prune|link|ln)
          why="npm ${a[1]} rewrites node_modules" ;;
        (test|t|tst) npm_script test ;;
        (run|run-script|rum|urn) shift a; flags || { why="unclassified npm option ${a[1]}"; return }
          (( $#a )) && npm_script ${a[1]} ;;
        (exec|x) shift a; [[ ${a[1]:-} == -- ]] && shift a; tool ;;
      esac ;;
    (npx) flags && tool ;;
    (pnpm|yarn|bun) [[ ${a[1]:-} == (run|run-script) && -n ${a[2]:-} ]] && npm_script ${a[2]} ;;
    (*) a=("$cmd" "${a[@]}"); tool ;;
  esac
}
classify "$@"
[[ ${HEAVY_LOCK_DRY_RUN:-} == 1 ]] && { print -r -- "$mode"$'\t'"$why"$'\t'"$LOCK"; exit 0 }

# --- a nested call runs at once under the claim of the wrapper that started its parent job -------
if [[ ${HEAVY_LOCK_HELD:-} == <->:* && ${HEAVY_LOCK_HELD#*:} == "$LOCK" ]]; then
  outer=${HEAVY_LOCK_HELD%%:*} outer_mode=
  [[ -e $LOCK/exclusive/$outer ]] && outer_mode=exclusive
  [[ -e $LOCK/shared/$outer ]] && outer_mode=shared
  if [[ -n $outer_mode ]] && kill -0 $outer 2>/dev/null; then
    if [[ $mode == exclusive && $outer_mode == shared ]]; then
      print -u2 "heavy-lock: refusing an exclusive job ($why) inside a shared one (pid $outer):" \
        "it would wait for its own parent. Run it on its own, or the outer job with HEAVY_LOCK_EXCLUSIVE=1."
      exit 75
    fi
    export HEAVY_LOCK_MODE=$outer_mode
    exec "$@"
  fi
fi

# --- helpers --------------------------------------------------------------------------------------
nap() { integer cs=$(( $1 * 100 )); zselect -t $(( cs > 0 ? cs : 1 )) }
alive() { # a claim's pid counts only while it runs this script: the lock outlives a crash or a
  kill -0 $1 2>/dev/null || return 1 # reboot, after which the pid may belong to another program
  (( $+commands[ps] )) || return 0
  [[ $(ps -ww -o command= -p $1 2>/dev/null) == *heavy-lock* ]]
}
live() { # live <kind>: $held = the other jobs' live claims of that kind; stale ones are removed
  held=()
  local f
  for f in $LOCK/$1/<->(N); do
    [[ ${f:t} == $$ ]] && continue
    if alive ${f:t}; then held+=($f)
    else rm -f -- $f && print -u2 "heavy-lock: removed a stale $1 claim (pid ${f:t} is not running it)"; fi
  done
}
holders() { local f; local -a h; for f in $held; do h+=("pid ${f:t} (${f:h:t}): $(cat -- $f 2>/dev/null)"); done; print -rn -- ${(j:; :)h} }
pause() { # one poll of a lock wait, ended after MAX_WAIT_S
  local e=$(( SECONDS - t0 ))
  if (( e >= MAX_WAIT_S )); then
    print -u2 "heavy-lock: gave up after ${e%.*}s waiting for $1; held by: $(holders)"
    exit 75
  fi
  if (( e >= note )); then
    print -u2 "heavy-lock: waiting for $1 (${e%.*}s so far) — held by: $(holders)"
    (( note += 300 ))
  fi
  nap $(( HEAVY_LOCK_POLL_S * (0.5 + RANDOM / 65536.0) )) # jittered, so two jobs do not keep colliding
}
free_pct() { # free memory in %, or nothing where the machine does not say
  local v=
  if [[ -n ${HEAVY_LOCK_TEST_FREE_PCT_FILE:-} ]]; then # test seam: inert unless set
    [[ -r $HEAVY_LOCK_TEST_FREE_PCT_FILE ]] && v=$(<$HEAVY_LOCK_TEST_FREE_PCT_FILE)
  else
    v=$(sysctl -n kern.memorystatus_level 2>/dev/null)
  fi
  [[ $v == <0-100> ]] && print -r -- $v
}

# --- until the job starts, a signal ends the wrapper; its claim (if any) goes with it --------------
trap 'rm -f -- $LOCK/shared/$$ $LOCK/exclusive/$$' EXIT
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP

# --- memory first: no claim is held while waiting on it -------------------------------------------
free=$(free_pct)
if [[ -n $free ]] && (( free < HEAVY_LOCK_MIN_FREE_PCT )); then
  t0=$SECONDS note=0
  while [[ -n $free ]] && (( free < HEAVY_LOCK_MIN_FREE_PCT )); do
    e=$(( SECONDS - t0 ))
    if (( e >= HEAVY_LOCK_MEM_WAIT_S )); then
      print -u2 "heavy-lock: free memory still ${free}% after ${e%.*}s; starting anyway: $*"
      break
    fi
    if (( e >= note )); then
      print -u2 "heavy-lock: free memory ${free}% < ${HEAVY_LOCK_MIN_FREE_PCT}%; waiting (${e%.*}s so far, at most ${HEAVY_LOCK_MEM_WAIT_S}s) before: $*"
      (( note += 300 ))
    fi
    nap $HEAVY_LOCK_MEM_POLL_S
    free=$(free_pct)
  done
fi

# --- take our turn ---------------------------------------------------------------------------------
mkdir -p $LOCK/shared $LOCK/exclusive || exit 1
t0=$SECONDS note=0
if [[ $mode == shared ]]; then
  while :; do # file a claim only while no exclusive job has one; check again after filing
    live exclusive
    if (( ! $#held )); then
      print -r -- "$*" > $LOCK/shared/$$
      live exclusive
      (( $#held )) || break
      rm -f -- $LOCK/shared/$$ # an exclusive job filed at the same moment: it goes first
    fi
    pause "the exclusive job to finish"
  done
else
  while :; do
    live exclusive
    if (( ! $#held )); then
      print -r -- "$*" > $LOCK/exclusive/$$
      live exclusive
      (( $#held )) || break
      rm -f -- $LOCK/exclusive/$$ # two exclusive jobs filed at once: both step back and retry
    fi
    pause "the other exclusive job to finish"
  done
  while live shared; (( $#held )); do pause "the shared jobs to finish"; done
fi

# --- run the job; pass INT, TERM and HUP on; keep the claim until it exits --------------------------
export HEAVY_LOCK_MODE=$mode HEAVY_LOCK_HELD=$$:$LOCK
job= trapped=0 pending=()
forward() { trapped=1; if [[ -n $job ]]; then kill -$1 $job 2>/dev/null; else pending+=($1); fi }
trap 'forward INT' INT; trap 'forward TERM' TERM; trap 'forward HUP' HUP
# a background job of a script would start with INT and QUIT ignored and stdin on /dev/null: undo both
if { : <&0 } 2>/dev/null; then ( trap - INT QUIT; exec "$@" ) <&0 &
else ( trap - INT QUIT; exec "$@" ) & fi
job=$!
for s in $pending; do kill -$s $job 2>/dev/null; done
wait $job; st=$?
while (( trapped && st > 128 )); do # a signal may have cut the wait short: wait for the job itself
  trapped=0
  wait $job 2>/dev/null; rc=$?
  (( rc == 127 )) && ! kill -0 $job 2>/dev/null && break # it had already ended: $st is its status
  st=$rc
done
exit $st
