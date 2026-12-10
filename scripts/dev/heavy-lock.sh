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
#   manager, builds, any argument containing --coverage (after `--` too), an argument that makes a
#   tool write (--fix…, --write, -w, -u, --update…, --init, -b, --build, -i, --incremental,
#   `--noEmit false`), a non-empty UPDATE_* variable (the tests' switches that rewrite tracked
#   files: UPDATE_EVALS, UPDATE_GOLDEN), and any command not known to only read. SHARED (alongside
#   other shared jobs): the package.json scripts listed below as shared, `vitest run`,
#   `tsc --noEmit`, `eslint`, `prettier --check|-c|--list-different|-l`. Looked through first:
#   `env [-i] [-u NAME] [NAME=value…]`, `with-node.sh`, `heavy-lock.sh` and `fnm exec [options] [--]`;
#   then `npm run|run-script|test|exec|x`, `npx`, `pnpm|yarn|bun run`. HEAVY_LOCK_EXCLUSIVE=1
#   forces exclusive. The job sees HEAVY_LOCK_MODE=shared|exclusive. HEAVY_LOCK_DRY_RUN=1 prints
#   "<mode> <reason> <lock dir> <settings>" (tab-separated) and runs nothing.
# - Memory. While free memory (macOS: `sysctl -n kern.memorystatus_level`) is below
#   HEAVY_LOCK_MIN_FREE_PCT (default 10), wait, polling every HEAVY_LOCK_MEM_POLL_S (10 s), at
#   most HEAVY_LOCK_MEM_WAIT_S (1800 s), then start anyway with a warning. No reading (Linux, CI):
#   no check. This comes first, so a job waiting on memory holds no claim and blocks nobody.
# - Lock. <this checkout's git dir>/heavy-lock (each worktree has its own; HEAVY_LOCK_DIR
#   overrides) holds one file per running job, named by this wrapper's pid: shared/<pid> or
#   exclusive/<pid>. It holds the wrapper's start time, the command, and, once the job runs, the
#   job's pid and start time. An exclusive job files its claim (new shared jobs wait from then
#   on), then waits for the running shared jobs; every job looks again after filing, so two that
#   file at the same moment never both go. A claim counts while its wrapper or its job runs (the
#   same pid with the same start time, per `ps`); it is removed only on evidence that both have
#   ended (`ps`, or `kill` where ps cannot run), so a crash, a reboot or a SIGKILL to the wrapper
#   alone frees it once the job has ended too. A `ps` that finds nothing, or fails, is evidence only
#   if `kill` then reports no such process. A claim that cannot be filed ends the wrapper (exit 73).
#   Every wait for a turn ends after MAX_WAIT_S (default 5400): exit 75, naming the holders. Polls
#   every HEAVY_LOCK_POLL_S (1 s).
# - Signals. INT, TERM and HUP go to the job and to every process under it, as Ctrl-C in a
#   terminal reaches the whole foreground group: a prefix may die of a signal without passing it
#   on (fnm does; npm does with HUP). The claim is kept while the job runs and, once it has
#   exited, while a process the signal reached still runs, for at most HEAVY_LOCK_SIGNAL_WAIT_S
#   (60 s; the wait names each such process and its command, so it can be ended by hand). The
#   wrapper exits with the job's status (128 + the signal if it died of it). A signal before the
#   job starts ends the wait (exit 128 + the signal). Limit: a signal sent to the whole group
#   (Ctrl-C, a closed terminal) reaches each prefix directly too; one that dies of it at once (npm,
#   of HUP) leaves its children to pid 1 before the wrapper can list them, so the claim can go while
#   such a child still finishes its own handling of the signal (for seconds, where measured).
# - Nested calls (a job calling this wrapper again) run at once under the outer claim
#   (HEAVY_LOCK_HELD) while that claim counts, its wrapper killed or not. An exclusive command
#   inside a shared job is refused (exit 75): it would wait for its own parent forever. Run it on
#   its own, or the outer job with HEAVY_LOCK_EXCLUSIVE=1.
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
: ${HEAVY_LOCK_MEM_WAIT_S:=1800} ${HEAVY_LOCK_MEM_POLL_S:=10} ${HEAVY_LOCK_SIGNAL_WAIT_S:=60}
SETTINGS=(MAX_WAIT_S HEAVY_LOCK_POLL_S HEAVY_LOCK_MIN_FREE_PCT HEAVY_LOCK_MEM_WAIT_S HEAVY_LOCK_MEM_POLL_S
  HEAVY_LOCK_SIGNAL_WAIT_S)
for v in $SETTINGS; do
  [[ ${(P)v} == [0-9]##(.[0-9]##|) ]] || { print -ru2 -- "heavy-lock: $v must be a number, not '${(P)v}'"; exit 64 }
done
LOCK=${HEAVY_LOCK_DIR:-}
if [[ -z $LOCK ]]; then
  LOCK=$(git -C "${0:A:h}" rev-parse --absolute-git-dir 2>/dev/null)/heavy-lock ||
    { print -ru2 -- "heavy-lock: ${0:A:h} is not in a git checkout; set HEAVY_LOCK_DIR"; exit 64 }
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
tool() { # a tool run directly: $a is its argv (the arguments that write were handled before)
  case ${a[1]:t} in
    (vitest) [[ ${a[2]:-} == run ]] || (( ${a[(Ie)--run]} )) || return; why="vitest run" ;;
    (tsc) (( ${a[(Ie)--noEmit]} )) || return; why="tsc --noEmit" ;;
    (eslint) why="eslint without --fix" ;;
    (prettier) (( ${a[(Ie)--check]} + ${a[(Ie)-c]} + ${a[(Ie)--list-different]} + ${a[(Ie)-l]} )) || return
      why="prettier --check" ;;
    (*) return ;;
  esac
  mode=shared
}
classify() {
  local -a a=("$@")
  local x prev=
  mode=exclusive why="unclassified: $*"
  [[ ${HEAVY_LOCK_EXCLUSIVE:-} == 1 ]] && { why="HEAVY_LOCK_EXCLUSIVE=1"; return }
  for x in ${(k)parameters[(I)UPDATE_*]}; do # the tests' switches that rewrite tracked files
    [[ ${parameters[$x]} == *export* && -n ${(P)x} ]] && { why="writes files: $x=${(P)x}"; return }
  done
  while (( $#a )); do # look through wrapper prefixes
    case ${a[1]:t} in
      (with-node.sh|heavy-lock.sh) shift a ;;
      (env) shift a
        while [[ ${a[1]:-} == (-i|-|--|[A-Za-z_][A-Za-z0-9_]#=*) || ${a[1]:-} == -u && $#a -ge 2 ]]; do
          [[ ${a[1]} == UPDATE_*=?* ]] && { why="writes files: ${a[1]}"; return }
          [[ ${a[1]} == -u ]] && shift a
          shift a
        done ;;
      (fnm) [[ ${a[2]:-} == exec ]] || break
        shift 2 a
        while [[ ${a[1]:-} == -* ]]; do
          case ${a[1]} in
            (--) shift a; break ;;
            (--using|--node-dist-mirror|--fnm-dir|--log-level|--arch|--version-file-strategy)
              (( $#a >= 2 )) && shift 2 a || shift a ;; # an option and its value
            (*) shift a ;;
          esac
        done ;;
      (*) break ;;
    esac
  done
  for x in "${a[@]}"; do # an argument that writes settles it, wherever it stands (after -- too)
    [[ $x == *--coverage* ]] && { why="coverage argument $x"; return }
    [[ $x == (--fix*|--write|-w|-u|--update*|--init|-b|--build|-i|--incremental) ]] &&
      { why="writes files: $x"; return }
    [[ ${prev:l} == --noemit && ${x:l} == false ]] && { why="writes files: $prev $x"; return }
    prev=$x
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
if [[ ${HEAVY_LOCK_DRY_RUN:-} == 1 ]]; then
  s=(); for v in $SETTINGS; do s+=("$v=${(P)v}"); done
  print -r -- "$mode"$'\t'"$why"$'\t'"$LOCK"$'\t'"$s"
  exit 0
fi

# --- reading a claim ------------------------------------------------------------------------------
nap() { integer cs=$(( $1 * 100 )); zselect -t $(( cs > 0 ? cs : 1 )) }
started() { # started <pid>: when it started, per ps (UTC, C locale, single spaces); else ps's status
  local s; s=$(LC_ALL=C TZ=UTC ps -o lstart= -p $1 2>/dev/null) || return
  [[ -n ${s//[[:space:]]/} ]] || return 2
  print -r -- ${(j: :)${=s}}
}
alive() { # alive <pid> <start>: false only on evidence that this process has ended
  local now; now=$(started $1)
  case $? in
    (0) [[ -z $2 || $now == "$2" ]] ;; # the same process (no start recorded: whatever has the pid)
    # ps found nothing, or could not run (a sandbox) or failed (a ps without these options exits 1
    # too): only kill's "no such process" is evidence
    (*) [[ $(LC_ALL=C; kill -0 $1 2>&1) != *'no such process'* ]] ;;
  esac
}
running() { # running <claim>: 0 while its wrapper or its job runs, 1 once both have ended, 2 if gone
  [[ -r $1 ]] || return 2
  local -a l w; local x s= j= js=
  { l=("${(@f)$(<$1)}") } 2>/dev/null
  for x in $l; do
    case $x in
      (start\ *) s=${x#start } ;;
      (job\ *) w=(${=x}); j=${w[2]:-} js=${(j: :)w[3,-1]} ;;
    esac
  done
  alive ${1:t} "$s" || { [[ $j == <-> ]] && alive $j "$js" }
}

# --- a nested call runs at once under the claim of the wrapper that started its parent job -------
if [[ ${HEAVY_LOCK_HELD:-} == <->:* && ${HEAVY_LOCK_HELD#*:} == "$LOCK" ]]; then
  outer=${HEAVY_LOCK_HELD%%:*} outer_mode=
  # the outer claim counts while its wrapper or its job runs: a wrapper killed alone (SIGKILL)
  # leaves its job holding the claim, and a nested call from that job must not wait for it
  for k in exclusive shared; do
    running $LOCK/$k/$outer && { outer_mode=$k; break }
  done
  if [[ -n $outer_mode ]]; then
    if [[ $mode == exclusive && $outer_mode == shared ]]; then
      print -ru2 -- "heavy-lock: refusing an exclusive job ($why) inside a shared one (pid $outer):" \
        "it would wait for its own parent. Run it on its own, or the outer job with HEAVY_LOCK_EXCLUSIVE=1."
      exit 75
    fi
    export HEAVY_LOCK_MODE=$outer_mode
    exec "$@"
  fi
fi

# --- helpers --------------------------------------------------------------------------------------
live() { # live <kind>: $held = the other jobs' live claims of that kind; stale ones are removed
  held=()
  local f
  for f in $LOCK/$1/<->(N); do
    [[ ${f:t} == $$ ]] && continue
    running $f
    case $? in
      (0) held+=($f) ;;
      (1) rm -- $f 2>/dev/null && # only the job that removed it says so
            print -ru2 -- "heavy-lock: removed a stale $1 claim (pid ${f:t} and its job have ended)" ;;
    esac
  done
}
holders() {
  local f; local -a h l c
  for f in $held; do
    { l=("${(@f)$(<$f)}") } 2>/dev/null; c=(${(M)l:#cmd *})
    h+=("pid ${f:t} (${f:h:t}): ${${c[1]:-}#cmd }")
  done
  print -rn -- ${(j:; :)h}
}
pause() { # one poll of a lock wait, ended after MAX_WAIT_S
  local -F e=$(( SECONDS - t0 ))
  if (( e >= MAX_WAIT_S )); then
    print -ru2 -- "heavy-lock: gave up after ${e%.*}s waiting for $1; held by: $(holders)"
    exit 75
  fi
  if (( e >= note )); then
    print -ru2 -- "heavy-lock: waiting for $1 (${e%.*}s so far) — held by: $(holders)"
    (( note += 300 ))
  fi
  nap $(( HEAVY_LOCK_POLL_S * (0.5 + RANDOM / 65536.0) )) # jittered, so two jobs do not keep colliding
}
file() { # file <kind>: this job's claim; a claim that cannot be written ends the wrapper
  { print -r -- "start $me"$'\n'"cmd ${(j: :)${(@q+)argv_}}" > $LOCK/$1/$$ } 2>/dev/null ||
    { print -ru2 -- "heavy-lock: cannot file a claim in $LOCK/$1"; exit 73 }
}
gate() { # test seam, inert unless set: hold before filing a claim until the file exists
  [[ -n ${HEAVY_LOCK_TEST_GATE:-} ]] || return 0
  : >> $HEAVY_LOCK_TEST_GATE.reached
  until [[ -e $HEAVY_LOCK_TEST_GATE ]]; do nap 0.02; done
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
typeset -F e
free=$(free_pct)
if [[ -n $free ]] && (( free < HEAVY_LOCK_MIN_FREE_PCT )); then
  t0=$SECONDS note=0
  while [[ -n $free ]] && (( free < HEAVY_LOCK_MIN_FREE_PCT )); do
    e=$(( SECONDS - t0 ))
    if (( e >= HEAVY_LOCK_MEM_WAIT_S )); then
      print -ru2 -- "heavy-lock: free memory still ${free}% after ${e%.*}s; starting anyway: $*"
      break
    fi
    if (( e >= note )); then
      print -ru2 -- "heavy-lock: free memory ${free}% < ${HEAVY_LOCK_MIN_FREE_PCT}%; waiting (${e%.*}s so far, at most ${HEAVY_LOCK_MEM_WAIT_S}s) before: $*"
      (( note += 300 ))
    fi
    nap $HEAVY_LOCK_MEM_POLL_S
    free=$(free_pct)
  done
fi

# --- take our turn ---------------------------------------------------------------------------------
mkdir -p $LOCK/shared $LOCK/exclusive 2>/dev/null ||
  { print -ru2 -- "heavy-lock: cannot make the lock directory $LOCK"; exit 73 }
argv_=("$@") me=$(started $$) # what the claim records: the command, and who runs it
t0=$SECONDS note=0
if [[ $mode == shared ]]; then
  while :; do # file a claim only while no exclusive job has one; look again after filing
    live exclusive
    if (( ! $#held )); then
      gate; file shared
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
      gate; file exclusive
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
job= ended=0 trapped=0 pending=() reached=()
under() { # reply = the given pids and every process under them
  local -A kids; local p pp; local -a q=($@)
  LC_ALL=C ps -A -o pid=,ppid= 2>/dev/null | while read -r p pp; do kids[$pp]+=" $p"; done
  reply=()
  while (( $#q )); do
    p=$q[1]; shift q
    (( p > 1 )) || continue
    reply+=($p) q+=(${=kids[$p]:-})
  done
  reply=(${(u)reply})
}
forward() { # a signal goes to the job and every process under it, which are remembered
  trapped=1
  [[ -n $job ]] || { pending+=($1); return }
  local -a from=(${reached:#$job}); (( ended )) || from+=($job)
  under $from; reached=($reply)
  (( $#reached )) && kill -$1 $reached 2>/dev/null
}
trap 'forward INT' INT; trap 'forward TERM' TERM; trap 'forward HUP' HUP
# a background job of a script would start with INT and QUIT ignored and stdin on /dev/null: undo both
if { : <&0 } 2>/dev/null; then ( trap - INT QUIT; exec "$@" ) <&0 &
else ( trap - INT QUIT; exec "$@" ) & fi
job=$!
# the claim names the job too, so it still counts if the wrapper alone is killed (SIGKILL)
{ print -r -- "job $job $(started $job)" >> $LOCK/$mode/$$ } 2>/dev/null
for s in $pending; do forward $s; done
wait $job; st=$?
while (( trapped && st > 128 )); do # a signal may have cut the wait short: wait for the job itself
  trapped=0
  wait $job 2>/dev/null; rc=$?
  (( rc == 127 )) && ! kill -0 $job 2>/dev/null && break # it had already ended: $st is its status
  st=$rc
done
ended=1
# a process a signal reached may outlive the job (its parent died without passing the signal on):
# the claim stays until those have ended too, at most HEAVY_LOCK_SIGNAL_WAIT_S, so that a Ctrl-C
# returns even when such a process ignores the signal; each is named, to be ended by hand
named() { # named <pid>…: "<pid> <command>" for each, joined by "; "
  local -a w; local p c
  for p; do
    c=$(LC_ALL=C ps -o command= -p $p 2>/dev/null); w+=("$p ${${c//[[:cntrl:]]/ }:-?}")
  done
  print -rn -- ${(j:; :)w}
}
t0=$SECONDS note=0
while left=(); for p in ${reached:#$job}; do kill -0 $p 2>/dev/null && left+=($p); done; (( $#left )); do
  e=$(( SECONDS - t0 ))
  if (( e >= HEAVY_LOCK_SIGNAL_WAIT_S )); then
    print -ru2 -- "heavy-lock: gave up after ${e%.*}s waiting for the job's processes to exit; the claim is released, and these still run: $(named $left)"
    break
  fi
  if (( e >= note )); then
    print -ru2 -- "heavy-lock: the job has exited; its processes are still running, so the claim stays (at most ${HEAVY_LOCK_SIGNAL_WAIT_S}s): $(named $left)"
    (( note += 300 ))
  fi
  nap $HEAVY_LOCK_POLL_S
done
exit $st
