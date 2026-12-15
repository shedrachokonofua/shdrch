FROM docker.io/oven/bun:1-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
WORKDIR /app
COPY package.json bun.lock ./
RUN --mount=type=cache,id=bun-shdrch,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production
COPY . .
ENV IMAGE_OUTPUT_DIR=/tmp
ENV UPLOAD=true
USER 1000:1000
CMD ["bun", "run", "cron/generate-images.ts"]
