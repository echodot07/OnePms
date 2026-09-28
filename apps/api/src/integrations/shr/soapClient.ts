/**
 * Sends one SOAP message to SHR (or to the in-process mock), with a hard
 * timeout. The production guard runs before every call.
 *
 * TODO(SHR-DOCS): verify the SOAPAction HTTP header values and content
 * type (text/xml for SOAP 1.1, application/soap+xml for 1.2).
 */
import { assertEndpointAllowed, MOCK_ENDPOINT, type Environment } from "./config.js";

export interface SoapRequest { url: string; xml: string; soapAction?: string; headers?: Record<string, string>; timeoutMs: number }
export interface SoapResponse { status: number; body: string; durationMs: number }
/** How the bytes travel. Real HTTP by default; the mock transport in MOCK mode. */
export type Transport = (r: SoapRequest) => Promise<{ status: number; body: string }>;

export class TransportError extends Error {
  constructor(public kind: "timeout" | "network", message: string, public durationMs: number) { super(message); }
}

export const httpTransport: Transport = async (r) => {
  const res = await fetch(r.url, {
    method: "POST",
    headers: { "content-type": "text/xml; charset=utf-8", ...(r.soapAction ? { soapaction: `"${r.soapAction}"` } : {}), ...(r.headers ?? {}) },
    body: r.xml,
    signal: AbortSignal.timeout(r.timeoutMs),
    redirect: "error",
  });
  return { status: res.status, body: await res.text() };
};

/** Plain-English reasons for the network errors people actually see (the code stays in brackets for SHR support). */
const NETWORK: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: "the address uses a self-signed security certificate, so it isn't a real SHR server",
  SELF_SIGNED_CERT_IN_CHAIN: "the address uses a self-signed security certificate, so it isn't a real SHR server",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the address's security certificate can't be verified",
  CERT_HAS_EXPIRED: "the address's security certificate has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "the security certificate doesn't match the address (check the spelling)",
  ENOTFOUND: "that address doesn't exist (check the spelling)",
  EAI_AGAIN: "the address couldn't be looked up (check the internet connection)",
  ECONNREFUSED: "nothing is answering at that address and port",
  ECONNRESET: "the connection was cut off",
  EHOSTUNREACH: "that address can't be reached from this network",
  ENETUNREACH: "no network route to that address (check the internet connection)",
  ETIMEDOUT: "the connection timed out",
};
export function networkText(code: string | undefined, message: string) {
  return code && NETWORK[code] ? `Couldn't reach SHR: ${NETWORK[code]} (${code})` : `Couldn't reach SHR: ${code ?? message}`;
}

/** Sends and times the call. Timeouts and network errors become TransportError. */
export async function sendSoap(env: Environment, r: SoapRequest, transport: Transport, prodHosts?: string[]): Promise<SoapResponse> {
  assertEndpointAllowed(env, r.url, prodHosts);
  if (env === "mock" && r.url !== MOCK_ENDPOINT) throw new Error("unreachable");
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TransportError("timeout", `No answer from SHR within ${r.timeoutMs < 1000 ? `${r.timeoutMs} ms` : `${Math.round(r.timeoutMs / 1000)} s`}`, Date.now() - started)), r.timeoutMs);
    });
    const res = await Promise.race([transport(r), timeout]);
    return { ...res, durationMs: Date.now() - started };
  } catch (e: any) {
    if (e instanceof TransportError) throw e;
    const kind = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network";
    throw new TransportError(kind, kind === "timeout" ? `No answer from SHR within ${r.timeoutMs < 1000 ? `${r.timeoutMs} ms` : `${Math.round(r.timeoutMs / 1000)} s`}` : networkText(e?.cause?.code ?? e?.code, e?.cause?.message ?? e?.message ?? String(e)), Date.now() - started);
  } finally {
    clearTimeout(timer);
  }
}
