#!/usr/bin/env bash
set -euo pipefail

export DISPLAY=:99

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

Xvfb :99 -screen 0 1440x900x24 -ac +extension GLX +render -noreset &
node /usr/local/bin/cdp-proxy.js &

CHROME_PATH="$(find /ms-playwright -path '*/chrome-linux*/chrome' -type f | head -n 1)"

if [ -z "$CHROME_PATH" ]; then
  echo "Could not find Playwright Chromium executable" >&2
  exit 1
fi

exec "$CHROME_PATH" \
  --remote-debugging-address=0.0.0.0 \
  --remote-debugging-port=9222 \
  --remote-allow-origins='*' \
  --user-data-dir=/data/reddit-bot/browser-profile \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-blink-features=AutomationControlled \
  --window-size=1366,768 \
  about:blank
