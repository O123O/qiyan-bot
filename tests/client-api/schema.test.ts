import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { command, event, wire } from "../../src/client-api/protocol.ts";
test("shared fixtures match v1 zod and the exported schema", () => {
  const ajv = new Ajv2020();
  formats(ajv);
  const validate = ajv.compile(JSON.parse(readFileSync("assets/client-api/v1.schema.json", "utf8")));
  for (const [name, schema] of Object.entries({ events: event, commands: command, http: wire })) {
    const examples = JSON.parse(readFileSync("tests/client-api/fixtures/" + name + ".json", "utf8"));
    for (const example of examples) {
      assert.deepEqual(schema.parse(example), example);
      assert.ok(validate(example), ajv.errorsText(validate.errors));
    }
    if (schema !== wire) assert.equal(examples.length, schema.options.length);
  }
});
