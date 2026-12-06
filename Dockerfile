# ============================================================
# NexIDE — Multi-stage Docker Build for Render Free Tier
# ============================================================

# ------ Stage 1: Install dependencies ------
FROM node:20-slim AS deps

RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/ ./scripts/
COPY prisma/ ./prisma/

RUN npm ci

# ------ Stage 2: Build the Next.js app ------
FROM node:20-slim AS builder

RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Generate Prisma client
RUN npx prisma generate

# Build Next.js (standalone output)
RUN npm run build

# ------ Stage 3: Production runner ------
FROM node:20-slim AS runner

WORKDIR /app

ENV HOSTNAME=0.0.0.0
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Copy standalone Next.js output
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# Expose the port (Render sets PORT env var)
EXPOSE 3000

# Start Next.js standalone; native shells run only on the local bridge
CMD ["node", "server.js"]
