# STALE: not used by the clippity-agent sprite (Sprites 1 runs the source
# directly via `sprite-env services`; see the root README). Kept for reference.
FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY . .

ENV PORT=8787
EXPOSE 8787

CMD ["npm", "start"]
