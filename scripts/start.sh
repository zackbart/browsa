#!/bin/sh
set -eu
export DISPLAY=:99
Xvfb "$DISPLAY" -screen 0 1280x720x24 -nolisten tcp -displayfd 3 3>/tmp/display-ready &
display_pid=$!
for attempt in $(seq 1 100); do
  kill -0 "$display_pid"
  if [ -s /tmp/display-ready ]; then
    exec node src/main.ts
  fi
  sleep 0.05
done
exit 1
