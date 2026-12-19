FROM mcr.microsoft.com/playwright:v1.57.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
ENV NODE_ENV=production
ENV PORT=8080
CMD ["npm", "start"]
