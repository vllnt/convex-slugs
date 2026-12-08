import console from "node:console";
import { existsSync, readFileSync } from "node:fs";

// llms.txt is curated. Check its local links without generating a source bundle.
const index = readFileSync("llms.txt", "utf8");
Array.from(index.matchAll(/\]\(([^)]+)\)/g), ([, target]) => target)
  .filter((target) => !/^(?:https?:\/\/|#)/.test(target))
  .forEach((target) => {
    const path = target.replace(/#.*/su, "");
    if (!existsSync(path)) throw new Error(`Missing llms.txt target: ${path}`);
  });
console.info("Validated curated llms.txt");
