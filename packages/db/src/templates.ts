/**
 * Starting document templates. The owner edits them in Administration →
 * Electronic Signatures → Templates; every save becomes a new version.
 *
 * Wording here is a starting point only. Have the hotel's attorney review
 * the registration card and guest agreement before using them with guests.
 */

export type DocBlock =
  | { type: "heading"; text: string }
  /** Paragraph. {{merge.field}} placeholders are filled in. */
  | { type: "text"; text: string }
  | { type: "fields"; title?: string; fields: string[] }
  | { type: "checkbox"; id: string; label: string; required: boolean }
  | { type: "signature"; label: string }
  | { type: "employee"; label: string }
  /** Folio lines (charges and credits). */
  | { type: "charges"; taxesSeparate: boolean }
  | { type: "totals" }
  /** Receipt: the payment's amount, card, approval and terminal. */
  | { type: "payment" };

export type DocContent = {
  title: string;
  showLogo: boolean;
  showHotelContact: boolean;
  /** Email templates only: the subject line. */
  subject?: string;
  footer: string;
  blocks: DocBlock[];
};

export const TEMPLATE_KINDS: Record<string, string> = {
  registration_card: "Registration card",
  guest_agreement: "Guest agreement",
  folio: "Folio layout",
  receipt: "Receipt layout",
  confirmation_email: "Confirmation email",
};

const rules = (): DocBlock[] => [
  { type: "heading", text: "Hotel rules" },
  { type: "checkbox", id: "no_smoking", label: "All rooms are non-smoking. Smoking or vaping in the room adds a cleaning fee to my bill.", required: true },
  { type: "checkbox", id: "damage", label: "I am responsible for damage to the room and for charges on this folio, including charges posted after I leave.", required: true },
  { type: "checkbox", id: "checkout", label: "Check-out time is {{hotel.checkOutTime}}. Late check-out may be charged.", required: true },
  { type: "checkbox", id: "pets", label: "Pets are allowed only when declared at check-in and may carry a fee.", required: false },
  { type: "checkbox", id: "valuables", label: "The hotel is not responsible for valuables left in the room.", required: false },
];

export const DEFAULT_TEMPLATES: { kind: string; name: string; content: DocContent }[] = [
  {
    kind: "registration_card",
    name: "Registration card",
    content: {
      title: "Registration Card",
      showLogo: true,
      showHotelContact: true,
      footer: "Thank you for staying with us.",
      blocks: [
        { type: "fields", title: "Guest", fields: ["guest.name", "guest.address", "guest.phone", "guest.email", "guest.company", "guest.id"] },
        { type: "fields", title: "Stay", fields: ["stay.confirmation", "room.number", "room.type", "stay.arrival", "stay.departure", "stay.nights", "stay.adults", "stay.children"] },
        { type: "fields", title: "Rate", fields: ["rate.code", "rate.nightly", "tax.rate", "fees.list", "deposit.amount"] },
        { type: "fields", title: "Occupants and vehicle", fields: ["stay.occupants", "stay.vehicle"] },
        ...rules(),
        { type: "signature", label: "Guest signature" },
        { type: "employee", label: "Checked in by" },
      ],
    },
  },
  {
    kind: "guest_agreement",
    name: "Extended stay guest agreement",
    content: {
      title: "Guest Agreement",
      showLogo: true,
      showHotelContact: true,
      footer: "",
      blocks: [
        { type: "fields", fields: ["guest.name", "stay.confirmation", "room.number", "stay.arrival", "stay.departure", "rate.code", "rate.nightly"] },
        { type: "text", text: "{{guest.name}} is staying at {{hotel.name}} as a hotel guest. This is a hotel stay, not a lease or tenancy." },
        { type: "text", text: "Room charges and taxes are due in advance for each stay period. A security deposit of {{deposit.amount}} may be held and is returned after check-out, less any amounts owed." },
        { type: "text", text: "Housekeeping enters the room for scheduled service and when needed for safety or maintenance." },
        ...rules(),
        { type: "checkbox", id: "agree", label: "I have read and agree to this guest agreement.", required: true },
        { type: "signature", label: "Guest signature" },
        { type: "employee", label: "Hotel representative" },
      ],
    },
  },
  {
    kind: "folio",
    name: "Guest folio",
    content: {
      title: "Guest Folio",
      showLogo: true,
      showHotelContact: true,
      footer: "Thank you for staying with us. Questions about this bill? Call the front desk.",
      blocks: [
        { type: "fields", fields: ["guest.name", "guest.address", "stay.confirmation", "folio.number", "room.number", "stay.arrival", "stay.departure"] },
        { type: "charges", taxesSeparate: true },
        { type: "totals" },
      ],
    },
  },
  {
    kind: "receipt",
    name: "Payment receipt",
    content: {
      title: "Payment Receipt",
      showLogo: true,
      showHotelContact: true,
      footer: "Keep this receipt for your records.",
      blocks: [
        { type: "fields", fields: ["guest.name", "stay.confirmation", "room.number", "folio.number"] },
        { type: "payment" },
        { type: "fields", fields: ["folio.balance"] },
        { type: "employee", label: "Processed by" },
      ],
    },
  },
  {
    kind: "confirmation_email",
    name: "Reservation confirmation",
    content: {
      title: "Your reservation is confirmed",
      subject: "Reservation {{stay.confirmation}} at {{hotel.name}}",
      showLogo: true,
      showHotelContact: true,
      footer: "We look forward to your stay.",
      blocks: [
        { type: "text", text: "Dear {{guest.firstName}}, thank you for choosing {{hotel.name}}. Your reservation details are below." },
        { type: "fields", fields: ["stay.confirmation", "stay.arrival", "stay.departure", "stay.nights", "room.type", "rate.nightly", "stay.adults"] },
        { type: "text", text: "Check-in is from {{hotel.checkInTime}} and check-out is by {{hotel.checkOutTime}}." },
      ],
    },
  },
];
