FROM node:22-alpine
WORKDIR /app
COPY package.json tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY src ./src
COPY assets ./assets
RUN npm run build && npm prune --omit=dev
ENV PORT=8790
ENV SHARE_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8790
CMD ["node", "dist/index.js"]
