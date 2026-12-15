#!/usr/bin/env bash
# Spike outfit-refs. Survives a closed browser tab: the runner is detached, this shell only
# follows its log. bash run.sh — stage 1; bash run.sh 2.5 — stage 2 with that cfg. The same command again: attaches to a live run or finishes the missing images.
set -u
cd "$(dirname "$(readlink -f "$0")")" || exit 1
mkdir -p work
exec 9>work/.lock
if flock -n 9; then
  python3 outfit.py check || exit $?
  : > work/run.log
  nohup python3 outfit.py run "$@" >> work/run.log 2>&1 < /dev/null &
  echo $! > work/run.pid
else
  echo "прогон уже идёт — показываю его лог"
fi
exec 9>&-
tail -n +1 --pid="$(cat work/run.pid)" -f work/run.log
