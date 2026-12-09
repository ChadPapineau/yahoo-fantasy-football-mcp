#!/bin/zsh
# with-node.sh — run a command under this repo's Node version (.nvmrc) via fnm,
# without changing the machine's global default Node (other projects rely on it).
#
# Usage:  scripts/dev/with-node.sh <command> [args…]
#   e.g.  scripts/dev/with-node.sh npm test -- src/domain/scoring
#
# The command takes this script's place (exec) with the PATH `fnm exec` gives that version. Run
# through `fnm exec` itself, it would have fnm as its parent, and fnm dies of INT, TERM or HUP
# without passing the signal on: the command ran on, unseen by whoever sent the signal.
set -euo pipefail
(( $# )) || { print -u2 "usage: with-node.sh <command> [args…]"; exit 64 }
ROOT=${0:A:h:h:h}
ver=$(<"$ROOT/.nvmrc")
PATH=$(fnm exec --using="$ver" -- printenv PATH)
export PATH
exec "$@"
