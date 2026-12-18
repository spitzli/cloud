// Bun folds this macro into the Operator server, including single-file builds.
export function editorBundle(): string {
  const build = Bun.spawnSync([process.execPath, "build", "editor.ts", "--target=browser", "--format=iife", "--minify"], {
    cwd: import.meta.dir,
  });
  if (!build.success) throw new Error(build.stderr.toString());
  return build.stdout.toString();
}
