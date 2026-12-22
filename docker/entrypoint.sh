#!/bin/sh
set -eu

# ECS used to inject IBERIA_* / MONGO_KEY. The script reads AVIOS_* and MONGO_URL.
if [ -z "${AVIOS_USERNAME:-}" ] && [ -n "${IBERIA_USERNAME:-}" ]; then
  export AVIOS_USERNAME="$IBERIA_USERNAME"
fi
if [ -z "${AVIOS_PASSWORD:-}" ] && [ -n "${IBERIA_PASSWORD:-}" ]; then
  export AVIOS_PASSWORD="$IBERIA_PASSWORD"
fi
if [ -z "${MONGO_URL:-}" ] && [ -n "${MONGO_KEY:-}" ]; then
  export MONGO_URL="$MONGO_KEY"
fi

mkdir -p "${AVIOS_CHROME_USER_DATA_DIR}" /app/out /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix

# Fargate has no desktop. Xvfb is the screen Camoucat uses for a headed session.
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

exec /usr/local/bin/node /app/iberia.js "$@"
