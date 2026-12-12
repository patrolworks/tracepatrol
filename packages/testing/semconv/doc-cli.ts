/** `bun run semconv:doc`: rewrite docs/semconv.md from the conformance matrix. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderSemconvDocument } from "./render";

writeFileSync(join(import.meta.dir, "../../../docs/semconv.md"), renderSemconvDocument());
console.log("wrote docs/semconv.md");
