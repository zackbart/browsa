import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { once } from "node:events";
import ipaddr from "ipaddr.js";

const blockedSuffixes = [".invalid", ".local", ".internal", ".localhost", ".arpa"];
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export type RelayTunnel = {
  target: string;
  handle: (client: Duplex, head: Buffer) => void;
};

export function publicAddress(address: string) {
  return ipaddr.process(address).range() === "unicast";
}

function unwrapHost(raw: string) {
  return raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
}

function isPublicHostname(host: string) {
  const lower = host.toLowerCase();
  if (ipaddr.isValid(lower)) return false;
  if (!domainPattern.test(lower)) return false;
  return !blockedSuffixes.some(suffix => lower.endsWith(suffix));
}

export function allowedUrl(raw: string, sites?: ReadonlySet<string>) {
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password) return;
  if (sites) return sites.has(url.origin) ? url : undefined;
  if (url.protocol !== "https:" || url.port) return;
  const host = unwrapHost(url.hostname);
  return isPublicHostname(host) ? url : undefined;
}

export function resolveTargetUrl(target: string, baseOrigin: string | undefined, sites?: ReadonlySet<string>) {
  if (target.startsWith("/")) {
    if (!baseOrigin || target.startsWith("//")) return;
    if (!URL.canParse(target, baseOrigin)) return;
    const url = new URL(target, baseOrigin);
    if (url.origin !== baseOrigin) return;
    return allowedUrl(url.href, sites);
  }
  return allowedUrl(target, sites);
}

function parseConnectTarget(raw: string) {
  const separator = raw.lastIndexOf(":");
  if (separator <= 0) return;
  const host = unwrapHost(raw.slice(0, separator));
  const port = raw.slice(separator + 1);
  return { host, port };
}

export async function siteProxy(sites?: ReadonlySet<string>, relayTunnel?: RelayTunnel) {
  const hosts = sites ? new Map([...sites].map(site => {
    const host = new URL(site).hostname;
    return [host + ":443", host];
  })) : undefined;
  const failures = { denied: 0, private: 0, dns: 0, connect: 0 };
  const sockets = new Set<Socket>();
  const proxy = createServer((_, res) => res.writeHead(403).end());
  proxy.on("connection", client => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
  });
  proxy.on("connect", async (req, client, head) => {
    const target = req.url ?? "";
    if (relayTunnel && target === relayTunnel.target) {
      relayTunnel.handle(client, head);
      return;
    }
    const reject = (reason: keyof typeof failures) => {
      failures[reason]++;
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    let host: string | undefined;
    if (hosts) {
      host = hosts.get(target);
      if (!host || host.endsWith(".invalid")) return reject("denied");
    } else {
      const parsed = parseConnectTarget(target);
      if (!parsed || parsed.port !== "443") return reject("denied");
      if (ipaddr.isValid(parsed.host)) {
        if (!publicAddress(parsed.host)) return reject("private");
        return reject("denied");
      }
      if (!isPublicHostname(parsed.host)) return reject("denied");
      host = parsed.host;
    }
    if (ipaddr.isValid(host)) {
      if (!publicAddress(host)) return reject("private");
    }
    const results = await lookup(host, { family: 4, all: true }).catch(() => undefined);
    if (client.destroyed) return;
    if (!results?.length) return reject("dns");
    if (results.some(item => !publicAddress(item.address))) return reject("private");
    const upstream = connect(443, results[0]!.address, () => {
      upstream.setTimeout(300000);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.setTimeout(10000, () => upstream.destroy(new Error("Connection timeout")));
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => { failures.connect++; client.destroy(); });
    upstream.on("close", () => client.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Proxy unavailable");
  return {
    url: "http://127.0.0.1:" + address.port,
    diagnostics: () => ({ ...failures }),
    close() {
      proxy.close();
      for (const client of sockets) client.destroy();
    },
  };
}
