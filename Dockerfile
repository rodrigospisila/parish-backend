# Parish API (NestJS + Prisma) — imagem única para o Railway.
# Build multi-stage: instala deps + gera Prisma + compila; runtime enxuto roda
# as migrations e sobe a API.

# ---- build ----
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends openssl python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
# Só npm ci: instala exatamente o package-lock.json e FALHA se ele divergir do
# package.json (antes caía em "npm install" e cada build resolvia versões novas).
# O npm é o único gerenciador do backend — não há pnpm-lock.yaml.
RUN npm ci
COPY . .
RUN npx prisma generate
RUN npm run build

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/package.json ./package.json
# O Railway injeta PORT; o main.ts o lê (default 3000).
EXPOSE 3000
# Aplica as migrations e sobe a API. migrate deploy é idempotente e seguro.
# O exec troca o sh pelo node: o SIGTERM do deploy chega à API, que desliga
# de forma ordenada (enableShutdownHooks no main.ts).
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/main"]
