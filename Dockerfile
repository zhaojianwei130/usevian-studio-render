ARG APT_MIRROR=deb.debian.org
# trixie 自带 FFmpeg 7.1，与开发和测试用的版本一致；bookworm 只有 5.1，执行器用到的滤镜行为不同。
FROM node:24-trixie-slim AS builder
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

FROM node:24-trixie-slim AS runner
ARG APT_MIRROR
WORKDIR /app
ENV NODE_ENV=production
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
  && apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=5 ffmpeg time \
  && rm -rf /var/lib/apt/lists/* \
  && ffmpeg -hide_banner -version | head -1 \
  && for f in drawtext xfade zscale tonemap gblur tpad bench lutrgb overlay; do \
       ffmpeg -hide_banner -filters 2>/dev/null | grep -q " $f " \
         || { echo "FATAL: ffmpeg 缺少滤镜 $f（执行器或 HDR 映射需要）"; exit 1; }; \
     done
COPY --from=builder /app/dist/ ./dist/
COPY --from=builder /prod/node_modules/ ./node_modules/
COPY public/fonts/ ./public/fonts/
USER node
EXPOSE 8080
ENTRYPOINT ["node", "dist/server/main.js"]
