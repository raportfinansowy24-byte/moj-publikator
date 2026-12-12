FROM oven/bun:1

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
COPY index.ts ./
COPY src ./src

EXPOSE 3000
CMD ["bun", "run", "start"]
