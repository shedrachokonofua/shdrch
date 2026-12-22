FROM docker.io/oven/bun:1-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,id=bun-shdrch,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production
COPY . .
ENV IMAGE_OUTPUT_DIR=/tmp
ENV UPLOAD=true
USER 1000:1000
CMD ["bun", "run", "cron/generate-images.ts"]
