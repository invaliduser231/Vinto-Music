FROM rust:1.101.0-slim-bookworm AS fluxer-voice

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates cmake g++ git make perl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /native

COPY native/fluxer-voice/scripts ./scripts
RUN ./scripts/fetch-dave.sh

COPY native/fluxer-voice/Cargo.toml native/fluxer-voice/Cargo.lock native/fluxer-voice/build.rs ./
RUN mkdir src \
  && touch src/lib.rs \
  && cargo build --release --locked

COPY native/fluxer-voice/src ./src
RUN touch src/lib.rs \
  && cargo build --release --locked \
  && mkdir -p /out/licenses \
  && cp target/release/libvinto_fluxer_voice.so /out/fluxer-voice.node \
  && cp third-party/NOTICE /out/licenses/NOTICE \
  && cp third-party/libdave/LICENSE /out/licenses/libdave \
  && cp third-party/mlspp/LICENSE /out/licenses/mlspp

FROM node:26-bookworm-slim AS build

ENV NODE_OPTIONS="--max-old-space-size=1024 --openssl-legacy-provider"

WORKDIR /app

RUN npm install -g pnpm@12.18.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
RUN pnpm install --frozen-lockfile

COPY src ./src
COPY scripts ./scripts

RUN pnpm run build

FROM node:26-bookworm-slim AS runtime

ARG BGUTIL_YTDLP_POT_PROVIDER_VERSION=2.0.2

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=1024 --openssl-legacy-provider" \
    DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
  && case "$(uname -m)" in aarch64) ytdlp=yt-dlp_linux_aarch64 ;; *) ytdlp=yt-dlp_linux ;; esac \
  && curl -fL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$ytdlp" -o /usr/local/bin/yt-dlp \
  && chmod 755 /usr/local/bin/yt-dlp \
  && mkdir -p /etc/yt-dlp/plugins \
  && curl -L "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/download/${BGUTIL_YTDLP_POT_PROVIDER_VERSION}/bgutil-ytdlp-pot-provider.zip" -o /etc/yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN npm install -g pnpm@12.18.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

COPY --from=build /app/dist ./dist
COPY --from=fluxer-voice /out ./native/fluxer-voice
COPY assets/fonts ./assets/fonts

CMD ["node", "dist/src/index.js"]
