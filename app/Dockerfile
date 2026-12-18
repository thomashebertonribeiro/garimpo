FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production TZ=America/Sao_Paulo
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
USER node
EXPOSE 3000
CMD ["node", "index.js"]
