import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { once } from "node:events";
import ipaddr from "ipaddr.js";

export function publicAddress(address: string) {
  return ipaddr.process(address).range() === "unicast";
}

export async function siteProxy(sites: ReadonlySet<string>) {
  const hosts = new Map([...sites].map(site => {
    const host = new URL(site).hostname;
    return [host + ":443", host];
  }));
  const failures = { denied: 0, private: 0, dns: 0, connect: 0 };
  const sockets = new Set<Socket>();
  const proxy = createServer((_, res) => res.writeHead(403).end());
  proxy.on("connection", client => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
  });
  proxy.on("connect", async (req, client, head) => {
    const host = hosts.get(req.url ?? "");
    const reject = (reason: keyof typeof failures) => {
      failures[reason]++;
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    if (!host || host.endsWith(".invalid")) return reject("denied");
    const result = await lookup(host, { family: 4 }).catch(() => undefined);
    if (client.destroyed) return;
    if (!result) return reject("dns");
    if (!publicAddress(result.address)) return reject("private");
    const upstream = connect(443, result.address, () => {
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
