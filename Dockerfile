FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5 AS base
WORKDIR /app
FROM base AS browser
ADD --checksum=sha256:2c20396cfabe9d554503f6c754b7d646e015d9f260780b09565efd876c6c579d https://github.com/imputnet/helium-linux/releases/download/0.23.1.1/helium-0.23.1.1-x86_64_linux.tar.xz /tmp/helium.tar.xz
ADD --checksum=sha256:6b5bbda384c7be6f411dd0ece63f8bd4f937d9b303c8c9b7aa0ecb2034fd241a https://github.com/anomalyco/browse/releases/download/v0.4.0/browse-extension-0.4.0.zip /tmp/extension.zip
ADD --checksum=sha256:7f9b4266a85428114c9a405f7c53eab159f2c5930c816fbfdbbf5a8f9d521986 https://registry.npmjs.org/@opencode/browse-linux-x64/-/browse-linux-x64-0.4.0.tgz /tmp/relay.tgz
RUN python3 -m tarfile -e /tmp/helium.tar.xz /tmp && mv /tmp/helium-*/ /opt/helium && rm /opt/helium/chromedriver \
 && python3 -m zipfile -e /tmp/extension.zip /opt/browse-extension && tar -xzf /tmp/relay.tgz -C /opt && mv /opt/package /opt/browse

FROM base AS build
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY scripts scripts
COPY ui ui
RUN pnpm run ui && pnpm prune --prod --ignore-scripts

FROM base AS slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tigervnc-standalone-server novnc websockify openbox \
 && printf '<!doctype html><meta http-equiv="refresh" content="0;url=vnc.html?autoconnect=1&resize=scale&reconnect=1&reconnect_delay=1000">\n' > /usr/share/novnc/index.html \
 && mkdir -p /etc/xdg/openbox \
 && printf '<?xml version="1.0" encoding="UTF-8"?><openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application class="*"><decor>no</decor><position force="yes"><x>0</x><y>0</y></position></application></applications></openbox_config>\n' > /etc/xdg/openbox/rc.xml \
 && apt-mark auto '.*' > /dev/null \
 && apt-mark manual ca-certificates 'fonts-*' libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 \
  libdrm2 libgbm1 libglib2.0-0t64 libgtk-3-0t64 libnspr4 libnss3 libpango-1.0-0 libudev1 libx11-6 libxcb1 libxcomposite1 libxcursor1 libxdamage1 \
  libxext6 libxfixes3 libxkbcommon0 libxrandr2 nodejs novnc openbox tigervnc-standalone-server tzdata websockify xauth 'xfonts-*' xvfb \
 && apt-get autoremove --purge -y -o APT::AutoRemove::RecommendsImportant=false -o APT::AutoRemove::SuggestsImportant=false \
 && rm -rf /ms-playwright /usr/include/node /var/lib/apt/lists/* /var/cache/apt/*.bin /usr/share/doc /usr/share/man

FROM scratch
COPY --from=slim / /
WORKDIR /app
RUN mkdir /data && chown pwuser:pwuser /data
COPY --from=browser /opt/helium /opt/helium
COPY --from=browser /opt/browse-extension /opt/browse-extension
COPY --from=browser /opt/browse /opt/browse
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json .
COPY src src
COPY scripts/start.sh ./start.sh
COPY scripts/deadbolt.ts scripts/deadbolt.ts
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8 BROWSA_DATA=/data BROWSA_CONTAINER=1 BROWSA_ENGINE=helium
USER pwuser
CMD ["sh", "start.sh"]
