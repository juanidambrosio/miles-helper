#!/bin/sh
set -eu

mkdir -p "${AVIOS_CHROME_USER_DATA_DIR}" /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

Xvfb :99 -screen 0 1440x1000x24 -ac -nolisten tcp &
i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
  i=$((i + 1))
  if [ "$i" -gt 50 ]; then
    echo "Xvfb did not create a display" >&2
    exit 1
  fi
  sleep 0.1
done

exec /usr/local/bin/node /app/src/scripts/testIberiaLogin.js
