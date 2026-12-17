import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, UI_STYLES } from "@spitzli/ui/styles";
import { loadUiPlugins } from "./plugin-registry.js";

const consoleOrigin = "https://console.example.com";
const pluginOrigin = "https://ui.example.net";
const script = 'document.querySelector("main")?.replaceChildren("Example");';
const document = PLUGIN_DOCUMENT_PREFIX + script + PLUGIN_DOCUMENT_SUFFIX;
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const csp = (data: string) => createHash("sha256").update(data).digest("base64");
const link = { type: "link", id: "guide", slot: "project_tools", title: "Project guide", href: "https://docs.example.com/projects" } as const;
const page = { type: "page", id: "status", slot: "project_tools", title: "Project status",
  artifact: { entry: "dist/index.html", sha256: digest(document) } };

function manifest(contributions: object[]) {
  return { schemaVersion: 1, id: "example.project", version: "1.0.0", uiLibrary: UI_LIBRARY_VERSION, contributions };
}

function withFiles(run: (fixture: {
  directory: string;
  approve: (value: object, projects?: string[], origin?: string) => object;
}) => void) {
  const directory = mkdtempSync(join(tmpdir(), "spitzli-ui-registry-"));
  try {
    mkdirSync(join(directory, "dist"));
    writeFileSync(join(directory, "dist", "index.html"), document);
    function approve(value: object, projects = ["123"], origin?: string): object {
      const content = JSON.stringify(value);
      writeFileSync(join(directory, "plugin.json"), content);
      return { origin, releases: [{ manifest: "plugin.json", sha256: digest(content), projects }] };
    }
    run({ directory, approve });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("UI-only release has no provider, and project approval limits host-rendered links", () => {
  withFiles(({ directory, approve }) => {
    const registry = loadUiPlugins(approve(manifest([link])), directory, consoleOrigin)!;
    expect(registry.origin).toBeUndefined();
    expect(registry.forProject("123")).toEqual([{ ...link, plugin: "example.project" }]);
    expect(registry.forProject("456")).toEqual([]);
    expect(registry.artifact(digest(document))).toBeUndefined();
  });
});

test("UI pages are pinned to reviewed bytes and produce exact policy hashes", () => {
  withFiles(({ directory, approve }) => {
    const release = manifest([page]);
    const config = approve(release, ["123"], pluginOrigin);
    const registry = loadUiPlugins(config, directory, consoleOrigin)!;
    const sha = digest(document);
    const approvedPage = registry.artifact(sha);
    expect(approvedPage).toEqual({ html: document, scriptHash: csp(script), styleHash: csp(UI_STYLES) });
    expect(registry.forProject("123")).toEqual([{
      type: "page", plugin: "example.project", id: page.id, slot: "project_tools",
      title: page.title, src: `${pluginOrigin}/ui/${sha}/`, releaseDigest: digest(JSON.stringify(release)),
    }]);
    expect(registry.forProject("456")).toEqual([]);
    writeFileSync(join(directory, "dist", "index.html"), document + "tampered");
    expect(registry.artifact(sha)).toBe(approvedPage);
    expect(() => loadUiPlugins(config, directory, consoleOrigin)).toThrow("digest");
  });
});

test("manifest approval, UI library version, project scope and origins fail closed", () => {
  withFiles(({ directory, approve }) => {
    const config = approve(manifest([link]));
    writeFileSync(join(directory, "plugin.json"), JSON.stringify(manifest([{ ...link, title: "Changed after approval" }])));
    expect(() => loadUiPlugins(config, directory, consoleOrigin)).toThrow("digest");
    const rejected = (...args: Parameters<typeof approve>) => {
      const bad = approve(...args);
      expect(() => loadUiPlugins(bad, directory, consoleOrigin)).toThrow();
    };
    rejected({ ...manifest([page]), uiLibrary: "9.0.0" }, ["123"], pluginOrigin);
    rejected({ ...manifest([link]), schemaVersion: 2 });
    rejected({ ...manifest([link]), backend: {} });
    rejected(manifest([link]), []);
    rejected(manifest([link]), ["123", "123"]);
    rejected(manifest([link]), ["9223372036854775808"]);
    rejected(manifest([{ ...link, href: "javascript:alert(1)" }]));
    rejected(manifest([{ ...link, href: "https://user:password@docs.example.com/" }]));
    rejected(manifest([link, { ...link }]));
    rejected(manifest([page]));
    rejected(manifest([page]), ["123"], `${consoleOrigin}:9443`);
    rejected(manifest([page]), ["123"], "https://console.example.com.");
    rejected(manifest([page]), ["123"], "http://ui.example.net");
    rejected(manifest([page]), ["123"], "http://localhost:3001");
    expect(loadUiPlugins(approve(manifest([page]), ["123"], "http://localhost:3001"), directory, "http://127.0.0.1:3000")).toBeDefined();
    expect(loadUiPlugins(undefined, directory, consoleOrigin)).toBeUndefined();
  });
});

test("approved bundles require the compiled library styles and cannot escape their release directory", () => {
  withFiles(({ directory, approve }) => {
    for (const invalid of [
      document.replace(UI_STYLES, "body{display:none}"),
      PLUGIN_DOCUMENT_PREFIX + 'const markup = "<!--<script >";' + PLUGIN_DOCUMENT_SUFFIX,
      PLUGIN_DOCUMENT_PREFIX + '</script><img src="https://evil.example/">' + PLUGIN_DOCUMENT_SUFFIX,
    ]) {
      writeFileSync(join(directory, "dist", "index.html"), invalid);
      const config = approve(manifest([{ ...page, artifact: { ...page.artifact, sha256: digest(invalid) } }]), ["123"], pluginOrigin);
      expect(() => loadUiPlugins(config, directory, consoleOrigin)).toThrow(/library|inline script/);
    }

    const traversal = approve(manifest([{ ...page, artifact: { ...page.artifact, entry: "../escape.html" } }]), ["123"], pluginOrigin);
    expect(() => loadUiPlugins(traversal, directory, consoleOrigin)).toThrow("artifact entry");
    const external = mkdtempSync(join(tmpdir(), "spitzli-ui-outside-"));
    try {
      const outside = join(external, "outside.html");
      writeFileSync(outside, document);
      symlinkSync(outside, join(directory, "linked.html"));
      const link = approve(manifest([{ ...page, artifact: { ...page.artifact, entry: "linked.html" } }]), ["123"], pluginOrigin);
      expect(() => loadUiPlugins(link, directory, consoleOrigin)).toThrow("release directory");
    } finally {
      rmSync(external, { recursive: true, force: true });
    }
  });
});

test("plugin registry accepts the public UI manifest schema's two supported contributions", async () => {
  const schema = await Bun.file(new URL("../../contracts/spitzli/plugin/manifest/v1/ui-plugin.schema.json", import.meta.url)).json() as object;
  const validate = new Ajv2020({ strict: false }).compile(schema);
  const release = manifest([link, page]);
  expect(validate(release)).toBe(true);
  for (const invalid of [
    { ...release, version: "01.0.0" },
    { ...release, backend: {} },
    manifest([{ ...page, href: "https://docs.example.com/" }]),
    manifest([{ ...page, artifact: { ...page.artifact, entry: "../escape.html" } }]),
    manifest([{ ...link, href: "javascript:alert(1)" }]),
  ]) expect(validate(invalid)).toBe(false);
  withFiles(({ directory, approve }) => {
    expect(loadUiPlugins(approve(release, ["123"], pluginOrigin), directory, consoleOrigin)?.forProject("123")).toHaveLength(2);
  });
});
