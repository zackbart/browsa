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
  const sockets = new Set<Socket>();
  const proxy = createServer((_, res) => res.writeHead(403).end());
  proxy.on("connection", client => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
  });
  proxy.on("connect", async (req, client, head) => {
    const host = hosts.get(req.url ?? "");
    if (!host || host.endsWith(".invalid")) return client.destroy();
    const result = await lookup(host, { family: 4 }).catch(() => undefined);
    if (!result || !publicAddress(result.address) || client.destroyed) return client.destroy();
    const upstream = connect(443, result.address, () => {
      upstream.setTimeout(300000);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.setTimeout(10000, () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Proxy unavailable");
  return {
    url: "http://127.0.0.1:" + address.port,
    close() {
      proxy.close();
      for (const client of sockets) client.destroy();
    },
  };
}
