import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const serverSrc = join(root, "apps", "server", "src");

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "tests" || entry === "tests.rs") continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith(".rs")) {
      out.push(full);
    }
  }
  return out;
}

const rules = [
  {
    layer: "storage",
    dir: join(serverSrc, "storage"),
    forbid: [/\bcrate::transport\b/, /\bcrate::application\b/],
  },
  {
    layer: "application",
    dir: join(serverSrc, "application"),
    forbid: [/\bcrate::transport\b/],
  },
  {
    layer: "identity",
    dir: join(serverSrc, "identity"),
    forbid: [/\bcrate::transport\b/, /\bcrate::application\b/],
  },
];

const violations = [];
for (const rule of rules) {
  let files = [];
  try {
    files = walk(rule.dir);
  } catch {
    continue;
  }
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//")) return;
      for (const pattern of rule.forbid) {
        if (pattern.test(trimmed)) {
          violations.push(
            `${relative(root, file)}:${idx + 1} (${rule.layer} must not import ${pattern}): ${trimmed}`
          );
        }
      }
    });
  }
}

if (violations.length > 0) {
  console.error("Layout check failed:");
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log("Layout check passed");
