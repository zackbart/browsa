set -eu
umask 077
install -d -m 700 /tmp/worker
for file in master-password client-id client-secret; do
  install -m 400 "/run/worker/$file" "/tmp/worker/$file"
done
chown -R 1001:1001 /tmp/worker
exec setpriv --reuid=1001 --regid=1001 --clear-groups node scripts/bitwarden.ts /run/grants.json /tmp/worker
