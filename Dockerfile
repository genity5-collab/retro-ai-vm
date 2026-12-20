FROM node:20-slim
# Chromium + fonts (lite mode fits the Render free 512MB plan).
# Desktop packages are installed too so DESKTOP=1 works on a paid plan (>=2GB RAM).
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
      xvfb x11vnc novnc websockify openbox \
    && rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_SKIP_DOWNLOAD=true CHROME_PATH=/usr/bin/chromium NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
EXPOSE 10000
CMD ["node", "server.js"]
