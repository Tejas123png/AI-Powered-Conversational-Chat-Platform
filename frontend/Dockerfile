# syntax=docker/dockerfile:1

# --- Stage 1: Build static React/Vite bundle ---
FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.js tsconfig.json ./
COPY public ./public
COPY src ./src

# Empty default uses same-origin /api (proxied by Nginx in Compose).
# Pass --build-arg VITE_API_BASE_URL=https://api.example.com for split hosting.
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL

RUN npm run build

# --- Stage 2: Non-root Nginx static server + API reverse proxy ---
FROM nginxinc/nginx-unprivileged:1.27-alpine AS runner

USER root
RUN apk upgrade --no-cache
USER nginx

COPY --chown=nginx:nginx nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder --chown=nginx:nginx /app/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/healthz"]

CMD ["nginx", "-g", "daemon off;"]
