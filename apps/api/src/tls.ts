/**
 * HTTPS for phones on the hotel Wi-Fi. Phone browsers only allow the camera
 * (live barcode viewfinder) on HTTPS pages, so "npm run start:lan" also
 * serves HTTPS with a certificate this PC makes for itself.
 *
 * It's self-signed: the first time, the phone shows "not private" and staff
 * tap Advanced → Proceed. Kept in data/tls (git-ignored); remade when the
 * PC's network address changes or it's close to expiring.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { generate } from "selfsigned";

/** This PC's private IPv4 addresses, Wi-Fi/Ethernet first, virtual adapters skipped. */
export function lanAddresses() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) => (list ?? []).map((a) => ({ name, ...a })));
  const ok = all.filter((a) => a.family === "IPv4" && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) && !/vEthernet|VirtualBox|VMware|WSL|Hyper-V/i.test(a.name));
  ok.sort((a, b) => Number(/wi-?fi|wlan|ethernet/i.test(b.name)) - Number(/wi-?fi|wlan|ethernet/i.test(a.name)));
  return ok.map((a) => a.address);
}

export async function lanCertificate(dataDir: string, ips: string[]) {
  const dir = join(dataDir, "tls");
  const files = { key: join(dir, "key.pem"), cert: join(dir, "cert.pem"), meta: join(dir, "meta.json") };
  if (existsSync(files.meta) && existsSync(files.key) && existsSync(files.cert)) {
    const meta = JSON.parse(readFileSync(files.meta, "utf8")) as { ips: string[]; notAfter: string };
    const fresh = Date.parse(meta.notAfter) - Date.now() > 30 * 86400_000;
    if (fresh && ips.every((ip) => meta.ips.includes(ip))) return { key: readFileSync(files.key, "utf8"), cert: readFileSync(files.cert, "utf8") };
  }
  const notAfter = new Date(Date.now() + 825 * 86400_000);
  const pems = await generate([{ name: "commonName", value: "OnePMS" }, { name: "organizationName", value: "OnePMS hotel network" }], {
    keySize: 2048, algorithm: "sha256", notAfterDate: notAfter,
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true } as any,
      { name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }, ...ips.map((ip) => ({ type: 7 as const, ip }))] },
    ],
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(files.key, pems.private, { mode: 0o600 });
  writeFileSync(files.cert, pems.cert);
  writeFileSync(files.meta, JSON.stringify({ ips, notAfter: notAfter.toISOString() }));
  return { key: pems.private, cert: pems.cert };
}
