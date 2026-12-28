FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server.js warehouse-read-api.js warehouse-receipts.js warehouse-documents.js warehouse-batches.js warehouse-suggestions.js warehouse-portal.js ./
COPY public ./public
FROM base AS test
COPY test ./test
RUN npm test
FROM base AS production
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 DATA_DIR=/data PUBLIC_ORIGIN=https://warehouse.tinsmartfm.com
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
