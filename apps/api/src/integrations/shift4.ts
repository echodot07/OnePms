/**
 * Shift4 connector. Only SIMULATION exists until Shift4 onboarding gives us
 * sandbox credentials and lodging certification test scripts.
 *
 * Card numbers never reach OnePMS: in production the Shift4 terminal / iframe
 * returns a token, brand and last 4. The simulator takes brand + last 4 only.
 *
 * Simulator test cards (by last 4):
 *   0002 → declined        0119 → no answer (status "unknown", must be looked up)
 *   anything else → approved
 */
import { randomBytes } from "node:crypto";

export type ProcessorResult = {
  status: "approved" | "declined" | "error" | "unknown";
  processorReference: string | null;
  authCode: string | null;
  responseCode: string;
  responseMessage: string;
  token: string | null;
  /** Card present: what the terminal read (brand code, last 4). */
  cardBrand?: string;
  cardLast4?: string;
};

export type ProcessorMode = "simulate" | "sandbox" | "production";

export interface CardRequest {
  /** Which hotel (its Shift4 settings and Access Token). */
  propertyId?: string;
  /** Context recorded with the Shift4 transaction (links, activity log, device). */
  paymentTransactionId?: string | null;
  folioId?: string | null;
  userId?: string | null;
  stationId?: string | null;
  isTest?: boolean;
  idempotencyKey: string;
  amountCents: number;
  cardBrand: string;
  cardLast4: string;
  parentReference?: string | null;
  /** Card on file: the Shift4 token saved from an earlier approved card (card not present). */
  token?: string | null;
  /** Card present: the station's Shift4 terminal reads the card (swipe, insert or tap). */
  terminalId?: string | null;
}

export interface PaymentProcessor {
  /** Simulation, Shift4 test (sandbox) or production, for this hotel. */
  modeFor(propertyId: string): Promise<ProcessorMode>;
  sale(r: CardRequest): Promise<ProcessorResult>;
  authorize(r: CardRequest): Promise<ProcessorResult>;
  capture(r: CardRequest): Promise<ProcessorResult>;
  refund(r: CardRequest): Promise<ProcessorResult>;
  void(r: CardRequest): Promise<ProcessorResult>;
  /** Raise an open authorization (e.g. the stay is extended). */
  incrementalAuthorize(r: CardRequest): Promise<ProcessorResult>;
}

export class SimulatedShift4 implements PaymentProcessor {
  async modeFor(_propertyId: string): Promise<ProcessorMode> { return "simulate"; }
  /** Same key → same answer, like a real idempotent processor. */
  private seen = new Map<string, ProcessorResult>();

  private respond(r: CardRequest, kind: string): ProcessorResult {
    const prior = this.seen.get(r.idempotencyKey);
    if (prior) return prior;
    let result: ProcessorResult;
    if (r.cardLast4 === "0002" && kind !== "refund" && kind !== "void") {
      result = { status: "declined", processorReference: null, authCode: null, responseCode: "05", responseMessage: "Declined (simulated)", token: null };
    } else if (r.cardLast4 === "0119") {
      result = { status: "unknown", processorReference: null, authCode: null, responseCode: "TIMEOUT", responseMessage: "No response from processor (simulated)", token: null };
    } else {
      result = {
        status: "approved",
        processorReference: `SIM-${kind.toUpperCase()}-${randomBytes(5).toString("hex").toUpperCase()}`,
        authCode: kind === "refund" || kind === "void" ? null : randomBytes(3).toString("hex").toUpperCase(),
        responseCode: "00", responseMessage: "Approved (simulated)",
        token: `sim_tok_${randomBytes(8).toString("hex")}`,
      };
    }
    this.seen.set(r.idempotencyKey, result);
    return result;
  }

  async sale(r: CardRequest) { return this.respond(r, "sale"); }
  async authorize(r: CardRequest) { return this.respond(r, "auth"); }
  async capture(r: CardRequest) { return this.respond(r, "capture"); }
  async refund(r: CardRequest) { return this.respond(r, "refund"); }
  async void(r: CardRequest) { return this.respond(r, "void"); }
  async incrementalAuthorize(r: CardRequest) { return this.respond(r, "incremental"); }
}

/** Simulator only (tests). The app uses RoutedProcessor: per hotel, the simulator or Shift4 test/production. */
export function createProcessor(): PaymentProcessor {
  return new SimulatedShift4();
}
