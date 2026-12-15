import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["ui/app.ts"], outfile: "dist/app.js", bundle: true,
  format: "esm", target: "es2022", minify: true,
});
for (const name of ["index.html", "style.css"]) await copyFile("ui/" + name, "dist/" + name);
await copyFile(new URL(import.meta.resolve("@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2")), "dist/font.woff2");
