# Baileys talks to WhatsApp over a WebSocket, so no browser is needed and the
# image is plain Node.
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

CMD ["node", "--max-old-space-size=256", "index.js"]
