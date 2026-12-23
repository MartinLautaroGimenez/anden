FROM golang:1.27-bookworm AS railpack
ARG RAILPACK_VERSION=0.46.2
RUN git clone -q --depth 1 --branch v$RAILPACK_VERSION https://github.com/railwayapp/railpack /src && cd /src && CGO_ENABLED=0 go build -ldflags "-X main.version=$RAILPACK_VERSION" -o /railpack ./cmd/cli

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

# La variante completa ya trae git y certificados.
FROM node:24-bookworm
ARG RAILPACK_VERSION=0.46.2
ENV RAILPACK_VERSION=$RAILPACK_VERSION PANEL_HOST=0.0.0.0 DATA_DIR=/data
COPY --from=docker:29-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=docker:29-cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=railpack /railpack /usr/local/bin/railpack
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/web/dist ./web/dist
COPY package.json ./
COPY server ./server
COPY templates ./templates
ARG ANDEN_SHA=
ENV ANDEN_SHA=$ANDEN_SHA
VOLUME /data
EXPOSE 4000
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.ts"]
