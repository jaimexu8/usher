FROM node:24.20.0-alpine

RUN apk add --no-cache ffmpeg

# DeepFilterNet 3 speech enhancement (model built in) for the web editor's noise filter.
ADD --checksum=sha256:70775e251eee44c0f2451a1e833326cf8bcbbe304d3e7cd12851e6fce72ef7da --chmod=755 \
  https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/deep-filter-0.5.6-x86_64-unknown-linux-musl \
  /usr/local/bin/deep-filter

WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

USER node
CMD ["node", "src/index.ts"]
