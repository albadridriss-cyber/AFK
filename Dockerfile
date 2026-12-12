# Cloud image: no X11 / GTK / display libraries needed — the web GUI is served over HTTP.
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public

# Persistent data: config.json, logs/ and the Microsoft auth cache.
# Mount a Railway/Render/Fly.io volume at this path so restarts keep accounts & tokens.
ENV DATA_DIR=/data

EXPOSE 3000
CMD ["node", "--max-old-space-size=1024", "src/index.js"]
