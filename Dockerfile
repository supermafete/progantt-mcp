# syntax=docker/dockerfile:1.7
#
# Cloud Run image for the Progantt MCP server.
# Build stage compiles TypeScript; runtime stage runs the bundle on Node 22.

FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --production

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js"]
