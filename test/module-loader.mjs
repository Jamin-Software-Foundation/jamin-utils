import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "spessasynth_core" || (specifier === "./spessasynth/spessasynth_core.js" && context.parentURL?.endsWith("jamin-kst-midi-parser.mjs"))) {
    return nextResolve(pathToFileURL(resolvePath("spessasynth/spessasynth_core.js")).href, context);
  }
  if (specifier.startsWith("/spessasynth/")) {
    return nextResolve(pathToFileURL(resolvePath(`.${specifier}`)).href, context);
  }
  return nextResolve(specifier, context);
}
