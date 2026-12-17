FROM node:26.14.0-bookworm@sha256:9f86aa4ebc43c4d83c6c53ed61ec5b969a5204c6c59af9ff36a1d566b9b6218f AS tools
WORKDIR /app
FROM tools AS browser
ADD --checksum=sha256:2c20396cfabe9d554503f6c754b7d646e015d9f260780b09565efd876c6c579d https://github.com/imputnet/helium-linux/releases/download/0.23.1.1/helium-0.23.1.1-x86_64_linux.tar.xz /tmp/helium.tar.xz
ADD --checksum=sha256:6b5bbda384c7be6f411dd0ece63f8bd4f937d9b303c8c9b7aa0ecb2034fd241a https://github.com/anomalyco/browse/releases/download/v0.4.0/browse-extension-0.4.0.zip /tmp/extension.zip
ADD --checksum=sha256:7f9b4266a85428114c9a405f7c53eab159f2c5930c816fbfdbbf5a8f9d521986 https://registry.npmjs.org/@opencode/browse-linux-x64/-/browse-linux-x64-0.4.0.tgz /tmp/relay.tgz
RUN python3 -m tarfile -e /tmp/helium.tar.xz /tmp && mv /tmp/helium-*/ /opt/helium && rm /opt/helium/chromedriver \
 && python3 -m zipfile -e /tmp/extension.zip /opt/browse-extension && tar -xzf /tmp/relay.tgz -C /opt && mv /opt/package /opt/browse

FROM tools AS build
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY scripts scripts
COPY ui ui
RUN pnpm run ui && pnpm prune --prod --ignore-scripts

FROM tools AS cli
ADD --checksum=sha256:c03ed7f6612a39e9850b53db9154358e301679a162b06f31acd428be3fa6bd88 https://github.com/bitwarden/clients/releases/download/cli-v2026.11.2/bw-oss-linux-2026.11.2.zip /tmp/bw.zip
RUN python3 -m zipfile -e /tmp/bw.zip /tmp && chmod 755 /tmp/bw

FROM ubuntu:noble@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18 AS bitwarden
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libatomic1 util-linux && rm -rf /var/lib/apt/lists/*
COPY --from=tools /usr/local/bin/node /usr/local/bin/node
COPY --from=cli /tmp/bw /usr/local/bin/bw
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY src/credentials.ts src/credentials.ts
COPY scripts/bitwarden.ts scripts/bitwarden.sh scripts/
CMD ["sh", "scripts/bitwarden.sh"]

FROM ubuntu:noble@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates fonts-freefont-ttf fonts-ipafont-gothic \
  fonts-liberation fonts-noto-color-emoji fonts-tlwg-loma-otf fonts-unifont fonts-wqy-zenhei libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatomic1 \
  libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libgtk-3-0t64 libnspr4 libnss3 libpango-1.0-0 libudev1 \
  libx11-6 libxcb1 libxcomposite1 libxcursor1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 tzdata xauth xfonts-cyrillic \
  xfonts-scalable xvfb \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /usr/share/doc /usr/share/man \
 && useradd --create-home --uid 1001 pwuser && mkdir /data && chown pwuser:pwuser /data
COPY --from=tools /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=browser /opt/helium /opt/helium
COPY --from=browser /opt/browse-extension /opt/browse-extension
COPY --from=browser /opt/browse /opt/browse
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json .
COPY src src
COPY scripts/start.sh ./start.sh
COPY scripts/deadbolt.ts scripts/deadbolt.ts
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 BROWSA_DATA=/data BROWSA_CONTAINER=1
USER pwuser
CMD ["sh", "start.sh"]
