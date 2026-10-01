// Builds the upload package for the server from committed code only:
//   node scripts/make-deploy-package.mjs
// Only files saved in git go in (never .env, data/, keys or backups), and it stops if
// the secret scan finds anything or a sensitive file slips in.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" });
if (run("git", ["status", "--porcelain"]).trim()) console.warn("Note: uncommitted changes are NOT in the package. Commit first to ship them.");

run("node", ["scripts/security-secret-scan.mjs"]);

const out = join(tmpdir(), "onepms.tgz");
run("git", ["archive", "--format=tar.gz", "-o", out, "HEAD"]);

// The package goes to tar on stdin, so no file path is involved: works with Windows'
// bsdtar and with Git Bash's GNU tar (which mistakes "C:\..." for a remote host).
const files = execFileSync("tar", ["-tzf", "-"], { input: readFileSync(out), encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
const blocked = /(^|\/)(\.env(\..*)?|data\/.*|backups?\/.*|.*\.(pem|key|p12|pfx|dump|sqlite|db|log)|id_(rsa|ed25519).*)$/i;
const bad = files.filter((f) => blocked.test(f) && !f.endsWith(".env.example"));
if (bad.length) { console.error("STOP: sensitive files in package:\n" + bad.join("\n")); process.exit(1); }

console.log(`OK: ${files.length} files, secret scan clean, no .env/data/keys/backups.\n${out}`);
