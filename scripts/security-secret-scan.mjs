import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, (m) => m.slice(1)));
const tracked = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
  .split(/\r?\n/).filter(Boolean)
  .filter((f) => !f.startsWith("data/") && !f.includes("node_modules/") && !f.startsWith(".git/"));

const patterns = [
  ["Shift4 live secret", /\bsk_live_[A-Za-z0-9]{16,}\b/g],
  ["Shift4 test secret", /\bsk_test_[A-Za-z0-9]{16,}\b/g],
  ["live public payment key", /\bpk_live_[A-Za-z0-9]{16,}\b/g],
  ["credentialed PostgreSQL URL", /postgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@[^\s'"`]+/gi],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
  ["Resend API key", /re_[A-Za-z0-9]{20,}_[A-Za-z0-9]{10,}/g],
  ["server IP", /40\.160\.83\.63/g],
  ["devtunnels URL", /[a-z0-9-]+\.[a-z]+\.devtunnels\.ms\/\S*webhooks\/[A-Za-z0-9_-]{10,}/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
];

const findings = [];
const allowedSentinels = new Set([
  "sk_test_ONEPMSFAKEKEY000000",
  "sk_test_HOTELAKEY00000001",
  "sk_test_SERVERWIDEKEY000001",
  "postgres://onepms:$DB_PASSWORD@127.0.0.1:5432/onepms",
  "postgres://onepms:PASSWORD@127.0.0.1:5432/onepms",
  "sk_live_ABCDEFGHIJKLMNOP",
  "postgres://onepms:onepms@localhost:5432/onepms",
]);
for (const file of tracked) {
  const full = resolve(root, file);
  let size;
  try { size = statSync(full).size; } catch { continue; }
  if (size > 8 * 1024 * 1024) continue;
  let text;
  try { text = readFileSync(full, "utf8"); } catch { continue; }
  for (const [kind, pattern] of patterns) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (allowedSentinels.has(match[0])) continue;
      const line = text.slice(0, match.index).split("\n").length;
      findings.push({ file: file.replaceAll("\\", "/"), line, kind });
    }
  }
}

if (findings.length) {
  console.error(JSON.stringify({ ok: false, findings }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, filesScanned: tracked.length, findings: 0 }));
