#!/bin/sh
set -eu
docker build -q -t browsa-test . > /dev/null
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT
for file in "$@"; do
  docker run --rm --init --shm-size=1g --cap-drop ALL --cap-add SYS_CHROOT \
    --security-opt no-new-privileges:true --security-opt "seccomp=$PWD/chromium-seccomp.json" \
    -v "$PWD/src:/app/src:ro" -v "$PWD/test:/app/test:ro" -v "$PWD/scripts:/app/scripts:ro" \
    browsa-test xvfb-run -a node --test --test-concurrency=1 "$file" > "$logs/$(basename "$file")" 2>&1 &
  echo "$! $file" >> "$logs/pids"
done
failed=0
while read -r pid file; do
  wait "$pid" || failed=1
  cat "$logs/$(basename "$file")"
done < "$logs/pids"
exit "$failed"
