/**
 * The fake SHR used in MOCK mode. It lives inside OnePMS: OnePMS's
 * outbound sender "sends" to it through the normal SOAP client (with the
 * production guard), and it answers like SHR would (…RS Success). Tests can
 * make it time out, return HTTP 500, a SOAP fault or an OTA error.
 */
import { buildSoapEnvelope, buildSoapFault, generateMessageId, otaTimestamp, OTA_VERSION, parseSoapEnvelope, XmlError } from "./xml.js";
import type { Transport } from "./soapClient.js";

export type MockBehavior = "ok" | "timeout" | "http500" | "soap_fault" | "ota_error" | "auth_failure";

const behaviors = new Map<string, MockBehavior>();
/** Makes the mock answer the message with this id in a particular way (tests only). */
export const setMockBehavior = (messageId: string, b: MockBehavior) => behaviors.set(messageId, b);

export interface MockInboxItem { at: string; messageId: string | null; bodyName: string | null; answer: string; bytes: number }
const inbox: MockInboxItem[] = [];
/** What the fake SHR received recently (newest first). */
export const mockInbox = () => [...inbox];
/** Empties the fake SHR's inbox (Reset SHR setup). */
export const clearMockInbox = () => { inbox.length = 0; };

const keep = (i: MockInboxItem) => { inbox.unshift(i); inbox.length = Math.min(inbox.length, 100); };

export async function mockShrReceive(xml: string): Promise<{ status: number; body: string }> {
  let env;
  try { env = parseSoapEnvelope(xml); } catch (e) {
    keep({ at: new Date().toISOString(), messageId: null, bodyName: null, answer: "fault: malformed", bytes: xml.length });
    return { status: 500, body: buildSoapFault("soap:Client", `Mock SHR: ${e instanceof XmlError ? e.message : "bad request"}`) };
  }
  const behavior = (env.messageId && behaviors.get(env.messageId)) || "ok";
  if (env.messageId) behaviors.delete(env.messageId);
  keep({ at: new Date().toISOString(), messageId: env.messageId, bodyName: env.bodyName, answer: behavior, bytes: xml.length });

  if (behavior === "timeout") { await new Promise((r) => setTimeout(r, 120_000).unref()); return { status: 504, body: "" }; }
  if (behavior === "http500") return { status: 500, body: "<html><body>500 Internal Server Error (mock SHR)</body></html>" };
  if (behavior === "soap_fault") return { status: 500, body: buildSoapFault("soap:Server", "Mock SHR: simulated server fault", env.messageId ?? undefined) };
  if (behavior === "auth_failure" || !env.security?.username) return { status: 500, body: buildSoapFault("wsse:FailedAuthentication", "Mock SHR: authentication failed", env.messageId ?? undefined) };

  const rs = (env.bodyName ?? "OTA_Unknown").replace(/RQ$/, "RS");
  const echo = env.body?.["@_EchoToken"];
  const content = behavior === "ota_error"
    ? { Errors: { Error: { "@_Type": "3", "@_Code": "402", "@_ShortText": "Mock SHR: invalid room type" } } }
    : { Success: "" };
  return {
    status: 200,
    body: buildSoapEnvelope({
      messageId: generateMessageId(), ...(env.messageId ? { relatesTo: env.messageId } : {}),
      body: { [rs]: { "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), ...(echo ? { "@_EchoToken": String(echo) } : {}), ...content } },
    }),
  };
}

export const mockTransport: Transport = (r) => mockShrReceive(r.xml);
