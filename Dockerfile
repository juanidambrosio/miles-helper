# Fargate task is X86_64. On Apple Silicon build with:
#   docker build --platform linux/amd64 -t iberia-avios-daily-refresh .
FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CHROME_NO_SANDBOX=1 \
    AVIOS_CHROME_USER_DATA_DIR=/tmp/avios-profile \
    DISPLAY=:99 \
    HOME=/tmp \
    NODE_ENV=production

# Google Chrome itself: iberia.js launches Playwright with channel "chrome",
# which uses the system Chrome binary rather than Playwright's Chromium.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg \
    && mkdir -p /usr/share/keyrings \
    && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
       | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
    && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" \
       > /etc/apt/sources.list.d/google-chrome.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends google-chrome-stable xvfb \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Separate from the repo package.json, which is "type": "module".
# iberia.js is CommonJS and must resolve require() from this directory.
COPY docker/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund \
    && npx playwright install-deps chrome \
    && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src/clients/iberia.js /app/iberia.js
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh \
    && mkdir -p /tmp/avios-profile /app/out

ENTRYPOINT ["/entrypoint.sh"]
