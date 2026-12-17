import { expect, test } from "bun:test";
import { submittedValues } from "./instances.js";
import { parseSpec } from "../operator/offerings.js";

test("Instance forms map controls to typed values and keep secrets write-only", () => {
  const fields = [
    { id: "tenant", type: "uuid", edit: ["org_admin"] },
    { id: "seats", type: "int", edit: ["org_admin"] },
    { id: "beta", type: "bool", edit: ["org_admin"] },
    { id: "token", type: "text", secret: true, edit: ["org_admin"] },
  ] as const;
  const form = (entries: Record<string, string>) => new URLSearchParams(entries) as unknown as FormData;
  const typed = fields.map(field => ({ ...field, edit: [...field.edit] }));
  expect(submittedValues(typed, form({ "value.tenant": " a ", "value.seats": "7", "value.beta": "true", "value.token": " s " })))
    .toEqual({ tenant: "a", seats: 7, beta: true, token: " s " });
  // Unchanged values and an empty secret are left out, so an edit only sends what changed.
  expect(submittedValues(typed, form({ "value.tenant": "a", "value.seats": "8", "value.beta": "true", "value.token": "" }),
    { tenant: "a", seats: 7, beta: true })).toEqual({ seats: 8 });
  expect(submittedValues(typed, form({}), { beta: true })).toEqual({ beta: false });
  expect(submittedValues(typed, form({ "value.seats": "1.5" }))).toBeUndefined();
  expect(submittedValues(typed, form({ "value.beta": "yes" }))).toBeUndefined();
});

test("Offering specifications are accepted as JSON or YAML", () => {
  expect(parseSpec('{"schema":1}')).toEqual({ schema: 1 });
  expect(parseSpec("schema: 1\nfields: []\n")).toEqual({ schema: 1, fields: [] });
});
