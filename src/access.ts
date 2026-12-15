import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { IncomingMessage } from "node:http";

export const identity = z.union([
  z.email().toLowerCase(),
  z.string().regex(/^[a-zA-Z0-9_-]{8,128}\.access$/),
]);

const app = z.strictObject({ host: z.hostname(), audience: z.string().min(8) });
const settings = z.strictObject({
  team: z.string().regex(/^[a-z0-9-]+\.cloudflareaccess\.com$/),
  owner: z.email().toLowerCase(),
  dashboard: app,
  mcp: app,
}).refine(c => c.dashboard.host !== c.mcp.host && c.dashboard.audience !== c.mcp.audience);

export type Gate = (request: IncomingMessage, scope: "dashboard" | "mcp") => Promise<string | undefined>;

export function cloudflare(config: unknown, verifyKey?: JWTVerifyGetKey): Gate {
  const access = settings.parse(config);
  const issuer = "https://" + access.team;
  const keys = verifyKey ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  return async ({ headers }, scope) => {
    const target = access[scope];
    if (headers.host !== target.host || (headers.origin && headers.origin !== "https://" + target.host)) return;
    const token = headers["cf-access-jwt-assertion"];
    if (typeof token !== "string") return;
    const verified = await jwtVerify(token, keys, {
      issuer, audience: target.audience, algorithms: ["RS256"], requiredClaims: ["exp", "iat"],
    }).catch(() => undefined);
    const claims = verified?.payload;
    if (!claims || claims.type !== "app") return;
    if (!claims.sub && scope === "mcp" && typeof claims.common_name === "string" && claims.common_name.endsWith(".access")) {
      return identity.safeParse(claims.common_name).data;
    }
    if (!claims.sub || typeof claims.email !== "string") return;
    const email = z.email().safeParse(claims.email.toLowerCase()).data;
    if (scope === "mcp" || email === access.owner) return email;
    return;
  };
}
