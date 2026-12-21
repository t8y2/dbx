// Sign the exact UTF-8 manifest, never a URL supplied by a client.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const [dir, version, output] = process.argv.slice(2);
if (!dir || !output || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[1-9]\d*)?$/.test(version)) throw new Error("Expected DIR X.Y.Z[-N] OUTPUT");
if (!process.env.TAURI_SIGNING_PRIVATE_KEY && !process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) throw new Error("Missing updater signing key");
const scratch = mkdtempSync(join(tmpdir(), "dbx-sign-"));
try {
  mkdirSync(output, { recursive: true });
  for (const arch of ["arm64", "amd64"]) {
    const file = join(dir, `dbx-kylin_${version}_${arch}.deb`);
    for (const [name, expected] of Object.entries({ Package: "dbx-kylin", Version: version, Architecture: arch })) {
      if (execFileSync("dpkg-deb", ["-f", file, name], { encoding: "utf8" }).trim() !== expected) throw new Error(`Invalid ${name} in ${file}`);
    }
    const bytes = readFileSync(file);
    const manifest = JSON.stringify({ format: "dbx-kylin-v1", package: "dbx-kylin", arch, version, size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), notes: process.env.DBX_UPDATE_NOTES || "" });
    const path = join(scratch, arch);
    writeFileSync(path, manifest);
    const args = ["exec", "tauri", "signer", "sign"];
    if (!process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) args.push("--password=");
    execFileSync("pnpm", [...args, path], { stdio: ["ignore", "ignore", "inherit"] });
    const signature = readFileSync(path + ".sig", "utf8").trim();
    const envelope = JSON.stringify({ manifest, signature });
    if (Buffer.byteLength(envelope) > 131072) throw new Error("Release notes too long");
    writeFileSync(join(output, `latest-${arch}.json`), envelope);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
