ARG APT_MIRROR=deb.debian.org
FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig*.json ./
COPY src/ ./src/
RUN pnpm build
# 单独安装运行依赖，避免把开发依赖和本机的原生模块带入镜像。
RUN mkdir /prod && cp package.json pnpm-lock.yaml pnpm-workspace.yaml /prod/ \
  && cd /prod && pnpm install --prod --offline --frozen-lockfile

FROM node:24-bookworm-slim AS runner
ARG APT_MIRROR
WORKDIR /app
ENV NODE_ENV=production
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 ffmpeg time \
  && rm -rf /var/lib/apt/lists/* \
  && (ffmpeg -hide_banner -filters 2>/dev/null | grep -q ' drawtext ' \
      || (echo "FATAL: ffmpeg lacks the drawtext filter — subtitle/text composition would break" && exit 1))
COPY --from=builder /app/dist/ ./dist/
COPY --from=builder /prod/node_modules/ ./node_modules/
COPY public/fonts/ ./public/fonts/
USER node
EXPOSE 8080
ENTRYPOINT ["node", "dist/server/main.js"]
