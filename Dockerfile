# syntax=docker/dockerfile:1
FROM node:22-alpine

WORKDIR /app

# No runtime dependencies: just copy the source.
COPY package.json server.js build-static.js ./
COPY public ./public

ENV PORT=3000
ENV DB_PATH=/app/data/echoscript.db

RUN mkdir -p /app/data
VOLUME ["/app/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
