import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { wire } from "../src/client-api/protocol.ts";

const file = new URL("../assets/client-api/v1.schema.json", import.meta.url);
const schema = JSON.stringify(z.toJSONSchema(wire, { reused: "ref" }), null, 2) + "\n";
if (process.argv.includes("--write")) await writeFile(file, schema);
else if ((await readFile(file, "utf8")) !== schema) throw new Error("Run npm run generate:client-schema");
