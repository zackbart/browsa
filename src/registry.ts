import type { VaultState } from "./credentials.ts";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { identity } from "./access.ts";
import { httpsOrigin, type ResolveSecret } from "./credentials.ts";
import { Profile, demoOrigin } from "./profile.ts";

export const profileName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("home"), name: profileName, control: z.uuid() }),
  z.strictObject({
    action: z.literal("create"),
    name: profileName,
    origin: httpsOrigin.optional(),
    trusted: z.array(httpsOrigin).max(12).optional(),
  }).refine(value => !value.trusted?.length || Boolean(value.origin)),
  z.strictObject({ action: z.enum(["grant", "revoke"]), name: profileName, identity }),
  z.strictObject({ action: z.literal("start"), name: profileName, url: z.url({ protocol: /^https$/ }).max(2048).optional() }),
  z.strictObject({ action: z.enum(["take", "return", "stop"]), name: profileName }),
]);

export class Registry {
  readonly db: DatabaseSync;
  readonly profiles = new Map<string, Profile>();
  readonly root: string;
  readonly idleMs: number;
  readonly demo: boolean;
  resolveSecret?: ResolveSecret;
  vaultStatus?: () => VaultState;
  vnc?: string;

  constructor(root: string, idleMs: number, demo = false) {
    this.root = root;
    this.idleMs = idleMs;
    this.demo = demo;
    this.db = new DatabaseSync(join(root, "browsa.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS profiles(name TEXT PRIMARY KEY, origin TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS trusted(name TEXT REFERENCES profiles(name), origin TEXT, PRIMARY KEY(name, origin));
      CREATE TABLE IF NOT EXISTS grants(name TEXT REFERENCES profiles(name), identity TEXT, PRIMARY KEY(name, identity));
      CREATE TABLE IF NOT EXISTS resume_paths(
        name TEXT, identity TEXT, path TEXT NOT NULL, dropped INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(name, identity),
        FOREIGN KEY(name, identity) REFERENCES grants(name, identity) ON DELETE CASCADE
      );
    `);
    const columns = this.db.prepare("PRAGMA table_info(resume_paths)").all().map(row => String(row.name));
    if (!columns.includes("dropped")) {
      this.db.exec("ALTER TABLE resume_paths ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0");
    }
    for (const row of this.db.prepare("SELECT name, origin FROM profiles").all()) {
      this.attach(String(row.name), String(row.origin));
    }
    if (!this.profiles.size) this.create("playground", demoOrigin);
  }

  attach(name: string, site: string, fixture = false) {
    if (this.demo && site !== demoOrigin && !fixture) throw new Error("Demo only");
    const trusted = site ? this.db.prepare("SELECT origin FROM trusted WHERE name = ?").all(name).map(row => String(row.origin)) : [];
    const read = this.db.prepare("SELECT path, dropped FROM resume_paths WHERE name = ? AND identity = ?");
    const write = this.db.prepare(`
      INSERT INTO resume_paths VALUES (?, ?, ?, ?)
      ON CONFLICT(name, identity) DO UPDATE SET path = excluded.path, dropped = excluded.dropped
        WHERE path <> excluded.path OR dropped <> excluded.dropped
    `);
    this.profiles.set(name, new Profile(join(this.root, "profiles", name), site, this.idleMs, fixture, trusted, {
      load: caller => {
        const row = read.get(name, caller) as { path?: string; dropped?: number } | undefined;
        return { path: String(row?.path ?? (site ? "/" : "")), dropped: Boolean(row?.dropped) };
      },
      save: (caller, path, dropped) => { write.run(name, caller, path, dropped ? 1 : 0); },
    }));
  }

  create(name: string, site = "", trusted: string[] = []) {
    if (this.demo && site !== demoOrigin) throw new Error("Demo only");
    if (!site && trusted.length) throw new Error("Trusted origins require a primary origin");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO profiles VALUES (?, ?)").run(name, site);
      const insert = this.db.prepare("INSERT OR IGNORE INTO trusted VALUES (?, ?)");
      for (const url of trusted) if (url !== site) insert.run(name, url);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.attach(name, site);
  }

  allowed(caller: string) {
    const rows = this.db.prepare("SELECT name FROM grants WHERE identity = ? ORDER BY name").all(caller);
    return rows.map(row => String(row.name));
  }

  describe(caller: string) {
    const vault = this.vaultStatus?.();
    const vaultNotice = vault && vault !== "unlocked" ? { vault } : {};
    return this.allowed(caller).flatMap(name => {
      const profile = this.profiles.get(name);
      return profile ? [{ name, ...profile.describe(caller), ...vaultNotice }] : [];
    });
  }

  list() {
    const grants = this.db.prepare("SELECT identity FROM grants WHERE name = ? ORDER BY identity");
    return [...this.profiles].map(([name, profile]) => ({
      name, origin: profile.origin, trusted: profile.sites ? [...profile.sites].slice(1) : [], ...profile.status(),
      grants: grants.all(name).map(g => String(g.identity)),
    }));
  }

  async change(change: z.infer<typeof operation>) {
    const { action, name } = change;
    if (action === "create") return this.create(name, change.origin ?? "", change.trusted ?? []);
    const profile = this.profiles.get(name);
    if (!profile) throw new Error("Unknown profile");
    switch (action) {
      case "grant":
        this.db.prepare("INSERT OR IGNORE INTO grants VALUES (?, ?)").run(name, change.identity);
        break;
      case "revoke":
        this.db.prepare("DELETE FROM grants WHERE name = ? AND identity = ?").run(name, change.identity);
        if (profile.owner === change.identity) await profile.end();
        break;
      case "home": return profile.home(change.control);
      case "start": return profile.startHuman(change.url);
      case "take": return profile.take();
      case "return": return profile.handBack();
      case "stop": return profile.end();
    }
  }

  async stop() {
    await Promise.all([...this.profiles.values()].map(p => p.end()));
    this.db.close();
  }
}
