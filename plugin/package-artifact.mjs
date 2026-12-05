import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Build first; this creates a local, private candidate, never a release.
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
if (manifest.id !== "jasync" || manifest.version !== pkg.version ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pkg.version)) {
  throw new Error("Plugin manifest and package version must agree");
}
const directory = join("dist", "jasync");
const files = ["main.js", "manifest.json", "THIRD_PARTY_LICENSES.txt"];
await mkdir(directory, { recursive: true });
const checksums = [];
for (const file of files) {
  const bytes = await readFile(file);
  if (!bytes.length) throw new Error(`Empty artifact: ${file}`);
  await copyFile(file, join(directory, file));
  checksums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${file}`);
}
await writeFile(join(directory, "SHA256SUMS"), checksums.join("\n") + "\n");
console.log(`Prepared experimental plugin ${pkg.version} in ${directory}`);
