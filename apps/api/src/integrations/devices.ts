/**
 * Hardware connectors ("adapters"). Each device row names one adapter.
 *
 * - "test" adapters are simulators. They exist so the front desk can
 *   practise every flow. Everything they produce is labelled Test mode.
 * - "keyboard" / "browser" adapters use hardware the browser already
 *   talks to (a scanner that types, the print dialog). The server cannot
 *   see that hardware, so OnePMS never reports it as "connected"; it only
 *   records when a scan actually arrived.
 * - Vendor adapters are listed so the owner can see what's planned, but
 *   they stay "needs vendor" until we have the manufacturer's SDK,
 *   documentation, test equipment and (for payments) certification.
 */
import { randomBytes } from "node:crypto";

export const DEVICE_KINDS: Record<string, string> = {
  payment_terminal: "Payment terminal",
  id_scanner: "ID scanner",
  signature_pad: "Signature pad",
  key_encoder: "Key encoder",
  printer: "Printer",
  call_accounting: "Call accounting",
};

export type AdapterStatus = "test" | "available" | "needs_vendor";
export interface Adapter { id: string; kind: string; label: string; status: AdapterStatus; note: string }

const needs = (id: string, kind: string, label: string, note: string): Adapter => ({ id, kind, label, status: "needs_vendor", note });

export const ADAPTERS: Adapter[] = [
  // Payment terminals
  { id: "test", kind: "payment_terminal", label: "Test terminal (simulated Shift4)", status: "test", note: "No card is charged. Test cards: ending 0002 declines, 0119 times out." },
  needs("shift4", "payment_terminal", "Shift4 terminal", "Needs Shift4 onboarding, API credentials, a test terminal and lodging certification."),
  // ID scanners
  { id: "test", kind: "id_scanner", label: "Test ID scanner (sample IDs)", status: "test", note: "Produces sample driver's licenses. No real scanner is involved." },
  { id: "keyboard", kind: "id_scanner", label: "2D barcode scanner in keyboard mode", status: "available", note: "Reads the PDF417 barcode on the back of US and Canadian IDs. The scanner types into OnePMS, so the server can't check the connection. OnePMS only records when a scan arrives." },
  needs("vendor_sdk", "id_scanner", "ID scanner with its own SDK", "Needs the manufacturer, model and SDK (for example image capture and authentication checks)."),
  // Signature pads
  { id: "test", kind: "signature_pad", label: "Test signature pad (on-screen)", status: "test", note: "The guest signs on this screen; recorded as a test-mode pad signature." },
  { id: "screen", kind: "signature_pad", label: "Touch screen or staff tablet", status: "available", note: "The guest signs on a touch screen or tablet in the browser." },
  needs("vendor_sdk", "signature_pad", "USB signature pad", "Needs the pad's manufacturer, model and web SDK."),
  // Key encoders
  { id: "test", kind: "key_encoder", label: "Test key encoder (simulated)", status: "test", note: "No key card is written." },
  needs("vendor", "key_encoder", "Door lock system encoder", "Needs your lock brand, lock model, encoder model and the vendor's interface documentation."),
  // Printers
  { id: "browser", kind: "printer", label: "Printer used by the browser", status: "available", note: "OnePMS opens the print dialog; the computer's printer settings apply." },
  // Call accounting
  needs("vendor", "call_accounting", "Phone system / call accounting", "Needs the phone system make and model and its call-record (SMDR/CDR) format."),
];

export const adapterFor = (kind: string, id: string) => ADAPTERS.find((a) => a.kind === kind && a.id === id);

export interface ConnectionResult { ok: boolean; status: string; message: string }

/** What "Test connection" can honestly say for each kind of adapter. */
export function testConnection(kind: string, adapterId: string): ConnectionResult {
  const a = adapterFor(kind, adapterId);
  if (!a) return { ok: false, status: "error", message: "Unknown connector for this device." };
  if (a.status === "test") return { ok: true, status: "test", message: "Test mode: the simulator answered. This does not prove any real hardware is connected." };
  if (a.status === "needs_vendor") return { ok: false, status: "not_verified", message: `No connector yet: ${a.note}` };
  if (kind === "id_scanner") return { ok: true, status: "not_verified", message: "Keyboard scanners can't be checked from the server. Scan a real ID at this station to confirm it types into OnePMS." };
  return { ok: true, status: "not_verified", message: "Printing uses the computer's print dialog, which the server can't check. Print a test page from this station." };
}

// ---------------------------------------------------------------- Door locks

export const LOCK_PROVIDERS = [
  { id: "none", label: "Not used", status: "available" as AdapterStatus, note: "Staff make keys on the lock system's own computer." },
  { id: "test", label: "Test mode (simulated lock system)", status: "test" as AdapterStatus, note: "Every key request is recorded but no card is written." },
  { id: "assa_abloy", label: "ASSA ABLOY (Vostio / Visionline)", status: "needs_vendor" as AdapterStatus, note: "Needs the ASSA ABLOY interface license and documentation for your system version." },
  { id: "dormakaba", label: "dormakaba (Ambiance / Saflok / Community)", status: "needs_vendor" as AdapterStatus, note: "Needs dormakaba's PMS interface documentation and license." },
  { id: "salto", label: "SALTO", status: "needs_vendor" as AdapterStatus, note: "Needs SALTO's PMS interface (SHIP) documentation and license." },
  { id: "onity", label: "Onity", status: "needs_vendor" as AdapterStatus, note: "Needs Onity's PMS interface documentation for your encoder model." },
  { id: "miwa", label: "MIWA", status: "needs_vendor" as AdapterStatus, note: "Needs MIWA's PMS interface documentation." },
  { id: "other", label: "Other lock system", status: "needs_vendor" as AdapterStatus, note: "Send the lock brand, lock model, encoder model and vendor contact." },
];

export interface KeyRequest { room: string; action: "new" | "duplicate" | "extend" | "revoke"; count: number; validFrom: Date; expiresAt: Date }
export interface KeyResult { ok: boolean; providerRef: string | null; message: string }

/** Only the test lock system exists until a vendor interface is approved. */
export async function encodeKey(provider: string, r: KeyRequest): Promise<KeyResult> {
  if (provider !== "test") {
    const p = LOCK_PROVIDERS.find((x) => x.id === provider);
    return { ok: false, providerRef: null, message: `${p?.label ?? provider} isn't connected yet. ${p?.note ?? ""}`.trim() };
  }
  if (r.room === "999") return { ok: false, providerRef: null, message: "Test mode: encoder did not answer (room 999 always fails)." };
  const ref = `TEST-KEY-${randomBytes(4).toString("hex").toUpperCase()}`;
  const what = r.action === "revoke" ? "Keys cancelled" : r.action === "extend" ? `Key expiry updated (${r.count} card${r.count === 1 ? "" : "s"})` : `${r.count} key card${r.count === 1 ? "" : "s"} made`;
  return { ok: true, providerRef: ref, message: `Test mode: ${what} for room ${r.room}. No real card was written.` };
}

// ---------------------------------------------------------------- Payment terminal (card read)

export const TEST_CARDS = [
  { brand: "VISA", last4: "4242", label: "Visa ••4242 (approves)" },
  { brand: "MC", last4: "5454", label: "Mastercard ••5454 (approves)" },
  { brand: "AMEX", last4: "0005", label: "Amex ••0005 (approves)" },
  { brand: "DISC", last4: "1117", label: "Discover ••1117 (approves)" },
  { brand: "VISA", last4: "0002", label: "Visa ••0002 (declines)" },
  { brand: "VISA", last4: "0119", label: "Visa ••0119 (no answer)" },
];
