import { homedir } from "node:os";
import { join } from "node:path";
import { serve } from "./server.ts";

const config = (() => {
  try {
    return JSON.parse(process.env.BROWSA_PROFILES ?? "null") as unknown;
  } catch {
    throw new Error("Expected JSON in BROWSA_PROFILES.");
  }
})();
delete process.env.BROWSA_PROFILES;
const server = await serve(config, join(homedir(), ".local/share/browsa"), 7317);
console.log(`Browsa listening at ${server.url}`);
process.once("SIGINT", () => void server.stop());
process.once("SIGTERM", () => void server.stop());
