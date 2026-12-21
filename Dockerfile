FROM node:24.20.0-alpine

RUN apk add --no-cache ffmpeg zlib

# DeepFilterNet 3 speech enhancement (model built in) for the web editor's noise filter.
ADD --checksum=sha256:70775e251eee44c0f2451a1e833326cf8bcbbe304d3e7cd12851e6fce72ef7da --chmod=755 \
  https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/deep-filter-0.5.6-x86_64-unknown-linux-musl \
  /usr/local/bin/deep-filter

# yt-dlp streams YouTube audio for the music player. Bump it when YouTube breaks playback.
ADD --checksum=sha256:89b0837c112fc0edce8a4974a908b962215f3e5b4af0a168429203e4a26435e1 \
  https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp_musllinux.zip \
  /tmp/yt-dlp.zip
RUN unzip -q /tmp/yt-dlp.zip -d /opt/yt-dlp && rm /tmp/yt-dlp.zip \
  && ln -s /opt/yt-dlp/yt-dlp_musllinux /usr/local/bin/yt-dlp

WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

USER node
CMD ["node", "src/index.ts"]
