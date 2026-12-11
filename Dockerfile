# نزّل — video downloader (yt-dlp + ffmpeg)
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# yt-dlp + browser impersonation (needed by TikTok / Instagram / Facebook)
RUN pip3 install --break-system-packages --no-cache-dir -U \
      yt-dlp "curl_cffi>=0.10,<0.17"

WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY public ./public

ENV PORT=7860 \
    FFMPEG_DIR=/usr/bin \
    MAX_CONCURRENT=2 \
    MAX_FILESIZE=600M

EXPOSE 7860
CMD ["node", "server.js"]
