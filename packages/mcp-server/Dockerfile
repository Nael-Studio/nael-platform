# syntax=docker/dockerfile:1.7

FROM oven/bun:1.3.5 AS builder

WORKDIR /app

# Copy repository source
COPY . .

# The workspace installs every dependency into the root node_modules, so there
# is no per-package node_modules to copy. Bundle each entrypoint into a
# self-contained file instead; the image then needs no node_modules at all.
RUN bun install --frozen-lockfile \
  && bun build \
    packages/mcp-server/src/index.ts \
    packages/mcp-server/src/sse-server.ts \
    packages/mcp-server/src/streamable-server.ts \
    --target bun \
    --outdir /out/dist

FROM oven/bun:1.3.5 AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /out/dist ./dist

USER bun
EXPOSE 3000

# Default to the SSE server; override with another entrypoint if needed
CMD ["bun", "dist/sse-server.js"]
