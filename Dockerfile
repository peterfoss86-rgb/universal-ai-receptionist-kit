# syntax=docker/dockerfile:1
# HVAC ResponseOps AI Receptionist - production image for Fly.io (London / lhr)
# Multi-stage: compile TypeScript with dev deps, then run compiled JS with prod deps only.

# ---------- Stage 1: build ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ---------- Stage 2: runtime ----------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=3080 \
    COMPANY_CONFIG_PATH=config/firm-config.json \
    STORE_FILE_PATH=data/receptionist-store.json
# DRY_RUN is deliberately NOT set here. The app defaults to dry-run (safe) unless
# DRY_RUN=false is supplied at runtime via Fly secrets/env:
#   fly secrets set DRY_RUN=false
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY config ./config

# Local JSON store (call logs, transcripts, spend). Ephemeral unless a Fly volume is mounted at /app/data.
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 3080

CMD ["node", "dist/index.js"]
