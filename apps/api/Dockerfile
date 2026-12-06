# ── Gozy Business web apps (customer portal + Command Center), served by this server at /portal and /ops ──
FROM node:20-alpine AS web
WORKDIR /w
COPY web-shared/ ./web-shared/
COPY portal/package.json portal/package-lock.json ./portal/
COPY business-command-center/package.json business-command-center/package-lock.json ./business-command-center/
RUN cd portal && npm ci --no-audit --no-fund && cd ../business-command-center && npm ci --no-audit --no-fund
COPY portal/ ./portal/
COPY business-command-center/ ./business-command-center/
RUN cd portal && npm run build && cd ../business-command-center && npm run build

FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache fontconfig ttf-dejavu

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/db/package.json ./packages/db/
COPY apps/api/package.json ./apps/api/

RUN npm install -g pnpm@10.33.4 esbuild

RUN pnpm install --frozen-lockfile

COPY packages/db/ ./packages/db/
COPY apps/api/ ./apps/api/
# Gozy Business: database changes the server applies itself on start (src/business/migrate.ts)
COPY sql/business/ ./sql/business/
ARG GOZY_ENV=
ENV GOZY_ENV=$GOZY_ENV

# Gozy brand fonts (Cabinet Grotesk, General Sans, JetBrains Mono) for the WhatsApp
# cards. Installed as system fonts so @resvg/resvg-js resolves them by family name.
# GOZY_FONT_DIR points resvg straight at them as a belt-and-suspenders fallback.
RUN mkdir -p /usr/share/fonts/gozy \
 && cp apps/api/src/templates/fonts/*.ttf /usr/share/fonts/gozy/ \
 && fc-cache -f
ENV GOZY_FONT_DIR=/usr/share/fonts/gozy

RUN cd apps/api && esbuild src/index.ts \
  --bundle \
  --platform=node \
  --target=node20 \
  --external:@resvg/resvg-js \
  --outfile=dist/index.js \
  --tsconfig=tsconfig.json

COPY --from=web /w/portal/dist ./web/portal
COPY --from=web /w/business-command-center/dist ./web/ops
ENV WEB_ROOT=/app/web

EXPOSE 3000

CMD ["node", "apps/api/dist/index.js"]
