/**
 * SOAP envelopes and OTA/HTNG payloads for SHR Generic HTNG.
 *
 * XML is always built with fast-xml-parser's XMLBuilder (values are
 * escaped) and parsed with its XMLParser. Documents with a DOCTYPE or
 * ENTITY declaration are refused outright (no entity expansion, no XXE).
 *
 * TODO(SHR-DOCS): verify SOAP 1.1 vs 1.2, the exact WS-Addressing
 * headers SHR sends/expects, and the OTA schema version (Version="…").
 */
import { createHash, randomUUID } from "node:crypto";
import { XMLBuilder, XMLParser, XMLValidator } from "fast-xml-parser";

export const NS = {
  /** TODO(SHR-DOCS): verify SHR uses SOAP 1.1 (1.2 is also parsed). */
  soap11: "http://schemas.xmlsoap.org/soap/envelope/",
  soap12: "http://www.w3.org/2003/05/soap-envelope",
  wsa: "http://www.w3.org/2005/08/addressing",
  wsse: "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd",
  wsu: "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd",
  ota: "http://www.opentravel.org/OTA/2003/05",
} as const;

export const PASSWORD_TEXT = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText";
export const PASSWORD_DIGEST = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest";
export const BASE64_BINARY = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary";

/** TODO(SHR-DOCS): verify the OTA message version SHR certifies against. */
export const OTA_VERSION = "1.0";

/** Largest SOAP message accepted (Fastify body limit uses the same number). */
export const MAX_XML_BYTES = 1_000_000;

const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_", suppressEmptyNode: true, processEntities: true });
const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: "@_", removeNSPrefix: true,
  parseTagValue: false, parseAttributeValue: false, trimValues: true,
  processEntities: true, htmlEntities: false, ignoreDeclaration: true, ignorePiTags: true,
});

export type XmlNode = Record<string, any>;

export class XmlError extends Error {}

/** XML text from an object ("@_x" = attribute, "#text" = text). Values are escaped by the builder. */
export const buildXml = (o: XmlNode) => builder.build(o) as string;

/** Parses untrusted XML: refuses DOCTYPE/ENTITY, checks well-formedness, strips namespace prefixes. */
export function parseXml(xml: string): XmlNode {
  if (Buffer.byteLength(xml, "utf8") > MAX_XML_BYTES) throw new XmlError("Message is too large");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new XmlError("DOCTYPE and ENTITY declarations are not allowed");
  const ok = XMLValidator.validate(xml);
  if (ok !== true) throw new XmlError(`Malformed XML: ${ok.err.msg} (line ${ok.err.line})`);
  return parser.parse(xml) as XmlNode;
}

/** Always an array (the parser returns one object for a single element). */
export const arr = <T = XmlNode>(v: T | T[] | undefined | null): T[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
/** Text of an element that may carry attributes. */
export const text = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "object" && "#text" in (v as XmlNode)) return String((v as XmlNode)["#text"]);
  return null;
};
export const attr = (v: XmlNode | undefined | null, name: string): string | null => {
  const x = v?.[`@_${name}`];
  return x == null || x === "" ? null : String(x);
};

export const generateMessageId = () => `urn:uuid:${randomUUID()}`;
export const generateCorrelationId = () => randomUUID();
export const payloadHash = (xml: string) => createHash("sha256").update(xml, "utf8").digest("hex");
export const otaTimestamp = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export interface EnvelopeInput {
  /** OTA root element name → its content, e.g. { OTA_HotelAvailNotifRQ: {...} }. */
  body: XmlNode;
  messageId: string;
  /** TODO(SHR-DOCS): verify the wsa:Action / SOAPAction values per message. */
  action?: string;
  to?: string;
  relatesTo?: string;
  /** From createShrSecurityHeader(). */
  security?: XmlNode;
}

/** Builds a SOAP 1.1 envelope with WS-Addressing headers and the OTA payload. */
export function buildSoapEnvelope(e: EnvelopeInput) {
  const header: XmlNode = { "wsa:MessageID": e.messageId };
  if (e.action) header["wsa:Action"] = e.action;
  if (e.to) header["wsa:To"] = e.to;
  if (e.relatesTo) header["wsa:RelatesTo"] = e.relatesTo;
  if (e.security) header["wsse:Security"] = e.security;
  const body: XmlNode = {};
  for (const [k, v] of Object.entries(e.body)) body[k] = { "@_xmlns": NS.ota, ...v };
  return buildXml({
    "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
    "soap:Envelope": {
      "@_xmlns:soap": NS.soap11, "@_xmlns:wsa": NS.wsa, "@_xmlns:wsse": NS.wsse, "@_xmlns:wsu": NS.wsu,
      "soap:Header": header,
      "soap:Body": body,
    },
  });
}

/** A SOAP Fault envelope (HTTP 500, as SOAP 1.1 requires). */
export function buildSoapFault(code: "soap:Client" | "soap:Server" | "wsse:FailedAuthentication" | "wsse:InvalidSecurity", reason: string, relatesTo?: string) {
  return buildXml({
    "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
    "soap:Envelope": {
      "@_xmlns:soap": NS.soap11, "@_xmlns:wsa": NS.wsa, "@_xmlns:wsse": NS.wsse,
      "soap:Header": { "wsa:MessageID": generateMessageId(), ...(relatesTo ? { "wsa:RelatesTo": relatesTo } : {}) },
      "soap:Body": { "soap:Fault": { faultcode: code, faultstring: reason } },
    },
  });
}

export interface ParsedSecurity {
  username: string | null;
  password: string | null;
  passwordType: string | null;
  nonce: string | null;
  created: string | null;
  timestampCreated: string | null;
  timestampExpires: string | null;
}

export interface ParsedEnvelope {
  soapVersion: "1.1" | "1.2" | null;
  messageId: string | null;
  action: string | null;
  to: string | null;
  relatesTo: string | null;
  security: ParsedSecurity | null;
  /** First element inside the Body (e.g. OTA_HotelResNotifRQ, or Fault). */
  bodyName: string | null;
  body: XmlNode | null;
  fault: { code: string; reason: string; detail: string | null } | null;
}

/** Parses a SOAP envelope (1.1 or 1.2). Throws XmlError when it isn't one. */
export function parseSoapEnvelope(xml: string): ParsedEnvelope {
  const doc = parseXml(xml);
  const env = doc.Envelope as XmlNode | undefined;
  if (!env || typeof env !== "object") throw new XmlError("Not a SOAP envelope");
  const soapVersion = /xmlns(:\w+)?="http:\/\/www\.w3\.org\/2003\/05\/soap-envelope"/.test(xml) ? "1.2" : /schemas\.xmlsoap\.org\/soap\/envelope/.test(xml) ? "1.1" : null;
  const h = (env.Header ?? {}) as XmlNode;
  const bodyEl = env.Body as XmlNode | undefined;
  if (!bodyEl || typeof bodyEl !== "object") throw new XmlError("SOAP Body is missing");
  const [bodyName] = Object.keys(bodyEl).filter((k) => !k.startsWith("@_"));
  const body = bodyName ? (bodyEl[bodyName] as XmlNode) : null;
  const sec = h.Security as XmlNode | undefined;
  const tok = sec?.UsernameToken as XmlNode | undefined;
  const pw = tok?.Password;
  return {
    soapVersion,
    messageId: text(h.MessageID),
    action: text(h.Action),
    to: text(h.To),
    relatesTo: text(h.RelatesTo),
    security: sec ? {
      username: text(tok?.Username),
      password: text(pw),
      passwordType: typeof pw === "object" ? attr(pw, "Type") : null,
      nonce: text(tok?.Nonce),
      created: text(tok?.Created),
      timestampCreated: text((sec.Timestamp as XmlNode | undefined)?.Created),
      timestampExpires: text((sec.Timestamp as XmlNode | undefined)?.Expires),
    } : null,
    bodyName: bodyName ?? null,
    body: body && typeof body === "object" ? body : body == null ? null : {},
    fault: bodyName === "Fault" ? parseSoapFault(body as XmlNode) : null,
  };
}

/** SOAP 1.1 (faultcode/faultstring) or 1.2 (Code/Value, Reason/Text) fault. */
export function parseSoapFault(f: XmlNode) {
  const code = text(f.faultcode) ?? text((f.Code as XmlNode | undefined)?.Value) ?? "Unknown";
  const reason = text(f.faultstring) ?? text(arr((f.Reason as XmlNode | undefined)?.Text)[0]) ?? "No reason given";
  const detail = f.detail ?? f.Detail;
  return { code, reason, detail: detail == null ? null : typeof detail === "string" ? detail : JSON.stringify(detail) };
}

/** The OTA payload (root element name + content) from a response. */
export function extractPayload(xml: string) {
  const e = parseSoapEnvelope(xml);
  return { name: e.bodyName, payload: e.body, fault: e.fault, relatesTo: e.relatesTo, messageId: e.messageId };
}

/** Outcome of an OTA …RS: Success, Warnings or Errors. */
export function parseOtaResult(payload: XmlNode | null) {
  if (!payload) return { success: false, errors: [{ code: null, text: "Empty response" }], warnings: [] as string[] };
  const errors = arr((payload.Errors as XmlNode | undefined)?.Error).map((e: any) => ({ code: attr(e, "Code"), text: attr(e, "ShortText") ?? text(e) ?? "Error" }));
  const warnings = arr((payload.Warnings as XmlNode | undefined)?.Warning).map((w: any) => attr(w, "ShortText") ?? text(w) ?? "Warning");
  return { success: "Success" in payload && !errors.length, errors, warnings };
}

/** Parses the XML of a response; used for response validation. */
export function parseSoapResponse(xml: string) {
  const e = parseSoapEnvelope(xml);
  return { ...e, result: e.fault ? null : parseOtaResult(e.body) };
}

/**
 * Masks secrets before XML is stored or shown: WS-Security passwords and
 * nonces, card numbers (all but the last 4), card security codes, tokens.
 */
export function maskXml(xml: string) {
  return xml
    .replace(/(<(?:\w+:)?Password\b[^>]*>)([^<]*)(<\/)/gi, "$1********$3")
    .replace(/(<(?:\w+:)?Nonce\b[^>]*>)([^<]*)(<\/)/gi, "$1********$3")
    .replace(/(<(?:\w+:)?(?:BinarySecurityToken|Token|AccessToken)\b[^>]*>)([^<]*)(<\/)/gi, "$1********$3")
    .replace(/\b(CardNumber|SeriesCode|CVV|CVC|CardSecurityCode|Password|Token)="([^"]*)"/gi, (_m, k: string, v: string) =>
      `${k}="${/^cardnumber$/i.test(k) ? maskPan(v) : "***"}"`)
    .replace(/(<(?:\w+:)?(?:CardNumber|PlainText)\b[^>]*>)([^<]*)(<\/)/gi, (_m, a: string, v: string, b: string) => `${a}${maskPan(v)}${b}`)
    .replace(/(<(?:\w+:)?(?:SeriesCode|CVV|CVC)\b[^>]*>)([^<]*)(<\/)/gi, "$1***$3")
    // Safety net: any other valid card number (13–19 digits passing the Luhn check), e.g. typed into a
    // comment. ID fields are skipped: a numeric SHR booking number can pass Luhn by chance, and masking
    // it would break Retry Processing (which re-reads this stored copy).
    .replace(/(\s([\w:]+)=")([^"]*)(")/g, (m, a: string, name: string, v: string, b: string) => (isIdName(name) ? m : `${a}${maskLooseCards(v)}${b}`))
    .replace(/(<((?:\w+:)?\w+)\b[^>]*>)([^<]+)(?=<)/g, (m, open: string, name: string, v: string) => (isIdName(name) ? m : `${open}${maskLooseCards(v)}`))
    .replace(/(<\/[^>]+>|\/>)([^<]+)(?=<)/g, (_m, close: string, v: string) => `${close}${maskLooseCards(v)}`);
}

/** Attribute/element names that hold identifiers (ID, ResID_Value, MessageID, UniqueID, RelatesTo…), never card numbers. */
const isIdName = (name: string) => /(?:ID|Id|ResID_Value|RelatesTo|EchoToken)$/.test(name) && !/card/i.test(name);
const maskLooseCards = (v: string) => v.replace(/\b\d{13,19}\b/g, (m) => (luhn(m) ? maskPan(m) : m));

const luhn = (d: string) => {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
};

const maskPan = (v: string) => {
  const d = v.replace(/\D/g, "");
  return d.length >= 8 ? `${"*".repeat(d.length - 4)}${d.slice(-4)}` : "****";
};

/** Masks the same secrets in a parsed object (for the debug view). */
export function maskObject<T>(o: T): T {
  if (Array.isArray(o)) return o.map(maskObject) as T;
  if (!o || typeof o !== "object") return o;
  const out: XmlNode = {};
  for (const [k, v] of Object.entries(o as XmlNode)) {
    if (/password|nonce|token|authorization|seriescode|cvv|cvc/i.test(k)) out[k] = "********";
    else if (/cardnumber|pan$/i.test(k) && typeof v === "string") out[k] = maskPan(v);
    else out[k] = maskObject(v);
  }
  return out as T;
}
