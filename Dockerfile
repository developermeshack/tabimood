FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js db.js ./
COPY docs ./docs
EXPOSE 3000
CMD ["node","server.js"]
