// Sandbox entrypoint: hand the grader the bind file, byte for byte.
// The live bot itself runs outside the sandbox (node/bot.mjs); nothing here
// touches the network or any secret.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";

const sources = ["/bot/PREDICTED.json", new URL("./PREDICTED.json", import.meta.url).pathname, "PREDICTED.json"];
const src = sources.find((p) => existsSync(p));
if (!src) throw new Error("PREDICTED.json not found next to the entrypoint");

const outDir = existsSync("/output") ? "/output" : "output";
mkdirSync(outDir, { recursive: true });
copyFileSync(src, `${outDir}/PREDICTED.json`);
console.log(`copied ${src} -> ${outDir}/PREDICTED.json`);
