FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5 AS base
WORKDIR /app
FROM base AS build
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY scripts scripts
COPY ui ui
RUN pnpm run ui && pnpm prune --prod --ignore-scripts

FROM base
RUN mkdir /data && chown pwuser:pwuser /data
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json .
COPY src src
COPY scripts/start.sh ./start.sh
ENV BROWSA_DATA=/data BROWSA_CONTAINER=1
USER pwuser
CMD ["sh", "start.sh"]
