# Fargate task is X86_64. On Apple Silicon build with:
#   docker build --platform linux/amd64 -t iberia-avios-daily-refresh .
FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CHROME_NO_SANDBOX=1 \
    AVIOS_CHROME_USER_DATA_DIR=/tmp/avios-profile \
    XDG_CACHE_HOME=/opt/camoucat-cache \
    DISPLAY=:99 \
    HOME=/tmp \
    NODE_ENV=production

# Camoucat is a Firefox build. These libraries are what that build needs,
# plus Xvfb for the headed session Fargate has no desktop for.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      xvfb \
      fonts-liberation \
      fonts-noto-color-emoji \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libatspi2.0-0 \
      libcairo2 \
      libcups2 \
      libdbus-1-3 \
      libdbus-glib-1-2 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0 \
      libgtk-3-0 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libpangocairo-1.0-0 \
      libx11-6 \
      libx11-xcb1 \
      libxcb1 \
      libxcomposite1 \
      libxcursor1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxi6 \
      libxkbcommon0 \
      libxrandr2 \
      libxrender1 \
      libxss1 \
      libxt6 \
      libxtst6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Separate from the repo package.json. iberia.js is CommonJS and loads
# Camoucat with a dynamic import, resolved from this directory.
COPY docker/package.json ./package.json
RUN mkdir -p /opt/camoucat-cache \
    && npm install --omit=dev --no-audit --no-fund \
    && npx camoucat fetch \
    && node --input-type=module -e "import { ensureModel } from 'fpgen-js'; await ensureModel();" \
    && rm -rf /root/.npm

COPY src/clients/iberia.js /app/iberia.js
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh \
    && mkdir -p /tmp/avios-profile /app/out

ENTRYPOINT ["/entrypoint.sh"]
