FROM node:24-slim

ENV NODE_ENV=production \
    QUIZ_DIR=/quizzes \
    DATA_DIR=/data \
    PLAYER_PORT=8083 \
    HOST_PORT=8084

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public

USER node
EXPOSE 8083 8084
CMD ["node", "src/server.js"]
