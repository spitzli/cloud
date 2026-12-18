import { expect, test } from "bun:test";
import { specSyntax } from "./spec-syntax.js";

test("offering syntax follows the content, including unfinished JSON", () => {
  for (const text of [' {"schema":1}', "[]", "false", '"text"']) {
    expect(specSyntax(text)).toEqual({ language: "json" });
  }
  for (const text of ["", "schema: 1\nfields: []", "---\nname: Beispiel"]) {
    expect(specSyntax(text)).toEqual({ language: "yaml" });
  }
  for (const text of ['  {"schema":', "[1,]"]) {
    expect(specSyntax(text).language).toBe("json");
    expect(specSyntax(text).error?.message).toBeTruthy();
  }
  const invalid = specSyntax("schema: 1\nfields: [");
  expect(invalid.language).toBe("yaml");
  expect(invalid.error?.offset).toBeGreaterThan(9);
});
