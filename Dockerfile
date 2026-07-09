FROM node:22-slim

# ffmpeg 用于音频提取（ASR 转录需要）
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY server.js ./

ENV PORT=8000

EXPOSE 8000

CMD ["node", "server.js"]
