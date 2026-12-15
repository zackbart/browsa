import type { ResolveLogin } from "./credentials.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Profile, demoOrigin } from "./profile.ts";
import { z } from "zod";
import { identity } from "./access.ts";

export const profileName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const origin = z.url({ protocol: /^https$/ }).refine(value => {
  const url = new URL(value);
  return value === url.origin && !url.port && url.hostname.includes(".");
});
export const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("home"), name: profileName, control: z.uuid() }),
  z.strictObject({ action: z.literal("create"), name: profileName, origin, trusted: z.array(origin).max(12).optional() }),
  z.strictObject({ action: z.enum(["grant", "revoke"]), name: profileName, identity }),
  z.strictObject({ action: z.enum(["start", "take", "return", "stop"]), name: profileName }),
]);

export class Registry {
  readonly db: DatabaseSync;
  readonly profiles = new Map<string, Profile>();
  readonly root: string;
  readonly idleMs: number;
  readonly demo: boolean;
  resolveLogin?: ResolveLogin;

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
        name TEXT, identity TEXT, path TEXT NOT NULL, PRIMARY KEY(name, identity),
        FOREIGN KEY(name, identity) REFERENCES grants(name, identity) ON DELETE CASCADE
      );
    `);
    for (const row of this.db.prepare("SELECT name, origin FROM profiles").all()) {
      this.attach(String(row.name), String(row.origin));
    }
    if (!this.profiles.size) this.create("playground", demoOrigin);
  }

  attach(name: string, site: string, fixture = false) {
    if (this.demo && site !== demoOrigin && !fixture) throw new Error("Demo only");
    const trusted = this.db.prepare("SELECT origin FROM trusted WHERE name = ?").all(name).map(row => String(row.origin));
    const read = this.db.prepare("SELECT path FROM resume_paths WHERE name = ? AND identity = ?");
    const write = this.db.prepare(`
      INSERT INTO resume_paths VALUES (?, ?, ?)
      ON CONFLICT(name, identity) DO UPDATE SET path = excluded.path WHERE path <> excluded.path
    `);
    this.profiles.set(name, new Profile(join(this.root, "profiles", name), site, this.idleMs, fixture, trusted, {
      load: caller => String(read.get(name, caller)?.path ?? "/"),
      save: (caller, path) => { write.run(name, caller, path); },
    }));
  }

  create(name: string, site: string, trusted: string[] = []) {
    if (this.demo && site !== demoOrigin) throw new Error("Demo only");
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

  list() {
    const grants = this.db.prepare("SELECT identity FROM grants WHERE name = ? ORDER BY identity");
    return [...this.profiles].map(([name, profile]) => ({
      name, origin: profile.origin, trusted: [...profile.sites].slice(1), ...profile.status(),
      grants: grants.all(name).map(g => String(g.identity)),
    }));
  }

  async change(change: z.infer<typeof operation>) {
    const { action, name } = change;
    if (action === "create") return this.create(name, change.origin, change.trusted);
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
      case "start": return profile.startHuman();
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
