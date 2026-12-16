#!/bin/sh
set -eu
export DISPLAY=:99
if [ "${BROWSA_VNC:-0}" = "1" ]; then
  Xvnc "$DISPLAY" -geometry 1300x800 -depth 24 -rfbport 5900 -SecurityTypes None -AlwaysShared=1 -AcceptCutText=1 -SendCutText=1 -nolisten tcp -localhost=0 &
  display_pid=$!
  for attempt in $(seq 1 100); do
    kill -0 "$display_pid"
    if [ -S /tmp/.X11-unix/X99 ]; then
      openbox --config-file /etc/xdg/openbox/rc.xml &
      websockify --web=/usr/share/novnc 7319 127.0.0.1:5900 &
      exec node src/main.ts
    fi
    sleep 0.05
  done
  exit 1
fi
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
