/**
 * Full reservation screen, laid out like a classic PMS reservation page:
 * toolbar, summary bar, stay details, guest info, billing, profiles, other names.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FileSignature, IdCard, KeyRound, Plus, X } from "lucide-react";
import { api, dollars } from "../api";
import { Loading, useDialog, useLoad, useMe, useToast, useDnrGuard } from "../ui";
import { FolioPanel } from "./FolioPanel";
import { StayGuests } from "./StayGuests";
import { GuestIds, KeysSheet, ScanIdSheet, SignSheet, SignedDocs, printUrl, useKeyPrompt, type ApprovedId } from "./FrontDesk";
import { RatesTaxes } from "./RatesTaxes";

// ---------------------------------------------------------------- Form model
interface Form {
  arrivalDate: string; departureDate: string; walkIn: boolean;
  adults: number; children: number; childrenUnder: number;
  nextPaymentDue: string; ratePlanId: string; rateOverride: string; roomTypeId: string; roomId: string;
  guestId: string | null; firstName: string; lastName: string; address: string; city: string; region: string; postalCode: string; country: string;
  phone: string; phoneType: string; email: string; vipCode: string; emailOptOut: boolean; optOutReason: string;
  communicationOptIn: boolean; doNotShare: boolean; isPrivate: boolean; idType: string; idNumber: string; idLast4: string | null;
  sourceCode: string; marketCode: string; specialRequests: string; hasNoVehicle: boolean; licensePlate: string; plateRegion: string;
  vehicleDescription: string; eta: string; comments: string;
  guaranteeType: string; paymentType: string; billingReference: string; saveDefaultPayment: boolean;
  travelAgent: string; booker: string; corporateName: string; companyAccountId: string; groupBlockId: string; otherNames: { firstName: string; lastName: string }[];
  taxExempt: boolean; taxExemptReason: string; taxExemptId: string;
}

const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const nightsOf = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 86400000));
const niceDate = (d: string) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "numeric", day: "numeric", year: "numeric" });
const n = (v: string | null | undefined) => v ?? "";
const cents = (v: string) => (v.trim() === "" ? null : Math.round(Number(v) * 100));

function blank(bd: string, walkIn: boolean): Form {
  return {
    arrivalDate: bd, departureDate: addDays(bd, 1), walkIn, adults: 1, children: 0, childrenUnder: 0,
    nextPaymentDue: "", ratePlanId: "", rateOverride: "", roomTypeId: "", roomId: "",
    guestId: null, firstName: "", lastName: "", address: "", city: "", region: "", postalCode: "", country: "US",
    phone: "", phoneType: "MOBILE", email: "", vipCode: "", emailOptOut: false, optOutReason: "", communicationOptIn: false,
    doNotShare: false, isPrivate: false, idType: "", idNumber: "", idLast4: null,
    sourceCode: walkIn ? "WALKIN" : "PHONE", marketCode: "", specialRequests: "", hasNoVehicle: false, licensePlate: "", plateRegion: "",
    vehicleDescription: "", eta: "", comments: "", guaranteeType: "CC", paymentType: "", billingReference: "", saveDefaultPayment: true,
    travelAgent: "", booker: "", corporateName: "", companyAccountId: "", groupBlockId: "", otherNames: [],
    taxExempt: false, taxExemptReason: "", taxExemptId: "",
  };
}

function fromDetail(d: any): Form {
  const r = d.reservation, g = d.guest, room = d.rooms.find((x: any) => x.state === "active") ?? d.rooms[d.rooms.length - 1];
  return {
    arrivalDate: r.arrivalDate, departureDate: r.departureDate, walkIn: r.channel === "walk_in",
    adults: r.adults, children: r.children, childrenUnder: r.childrenUnder,
    nextPaymentDue: n(r.nextPaymentDue), ratePlanId: r.ratePlanLocked ? n(room?.ratePlanId) : "",
    rateOverride: r.rateOverrideCents != null ? (r.rateOverrideCents / 100).toFixed(2) : "",
    roomTypeId: n(room?.roomTypeId), roomId: n(room?.roomId),
    guestId: g.id, firstName: g.firstName, lastName: g.lastName, address: n(g.address), city: n(g.city), region: n(g.region),
    postalCode: n(g.postalCode), country: g.country ?? "US", phone: n(g.phone), phoneType: n(g.phoneType), email: n(g.email),
    vipCode: n(g.vipCode), emailOptOut: g.emailOptOut, optOutReason: n(g.optOutReason), communicationOptIn: g.communicationOptIn,
    doNotShare: g.doNotShare, isPrivate: g.isPrivate, idType: n(g.idType), idNumber: "", idLast4: g.idLast4,
    sourceCode: n(r.sourceCode), marketCode: n(r.marketCode), specialRequests: n(r.specialRequests), hasNoVehicle: r.hasNoVehicle,
    licensePlate: n(r.licensePlate), plateRegion: n(r.plateRegion), vehicleDescription: n(r.vehicleDescription), eta: n(r.eta),
    comments: n(r.comments), guaranteeType: n(r.guaranteeType), paymentType: n(r.paymentType), billingReference: n(r.billingReference),
    saveDefaultPayment: false, travelAgent: n(r.travelAgent), booker: n(r.booker), corporateName: n(r.corporateName), companyAccountId: n(r.companyAccountId), groupBlockId: n(r.groupBlockId),
    otherNames: d.otherNames,
    taxExempt: r.taxExempt, taxExemptReason: n(r.taxExemptReason), taxExemptId: n(r.taxExemptId),
  };
}

const guestPayload = (f: Form) => ({
  firstName: f.firstName, lastName: f.lastName, address: f.address, city: f.city, region: f.region, postalCode: f.postalCode,
  country: f.country, phone: f.phone, phoneType: f.phoneType, email: f.email, vipCode: f.vipCode, emailOptOut: f.emailOptOut,
  optOutReason: f.emailOptOut ? f.optOutReason : "", communicationOptIn: f.communicationOptIn, doNotShare: f.doNotShare,
  isPrivate: f.isPrivate, idType: f.idType, ...(f.idNumber ? { idNumber: f.idNumber } : {}),
});

const detailPayload = (f: Form) => ({
  adults: f.adults, children: f.children, childrenUnder: f.childrenUnder, sourceCode: f.sourceCode, marketCode: f.marketCode,
  guaranteeType: f.guaranteeType, paymentType: f.paymentType, billingReference: f.billingReference,
  nextPaymentDue: f.nextPaymentDue || null, eta: f.eta || null, travelAgent: f.travelAgent, booker: f.booker,
  corporateName: f.corporateName, companyAccountId: f.companyAccountId || null, specialRequests: f.specialRequests, comments: f.comments, hasNoVehicle: f.hasNoVehicle,
  licensePlate: f.licensePlate, plateRegion: f.plateRegion, vehicleDescription: f.vehicleDescription,
  saveDefaultPayment: f.saveDefaultPayment, taxExempt: f.taxExempt, taxExemptReason: f.taxExempt ? f.taxExemptReason : "", taxExemptId: f.taxExempt ? f.taxExemptId : "",
  otherNames: f.otherNames.filter((o) => o.firstName.trim() && o.lastName.trim()),
});

/** Set by "Copy reservation" and read once by the next new-reservation screen. */
let copySource: Partial<Form> | null = null;

/** Opens a new reservation with this guest already filled in (from the Guests page). */
export function startReservationFor(g: any) {
  copySource = {
    guestId: g.id, firstName: g.firstName, lastName: g.lastName, phone: g.phone ?? "", email: g.email ?? "", address: g.address ?? "",
    city: g.city ?? "", region: g.region ?? "", postalCode: g.postalCode ?? "", country: g.country ?? "US", phoneType: g.phoneType ?? "",
    vipCode: g.vipCode ?? "", idType: g.idType ?? "", idLast4: g.idLast4 ?? null, emailOptOut: !!g.emailOptOut, communicationOptIn: !!g.communicationOptIn,
    doNotShare: !!g.doNotShare, isPrivate: !!g.isPrivate, paymentType: g.defaultPaymentType ?? "",
  };
  window.location.hash = "#/reservations/new";
}

// ================================================================ Screen
export function ReservationEditor({ id, walkIn }: { id: string | null; walkIn: boolean }) {
  const { me, can } = useMe();
  const toast = useToast();
  const dialog = useDialog();
  const dnrGuard = useDnrGuard();
  const lookups = useLoad<{ lists: Record<string, string>; values: any[] }>("/lookups");
  const companies = useLoad<any[]>("/companies");
  const groups = useLoad<any[]>(id ? null : "/groups?show=upcoming");
  const admin = useLoad<any>("/admin-settings");
  const detail = useLoad<any>(id ? `/reservations/${id}` : null);
  const [f, setF] = useState<Form | null>(null);
  const [saved, setSaved] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<null | "rates" | "log" | "folio" | "guests" | "docs">(null);
  const [scanOpen, setScanOpen] = useState(false);
  const [pendingScan, setPendingScan] = useState<string | null>(null);
  const [keys, setKeys] = useState<string | null>(null);
  const [signOpen, setSignOpen] = useState(false);
  const [scanN, setScanN] = useState(0);
  const keyPrompt = useKeyPrompt();
  const folio = useLoad<any>(id && can("folio.view") ? `/reservations/${id}/folio` : null);
  const [guestSearch, setGuestSearch] = useState(false);
  const [overrideRestrictions, setOverrideRestrictions] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const guestRef = useRef<HTMLDivElement>(null);
  const scanFields = useRef<Record<string, string | null>>({});

  // Walk-in just checked in: open keys straight away. Walk-in waiting for payment: open Post Payment.
  const [payStart, setPayStart] = useState<{ amount?: number; n: number } | null>(null);
  useEffect(() => {
    const m = window.location.hash.match(/\?keys=(\w+)/);
    if (id && m) { setKeys(m[1]!); history.replaceState(null, "", `#/reservations/${id}`); }
    const p = window.location.hash.match(/\?pay=(\d+)/);
    if (id && p) { setPanel("folio"); setPayStart({ amount: Number(p[1]) || undefined, n: Date.now() }); history.replaceState(null, "", `#/reservations/${id}`); }
    // Deep link to the folio (e.g. from the Shift4 Test Center's "Open folio").
    if (id && /\?panel=folio\b/.test(window.location.hash)) { setPanel("folio"); history.replaceState(null, "", `#/reservations/${id}`); }
  }, [id]);

  // Load form
  useEffect(() => {
    if (id && detail.data) { const x = fromDetail(detail.data); setF(x); setSaved(x); }
    if (!id) {
      if (!admin.data && !admin.error) return; // wait for the hotel's default settings
      const dv = admin.data?.defaults.values;
      const defaults: Partial<Form> = dv ? {
        sourceCode: walkIn ? dv.walkInSourceCode : dv.sourceCode, marketCode: dv.marketCode, guaranteeType: dv.guaranteeType, paymentType: dv.paymentType, adults: dv.adults,
      } : {};
      const x = { ...blank(me.businessDate, walkIn), ...defaults, ...(copySource ?? {}) };
      copySource = null;
      setF(x); setSaved(null);
    }
  }, [id, detail.data, walkIn, me.businessDate, admin.data, admin.error]);

  const status: string = detail.data?.reservation.status ?? "new";
  const isNew = !id;
  const inHouse = status === "checked_in";
  const editable = isNew || status === "confirmed" || status === "checked_in";
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => (p ? { ...p, [k]: v } : p));
  const dirty = !!f && !!saved && JSON.stringify(f) !== JSON.stringify(saved);

  const nights = f ? nightsOf(f.arrivalDate, f.departureDate) : 0;
  const validDates = !!f && nights > 0;
  const overrideCents = f ? cents(f.rateOverride) : null;
  const quoteUrl = f && validDates
    ? `/availability?arrival=${f.arrivalDate}&departure=${f.departureDate}${f.ratePlanId ? `&ratePlanId=${f.ratePlanId}` : ""}${overrideCents != null ? `&rateOverrideCents=${overrideCents}` : ""}${f.taxExempt ? "&taxExempt=1" : ""}${f.groupBlockId ? `&groupBlockId=${f.groupBlockId}` : ""}`
    : null;
  const avail = useLoad<any>(quoteUrl);
  const typeRow = avail.data?.types.find((t: any) => t.id === f?.roomTypeId);
  const roomsUrl = f?.roomTypeId && validDates
    ? `/available-rooms?roomTypeId=${f.roomTypeId}&from=${inHouse ? me.businessDate : f.arrivalDate}&to=${f.departureDate}${id ? `&excludeReservationId=${id}` : ""}` : null;
  const rooms = useLoad<any[]>(roomsUrl);

  // Pick the first available type for a new reservation.
  useEffect(() => {
    if (f && isNew && !f.roomTypeId && avail.data?.types?.length) {
      const first = avail.data.types.find((t: any) => t.available > 0 && t.quote);
      if (first) set("roomTypeId", first.id);
    }
  }, [avail.data, isNew, f?.roomTypeId]);

  const options = (list: string, current?: string) => {
    const vals = (lookups.data?.values ?? []).filter((v) => v.list === list && (v.isActive || v.code === current));
    return [<option key="" value="">—</option>, ...vals.map((v) => <option key={v.id} value={v.code}>{v.code === v.label ? v.label : `${v.label}`}</option>)];
  };

  if (!f || (id && !detail.data) || !lookups.data) return <Loading error={detail.error ?? lookups.error} />;

  const d = detail.data;
  const r = d?.reservation;
  const active = d?.rooms.find((x: any) => x.state === "active");
  const shownTotals = !isNew && !dirty ? d.totals : typeRow?.quote ?? null;

  // ---------------------------------------------------------------- Save
  const save = async (close: boolean) => {
    if (!f.lastName.trim() || !f.firstName.trim()) return toast("Enter the guest's first and last name", "error");
    if (!validDates) return toast("Departure must be after arrival", "error");
    if (!f.roomTypeId) return toast("Pick a room type", "error");
    if (f.walkIn && isNew && !f.roomId) return toast("Pick a room for the walk-in", "error");
    setBusy(true);
    try {
      if (f.nextPaymentDue && f.nextPaymentDue > f.departureDate) throw new Error("Next payment due can't be after the departure date");
      if (isNew) {
        const res = await dnrGuard((ack) => api<{ id: string; confirmationNumber: string }>("POST", "/reservations", {
          ...detailPayload(f), guest: { ...(f.guestId ? { id: f.guestId } : {}), ...guestPayload(f) },
          arrivalDate: f.arrivalDate, departureDate: f.departureDate, roomTypeId: f.roomTypeId, roomId: f.roomId || null,
          channel: f.walkIn ? "walk_in" : f.sourceCode === "PHONE" ? "phone" : "direct",
          ratePlanId: f.ratePlanId || null, rateOverrideCents: overrideCents, checkInNow: f.walkIn, groupBlockId: f.groupBlockId || null,
          overrideRestrictions, idScanId: pendingScan, ...(ack ? { dnrAcknowledged: true } : {}),
        }));
        if (!res) return;
        if (pendingScan) {
          // Stop warnings (expired, under age) were already accepted in the review.
          try { await api("POST", `/id-scans/${pendingScan}/approve`, { fields: scanFields.current, reservationId: res.id, acknowledgeWarnings: true }); }
          catch (e: any) { toast(`Saved, but the ID wasn't attached: ${e.message}`, "error"); }
        }
        const pending = (res as any).checkInPending as { message: string } | undefined;
        if (pending) {
          // Owner's rule: take the payment first, then check in from the reservation.
          await dialog.confirm({ title: "💳 Take payment to check in", message: <><p>Walk-in saved · confirmation <b>{res.confirmationNumber}</b>, not checked in yet.</p><p>{pending.message}</p><p>Take the payment in the folio below, then press <b>Check In</b>.</p></>, ok: "Take payment", cancel: "Later" });
          window.location.hash = `#/reservations/${res.id}?pay=${(pending as any).neededCents ?? 0}`;
          return;
        }
        toast(f.walkIn ? `Walk-in checked in · ${res.confirmationNumber}` : `Saved · confirmation ${res.confirmationNumber}`);
        if (f.walkIn && (await keyPrompt(res.id, "check_in"))) { window.location.hash = `#/reservations/${res.id}?keys=check_in`; return; }
        window.location.hash = close ? "#/reservations" : `#/reservations/${res.id}`;
        return;
      }
      // Existing: send only what changed, in a safe order.
      const s = saved!;
      const steps: string[] = [];
      let keyAfter: "extension" | "room_move" | null = null;
      const datesChange = f.arrivalDate !== s.arrivalDate || f.departureDate !== s.departureDate;
      // Next payment due is checked against departure, so with new dates it's saved after them.
      const { nextPaymentDue, ...details } = detailPayload(f);
      await api("PATCH", `/reservations/${id}`, { ...(datesChange ? details : { ...details, nextPaymentDue }), guest: guestPayload(f) });
      if (datesChange) {
        const x = await api<{ rateCode: string | null }>("POST", `/reservations/${id}/change-dates`, { arrivalDate: f.arrivalDate, departureDate: f.departureDate });
        await api("PATCH", `/reservations/${id}`, { nextPaymentDue });
        steps.push(x.rateCode ? `dates (rate now ${x.rateCode})` : "dates");
        if (inHouse && f.departureDate !== s.departureDate) keyAfter = "extension";
      }
      if (f.roomTypeId !== s.roomTypeId || f.roomId !== s.roomId) {
        if (inHouse) {
          if (!f.roomId) throw new Error("Pick the new room for the in-house guest");
          await api("POST", `/reservations/${id}/move`, { roomId: f.roomId, keepRate: true });
          steps.push("room move");
          keyAfter = "room_move";
        } else if (f.roomTypeId !== s.roomTypeId) {
          await api("POST", `/reservations/${id}/move`, f.roomId ? { roomId: f.roomId, keepRate: false } : { roomTypeId: f.roomTypeId, keepRate: false });
          steps.push("room type");
        } else {
          await api("POST", `/reservations/${id}/assign-room`, { roomId: f.roomId || null });
          steps.push("room");
        }
      }
      if (f.ratePlanId !== s.ratePlanId || f.rateOverride !== s.rateOverride) {
        await api("POST", `/reservations/${id}/rate`, { ratePlanId: f.ratePlanId || null, rateOverrideCents: overrideCents });
        steps.push("rate");
      }
      toast(`Saved${steps.length ? ` · ${steps.join(", ")}` : ""}`);
      if (keyAfter && (await keyPrompt(id!, keyAfter))) setKeys(keyAfter);
      else if (close) window.location.hash = "#/reservations";
      detail.reload();
    } catch (e: any) {
      toast(e.message, "error");
      if (!isNew) detail.reload();
    } finally {
      setBusy(false);
    }
  };

  const action = async (path: string, body: object, msg: string | ((r: any) => string)) => {
    setBusy(true);
    try {
      // Check-in: a do-not-rent match asks first.
      const r = path === "check-in" ? await dnrGuard((ack) => api<any>("POST", `/reservations/${id}/${path}`, { ...body, ...(ack ? { dnrAcknowledged: true } : {}) }))
        : await api<any>("POST", `/reservations/${id}/${path}`, body);
      if (r === null) return false;
      toast(typeof msg === "string" ? msg : msg(r)); detail.reload(); folio.reload(); return true;
    }
    catch (e: any) {
      // Not enough paid to check in: offer to take it now (in-app dialog, not a browser pop-up).
      const need = e?.data?.paymentNeeded;
      if (path === "check-in" && need) {
        if (await dialog.confirm({ title: "💳 Payment needed before check-in", message: <p>{need.message}</p>, ok: `Take ${dollars(need.neededCents)} now`, cancel: "Not now" })) {
          setPanel("folio"); folio.reload(); setPayStart({ amount: need.neededCents, n: Date.now() });
        }
        return false;
      }
      toast(e.message, "error");
      // Balance or deposit problems at check-out: show the folio.
      if (path === "check-out") { setPanel("folio"); folio.reload(); }
      return false;
    }
    finally { setBusy(false); }
  };

  const checkIn = async () => {
    if (dirty) return toast("Save your changes first", "error");
    const hk = active?.housekeepingStatus;
    const dirtyRoom = hk === "dirty" || hk === "in_progress";
    if (dirtyRoom && !(await dialog.confirm({ title: `Room ${active.roomNumber} isn't clean yet`, message: "Housekeeping hasn't finished this room. Check the guest in anyway?", ok: "Check in anyway" }))) return;
    if (await action("check-in", { allowDirty: dirtyRoom }, `${f.firstName} checked in to ${active?.roomNumber}`) && (await keyPrompt(id!, "check_in"))) setKeys("check_in");
  };

  const autoAssign = () => {
    const list = (rooms.data ?? []).filter((x) => x.serviceStatus === "in_service");
    const best = list.find((x) => x.housekeepingStatus === "inspected") ?? list.find((x) => x.housekeepingStatus === "clean") ?? list[0];
    if (!best) return toast("No free room of this type for these dates", "error");
    set("roomId", best.id);
    toast(`Room ${best.number} selected. Save to keep it.`);
  };

  const copy = () => {
    copySource = { ...f, guestId: f.guestId, arrivalDate: me.businessDate, departureDate: addDays(me.businessDate, nights || 1), roomId: "", walkIn: false, idNumber: "" };
    window.location.hash = "#/reservations/new";
  };

  const pickGuest = (g: any) => {
    setF((p) => p && ({
      ...p, guestId: g.id, firstName: g.firstName, lastName: g.lastName, phone: n(g.phone), email: n(g.email),
      address: n(g.address), city: n(g.city), region: n(g.region), postalCode: n(g.postalCode), country: g.country ?? "US",
      phoneType: n(g.phoneType), vipCode: n(g.vipCode), idType: n(g.idType), idLast4: g.idLast4, idNumber: "",
      emailOptOut: !!g.emailOptOut, communicationOptIn: !!g.communicationOptIn, doNotShare: !!g.doNotShare, isPrivate: !!g.isPrivate,
      paymentType: p.paymentType || n(g.defaultPaymentType),
    }));
    setGuestSearch(false);
  };

  const printRegCard = async () => {
    try {
      const p = await api<any>("GET", `/reservations/${id}/documents/prepare`);
      printUrl(`/api/reservations/${id}/documents/print?templateId=${p.templateId}`);
    } catch (e: any) { toast(e.message, "error"); }
  };
  const sendConfirmation = async () => {
    const to = await dialog.ask({ title: "Email the confirmation", message: "Uses the confirmation template in Administration → Documents. Leave blank to use the guest's email.", ok: "Send", input: { label: "Send to", placeholder: f.email || "guest@example.com", required: !f.email } });
    if (to === null) return;
    try { const x = await api<{ to: string }>("POST", `/reservations/${id}/send-confirmation`, to ? { to } : {}); toast(`Sent to ${x.to}`); } catch (e: any) { toast(e.message, "error"); }
  };
  const applyScan = (x: ApprovedId) => {
    const v = x.fields;
    scanFields.current = v;
    setPendingScan(x.scanId);
    setF((p) => p && ({
      ...p, firstName: v.firstName ?? p.firstName, lastName: v.lastName ?? p.lastName, address: v.address ?? p.address, city: v.city ?? p.city,
      region: v.region ?? p.region, postalCode: v.postalCode ?? p.postalCode, country: v.country === "USA" ? "US" : v.country === "CAN" ? "CA" : (v.country ?? p.country),
      idType: v.idType ?? p.idType, idNumber: v.idNumber && !v.idNumber.startsWith("••") ? v.idNumber : p.idNumber,
    }));
    toast("Details filled from the ID. The ID is attached when you save.");
  };

  const canCheckIn = status === "confirmed" && r?.arrivalDate === me.businessDate && !!active?.roomId;
  const checkOut = async () => {
    if (dirty) return toast("Save your changes first", "error");
    const early = r.departureDate > me.businessDate;
    if (early && !(await dialog.confirm({ title: "Check out early?", message: `Departure is ${r.departureDate}. Checking out today releases the unused nights.`, ok: "Check out today" }))) return;
    if (await action("check-out", {}, `${f.firstName} checked out. Room ${active?.roomNumber} marked dirty.`)) await keyPrompt(id!, "check_out");
  };

  const reinstate = async () => {
    const out = status === "checked_out";
    const ok = await dialog.confirm(out
      ? { title: `Undo check-out for ${f.firstName} ${f.lastName}?`, message: `They go back to In house in room ${active?.roomNumber ?? ""} and the folio reopens. Change the departure date if they're staying longer.`, ok: "Undo check-out", cancel: "Keep checked out" }
      : { title: "Reinstate this reservation?", message: `It goes back to Reserved with the same dates and rate.${r?.cancellationReason ? ` It was cancelled because: "${r.cancellationReason}"` : ""}`, ok: "Reinstate", cancel: "Keep as is" });
    if (!ok) return;
    action("reinstate", {}, (x) => x.status === "checked_in" ? `${f.firstName} is back in house`
      : x.roomKept ? `Reinstated${x.room ? ` in room ${x.room}` : ""}` : `Reinstated. Room ${x.room} was taken, so assign a new room.`);
  };

  // One main action; everything else lives under "More".
  const primary = isNew
    ? { label: f.walkIn ? "Save & Check In" : "Save Reservation", run: () => save(true), disabled: !editable, title: "" }
    : status === "confirmed"
      ? { label: "Check In", run: checkIn, disabled: !canCheckIn || !can("reservation.checkin"), title: !active?.roomId ? "Assign a room first" : r?.arrivalDate !== me.businessDate ? `Arrival is ${r?.arrivalDate}` : "" }
      : inHouse ? { label: "Check Out", run: checkOut, disabled: !can("reservation.checkout"), title: "" }
      : status === "checked_out" ? { label: "Undo Check-Out", run: reinstate, disabled: !can("reservation.checkout"), title: "Only on the day of check-out, before the night audit" }
      : status === "cancelled" || status === "no_show"
        ? { label: "Reinstate", run: reinstate, disabled: !can("reservation.cancel") && !can("reservation.no_show"), title: r && r.arrivalDate < me.businessDate ? `Arrival (${r.arrivalDate}) has passed` : "" }
        : null;
  const more = [
    { label: "Staff note", run: async () => { const t = await dialog.ask({ title: "Add a staff note", message: "Only staff see this note.", ok: "Add note", input: { multiline: true, placeholder: "e.g. Late check-in, prefers a quiet room" } }); if (t) action("notes", { text: t }, "Note added"); }, disabled: false, danger: false },
    { label: "Print registration card", run: printRegCard, disabled: false, danger: false },
    { label: "Print folio", run: () => printUrl(`/api/reservations/${id}/folio/print`), disabled: !can("folio.view"), danger: false },
    { label: "Email confirmation", run: sendConfirmation, disabled: false, danger: false },
    { label: "Copy reservation", run: copy, disabled: false, danger: false },
    { label: "Undo check-in", run: async () => (await dialog.confirm({ title: "Undo this check-in?", message: "The reservation goes back to Reserved and the room is freed.", ok: "Undo check-in" })) && action("undo-check-in", {}, "Check-in undone"), disabled: !inHouse || r?.arrivalDate !== me.businessDate || !can("reservation.checkin"), danger: false },
    { label: "Flag as no-show", run: async () => (await dialog.confirm({ title: "Mark as no-show?", message: "The room is released for other guests.", ok: "Mark no-show", danger: true })) && action("no-show", {}, "Marked no-show"), disabled: status !== "confirmed" || !r || r.arrivalDate > me.businessDate || !can("reservation.no_show"), danger: true },
    { label: "Cancel booking", run: async () => { const reason = await dialog.ask({ title: "Cancel this reservation?", message: "The room is released. The reason is saved in the change log.", ok: "Cancel reservation", cancel: "Keep it", danger: true, input: { label: "Reason for cancelling", placeholder: "e.g. Guest called, plans changed" } }); if (reason) action("cancel", { reason }, "Reservation cancelled"); }, disabled: status !== "confirmed" || !can("reservation.cancel"), danger: true },
  ];
  const STATUS_LABEL: Record<string, [string, string]> = {
    confirmed: ["Reserved", ""], checked_in: ["In house", "green"], checked_out: ["Checked out", ""], cancelled: ["Cancelled", "red"], no_show: ["No-show", "orange"],
  };
  const bal = folio.data?.balanceCents ?? 0;
  const dep = folio.data?.deposit;
  const payBy = lookups.data.values.find((v) => v.list === "payment_type" && v.code === f.paymentType)?.label;
  const tabs: [typeof panel, string, boolean][] = [[null, "Details", true], ["folio", "Folio", !isNew && can("folio.view")], ["guests", "Guests", !isNew], ["rates", "Rates & taxes", true], ["docs", "ID & documents", !isNew], ["log", "Change log", !isNew]];

  return (
    <div className="rx">
      {/* ---------------------------------------------------------------- Header */}
      <div className="rx-head">
        <div className="rx-title">
          <a className="rx-back" href="#/reservations">← Reservations</a>
          <h1>{isNew ? (f.walkIn ? "New walk-in" : "New reservation") : `${f.firstName} ${f.lastName}`}</h1>
          <div className="rx-sub">
            {!isNew && <span className={`pill ${STATUS_LABEL[status]?.[1] ?? ""}`}>{STATUS_LABEL[status]?.[0] ?? status}</span>}
            {r && <span>Conf. <b>{r.confirmationNumber}</b></span>}
            {r?.isTest && <span className="test-badge" title="Made by the SHR Mock Test Center. Not a real booking; left out of reports.">Test reservation</span>}
            {r?.externalReservationId && <span>SHR <b>{r.externalReservationId}</b></span>}
            {r?.otaConfirmation && <span>Channel <b>{r.otaConfirmation}</b></span>}
            {r?.legacyConfirmation && <span>Previous PMS <b>{r.legacyConfirmation}</b></span>}
            {active?.roomNumber && <span>Room <b>{active.roomNumber}</b></span>}
            {f.taxExempt && <span className="pill green">Tax exempt</span>}
            {dirty && <span className="pill orange">Unsaved changes</span>}
          </div>
        </div>
        <div className="rx-actions">
          {isNew && <a className="btn" href="#/reservations">Cancel</a>}
          {!isNew && (
            <div className="rx-more">
              <button type="button" className="btn" onClick={() => setMoreOpen(!moreOpen)} aria-expanded={moreOpen}>More ▾</button>
              {moreOpen && (
                <div className="menu-pop rx-menu" onMouseLeave={() => setMoreOpen(false)}>
                  {more.map((m) => <button key={m.label} type="button" className={m.danger ? "danger" : ""} disabled={busy || m.disabled} onClick={() => { setMoreOpen(false); m.run(); }}>{m.label}</button>)}
                </div>
              )}
            </div>
          )}
          {can("guest.id_scan") && (isNew || editable) && <button type="button" className="btn" onClick={() => setScanOpen(true)}><IdCard size={16} /> Scan ID{pendingScan ? " ✓" : ""}</button>}
          {!isNew && (inHouse || status === "checked_out") && <button type="button" className="btn" onClick={() => setKeys("manual")}><KeyRound size={16} /> Keys</button>}
          {!isNew && can("document.sign") && status !== "cancelled" && <button type="button" className="btn" onClick={() => setSignOpen(true)}><FileSignature size={16} /> Sign</button>}
          {!isNew && editable && <button type="button" className="btn" disabled={busy || !dirty} onClick={() => save(false)}>{busy ? "Saving…" : "Save"}</button>}
          {primary && <button type="button" className="btn primary" disabled={busy || primary.disabled} title={primary.title} onClick={primary.run}>{primary.label}</button>}
        </div>
      </div>

      {/* ---------------------------------------------------------------- Numbers */}
      <div className="rx-stats">
        <Stat label="Stay total" value={shownTotals ? dollars(shownTotals.totalCents) : "—"}
          sub={shownTotals ? `${nights} night${nights === 1 ? "" : "s"} · room ${dollars(shownTotals.roomCents)} + tax ${dollars(shownTotals.taxCents)}` : "Pick dates and a room type"} />
        {!isNew && <Stat label="Balance" value={folio.data ? dollars(bal) : "—"} tone={bal > 0 ? "due" : bal < 0 ? "credit" : ""} sub={folio.data ? `Folio ${folio.data.folio.folioNumber}` : ""} />}
        {!isNew && <Stat label="Deposit" value={dep ? (dep.heldCents > 0 ? dollars(dep.heldCents) : "None") : "—"} sub={dep ? (dep.heldCents > 0 ? (dep.authorizeOnly ? "Card hold" : "Held") : "Optional") : ""} />}
        {!isNew && <Stat label="Card authorized" value={dollars(folio.data?.authorizedCents ?? 0)} />}
        <Stat label="Pay by" value={payBy ?? "—"} />
      </div>

      <div className="rx-tabs" role="tablist">
        {tabs.filter(([, , show]) => show).map(([key, label]) => (
          <button key={label} type="button" role="tab" aria-selected={panel === key} className={panel === key ? "active" : ""} onClick={() => setPanel(key)}>{label}</button>
        ))}
      </div>

      {panel === "rates" && (isNew ? <RatesPanel nights={null} quote={typeRow} onClose={() => setPanel(null)} />
        : <RatesTaxes id={id!} onChanged={() => { detail.reload(); folio.reload(); }} onTaxExempt={() => { setPanel(null); setTimeout(() => document.getElementById("tax-exempt")?.scrollIntoView({ behavior: "smooth" }), 50); }} />)}
      {panel === "log" && d && <LogPanel events={d.events} onClose={() => setPanel(null)} />}
      {panel === "folio" && <FolioPanel data={folio.data} startPay={payStart} onChanged={() => { folio.reload(); detail.reload(); }} />}
      {panel === "guests" && id && <StayGuests reservationId={id} canAdd={editable} onChanged={() => detail.reload()} />}
      {panel === "docs" && d && (
        <div className="panel res-panel">
          <div className="panel-head"><h2>ID on file</h2>{can("guest.id_scan") && <button className="btn sm" onClick={() => setScanOpen(true)}>Scan ID</button>}</div>
          <div className="panel-body"><GuestIds guestId={d.guest.id} key={`ids-${scanN}`} /></div>
          <div className="panel-head"><h2>Signed documents</h2>{can("document.sign") && <button className="btn sm" onClick={() => setSignOpen(true)}>Collect signature</button>}</div>
          <div className="panel-body"><SignedDocs path={`/reservations/${id}/documents`} key={`docs-${scanN}`} /></div>
        </div>
      )}
      <ScanIdSheet open={scanOpen} onClose={() => setScanOpen(false)} reservationId={id} mode={isNew ? "fill" : "attach"}
        onApproved={(x) => { if (isNew) applyScan(x); else { setScanN((v) => v + 1); detail.reload(); } }} />
      {id && <KeysSheet open={!!keys} onClose={() => setKeys(null)} reservationId={id} trigger={keys ?? "manual"} />}
      {id && <SignSheet open={signOpen} onClose={() => setSignOpen(false)} reservationId={id} onSigned={() => setScanN((v) => v + 1)} />}

      {panel === null && (
        <fieldset disabled={!editable || busy} className="rx-form">
          {!editable && !isNew && <div className="info-box">This reservation is {STATUS_LABEL[status]?.[0].toLowerCase() ?? status}, so it can't be changed.{status === "checked_out" ? " Undo Check-Out brings the guest back (same day only)." : status === "cancelled" || status === "no_show" ? " Press Reinstate to bring it back." : ""} Use More → Staff note to add a note.</div>}

          {/* ---------------------------------------------------------------- Stay */}
          <Card title="Stay">
            <div className="rx-grid">
              <F label="Arrival" hint={niceDate(f.arrivalDate)}>
                <input type="date" value={f.arrivalDate} min={isNew ? me.businessDate : undefined} disabled={inHouse || (isNew && f.walkIn)}
                  onChange={(e) => { const a = e.target.value; setF((p) => p && ({ ...p, arrivalDate: a, departureDate: addDays(a, Math.max(1, nights)) })); }} />
              </F>
              <F label="Departure" hint={validDates ? niceDate(f.departureDate) : "Must be after arrival"}>
                <input type="date" value={f.departureDate} min={addDays(inHouse ? me.businessDate : f.arrivalDate, 1)} onChange={(e) => set("departureDate", e.target.value)} />
              </F>
              <F label="Nights">
                <input type="number" min={1} max={365} value={nights || ""} onChange={(e) => { const x = Math.max(1, Number(e.target.value) || 1); set("departureDate", addDays(f.arrivalDate, x)); }} />
              </F>
              <F label="Walk-in">
                <label className="rx-check"><input type="checkbox" checked={f.walkIn} disabled={!isNew}
                  onChange={(e) => setF((p) => p && ({ ...p, walkIn: e.target.checked, arrivalDate: e.target.checked ? me.businessDate : p.arrivalDate, departureDate: e.target.checked && p.arrivalDate !== me.businessDate ? addDays(me.businessDate, 1) : p.departureDate, sourceCode: e.target.checked ? "WALKIN" : p.sourceCode }))} />
                  Check in now</label>
              </F>

              <F label="Adults"><input type="number" min={1} max={12} value={f.adults} onChange={(e) => set("adults", Number(e.target.value))} /></F>
              <F label="Children (count toward room)"><input type="number" min={0} max={12} value={f.children} onChange={(e) => set("children", Number(e.target.value))} /></F>
              <F label="Children (under age)"><input type="number" min={0} max={12} value={f.childrenUnder} onChange={(e) => set("childrenUnder", Number(e.target.value))} /></F>
              <F label="Expected arrival time"><input type="time" value={f.eta} onChange={(e) => set("eta", e.target.value)} /></F>

              <F label="Room type">
                <select value={f.roomTypeId} disabled={inHouse} onChange={(e) => setF((p) => p && ({ ...p, roomTypeId: e.target.value, roomId: "" }))}>
                  <option value="">Choose…</option>
                  {(avail.data?.types ?? []).map((t: any) => (
                    <option key={t.id} value={t.id} disabled={(t.available <= 0 && t.id !== saved?.roomTypeId) || f.adults + f.children > t.maxOccupancy}>
                      {t.code} · {t.available} left{t.quote ? ` · ${dollars(t.quote.avgRateCents)}` : " · no rate"}{t.restrictions?.length ? " · restricted" : ""}
                    </option>
                  ))}
                </select>
              </F>
              <F label="Room">
                <div className="rx-inline">
                  <select value={f.roomId} onChange={(e) => set("roomId", e.target.value)}>
                    <option value="">{inHouse ? "Current room" : "Not assigned"}</option>
                    {saved?.roomId && active?.roomNumber && <option value={saved.roomId}>{active.roomNumber} (current)</option>}
                    {(rooms.data ?? []).filter((x) => x.id !== saved?.roomId).map((x) => (
                      <option key={x.id} value={x.id} disabled={x.serviceStatus !== "in_service" && (inHouse || f.walkIn)}>
                        {x.number} · {x.serviceStatus !== "in_service" ? "out of order" : x.housekeepingStatus.replace("_", " ")}
                      </option>
                    ))}
                  </select>
                  {!inHouse && <button type="button" className="btn sm" onClick={autoAssign} disabled={!f.roomTypeId} title="Pick the best free room">Auto</button>}
                </div>
              </F>
              <F label="Rate code" hint={typeRow?.warning && !f.ratePlanId ? typeRow.warning : undefined} warn>
                <select value={f.ratePlanId} onChange={(e) => set("ratePlanId", e.target.value)}>
                  <option value="">Automatic{typeRow?.ratePlan ? ` (${typeRow.ratePlan.code})` : ""}</option>
                  {(avail.data?.plans ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
                </select>
              </F>
              <F label="Nightly rate" hint={!can("rate.override") ? "Only managers can change it" : f.rateOverride ? "Custom rate" : "Standard rate"}>
                <input type="number" min={0} step="0.01" value={f.rateOverride} disabled={!can("rate.override")}
                  placeholder={typeRow?.quote ? (typeRow.quote.avgRateCents / 100).toFixed(2) : "0.00"} onChange={(e) => set("rateOverride", e.target.value)} />
              </F>

              <F label="Next payment due"><input type="date" value={f.nextPaymentDue} max={f.departureDate || undefined} onChange={(e) => set("nextPaymentDue", e.target.value)} /></F>
            </div>
            {isNew && typeRow?.restrictions?.length > 0 && (
              <div className="form-error" style={{ marginTop: 12 }}>
                {typeRow.restrictions.join(" · ")}
                {can("rate.override") && <label className="rx-check" style={{ marginTop: 6 }}><input type="checkbox" checked={overrideRestrictions} onChange={(e) => setOverrideRestrictions(e.target.checked)} /> Book anyway (manager override)</label>}
              </div>
            )}
          </Card>

          {/* ---------------------------------------------------------------- Guest */}
          <Card title="Guest" note={f.guestId ? "Returning guest" : undefined}
            action={<div className="action-row">
              <button type="button" className="btn sm" onClick={() => setGuestSearch(true)}>Find returning guest</button>
              {f.guestId && <button type="button" className="btn sm" onClick={() => setF((p) => p && ({ ...p, guestId: null, idLast4: null }))}>Use a new guest</button>}
            </div>}>
            {guestSearch && <GuestSearch initial={f.lastName} onPick={pickGuest} onClose={() => setGuestSearch(false)} />}
            <div className="rx-grid" ref={guestRef}>
              <F label="Last name *"><input value={f.lastName} onChange={(e) => set("lastName", e.target.value)} autoComplete="off" /></F>
              <F label="First name *"><input value={f.firstName} onChange={(e) => set("firstName", e.target.value)} autoComplete="off" /></F>
              <F label="Phone">
                <div className="rx-inline">
                  <input type="tel" value={f.phone} onChange={(e) => set("phone", e.target.value)} />
                  <select className="rx-narrow" value={f.phoneType} onChange={(e) => set("phoneType", e.target.value)} aria-label="Phone type">{options("phone_type", f.phoneType)}</select>
                </div>
              </F>
              <F label="Email"><input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} /></F>

              <F label="Address" span={2}><input value={f.address} onChange={(e) => set("address", e.target.value)} /></F>
              <F label="City"><input value={f.city} onChange={(e) => set("city", e.target.value)} /></F>
              <F label="State / Province"><input value={f.region} maxLength={50} onChange={(e) => set("region", e.target.value)} /></F>

              <F label="Postal code"><input value={f.postalCode} onChange={(e) => set("postalCode", e.target.value)} /></F>
              <F label="Country">
                <select value={f.country} onChange={(e) => set("country", e.target.value)}>
                  <option value="US">United States</option><option value="CA">Canada</option><option value="MX">Mexico</option><option value="">Other</option>
                </select>
              </F>
              <F label="ID" hint={f.idLast4 ? `On file: ••••${f.idLast4}` : "Only the last 4 are kept"}>
                <div className="rx-inline">
                  <select className="rx-narrow" value={f.idType} onChange={(e) => set("idType", e.target.value)} aria-label="ID type">{options("id_type", f.idType)}</select>
                  <input value={f.idNumber} placeholder="Number" onChange={(e) => set("idNumber", e.target.value)} autoComplete="off" />
                </div>
              </F>
              <F label="VIP"><select value={f.vipCode} onChange={(e) => set("vipCode", e.target.value)}>{options("vip", f.vipCode)}</select></F>
            </div>
            <div className="rx-checks">
              <label className="rx-check"><input type="checkbox" checked={f.emailOptOut} onChange={(e) => set("emailOptOut", e.target.checked)} /> No emails</label>
              {f.emailOptOut && <select className="rx-narrow wide" value={f.optOutReason} onChange={(e) => set("optOutReason", e.target.value)} aria-label="Opt-out reason">{options("opt_out_reason", f.optOutReason)}</select>}
              <label className="rx-check"><input type="checkbox" checked={f.communicationOptIn} onChange={(e) => set("communicationOptIn", e.target.checked)} /> Marketing OK</label>
              <label className="rx-check"><input type="checkbox" checked={f.doNotShare} onChange={(e) => set("doNotShare", e.target.checked)} /> Do not share</label>
              <label className="rx-check"><input type="checkbox" checked={f.isPrivate} onChange={(e) => set("isPrivate", e.target.checked)} /> Private profile</label>
            </div>
          </Card>

          {/* ---------------------------------------------------------------- Booking & billing */}
          <Card title="Booking & billing">
            <div className="rx-grid">
              <F label="Source"><select value={f.sourceCode} onChange={(e) => set("sourceCode", e.target.value)}>{options("source", f.sourceCode)}</select></F>
              <F label="Market"><select value={f.marketCode} onChange={(e) => set("marketCode", e.target.value)}>{options("market", f.marketCode)}</select></F>
              <F label="Hold type"><select value={f.guaranteeType} onChange={(e) => set("guaranteeType", e.target.value)}>{options("hold_type", f.guaranteeType)}</select></F>
              <F label="Pay by"><select value={f.paymentType} onChange={(e) => set("paymentType", e.target.value)}>{options("payment_type", f.paymentType)}</select></F>

              <F label="Billing reference"><input value={f.billingReference} onChange={(e) => set("billingReference", e.target.value)} /></F>
              <F label="Company account">
                <select value={f.companyAccountId} onChange={(e) => { const c = companies.data?.find((x) => x.id === e.target.value); setF({ ...f, companyAccountId: e.target.value, corporateName: c ? c.name : f.corporateName }); }}>
                  <option value="">None</option>
                  {(companies.data ?? []).filter((c) => c.isActive || c.id === f.companyAccountId).map((c) => <option key={c.id} value={c.id}>{c.name}{c.rateCode ? ` · ${c.rateCode}` : ""}</option>)}
                </select>
              </F>
              {!f.companyAccountId && <F label="Company (name only)"><input value={f.corporateName} onChange={(e) => set("corporateName", e.target.value)} /></F>}
              {isNew ? (
                <F label="Group">
                  <select value={f.groupBlockId} onChange={(e) => { const g = groups.data?.find((x) => x.id === e.target.value); setF({ ...f, groupBlockId: e.target.value, ...(g ? { arrivalDate: f.arrivalDate < g.startDate || f.arrivalDate >= g.endDate ? g.startDate : f.arrivalDate, departureDate: f.departureDate > g.endDate || f.departureDate <= g.startDate ? g.endDate : f.departureDate, companyAccountId: g.companyAccountId ?? f.companyAccountId, corporateName: g.company ?? f.corporateName } : {}) }); }}>
                    <option value="">None</option>
                    {(groups.data ?? []).filter((g) => g.status !== "cancelled").map((g) => <option key={g.id} value={g.id}>{g.code} · {g.name}</option>)}
                  </select>
                </F>
              ) : f.groupBlockId ? <F label="Group"><a href="#/groups">{detail.data?.group?.code ?? "In a group"}</a></F> : null}
              <F label="Travel agent"><input value={f.travelAgent} onChange={(e) => set("travelAgent", e.target.value)} /></F>
              <F label="Booked by"><input value={f.booker} onChange={(e) => set("booker", e.target.value)} /></F>

              <F label="Special requests" span={2}><textarea rows={2} value={f.specialRequests} placeholder="e.g. ground floor, extra towels" onChange={(e) => set("specialRequests", e.target.value)} /></F>
              <F label="Staff comments" span={2}><textarea rows={2} value={f.comments} placeholder="Only staff see this" onChange={(e) => set("comments", e.target.value)} /></F>
            </div>
            <div className="rx-checks">
              <label className="rx-check"><input type="checkbox" checked={f.saveDefaultPayment} onChange={(e) => set("saveDefaultPayment", e.target.checked)} /> Save "Pay by" on the guest's profile</label>
            </div>
          </Card>

          {/* ---------------------------------------------------------------- Tax exempt */}
          <Card title="Tax exempt" note={f.taxExempt ? "On" : undefined} id="tax-exempt">
            <div className="rx-grid">
              <F label="No room tax on this stay" hint={can("rate.override") ? "Manager decision. Nights past 30 are tax-free anyway." : "Only a manager can change this"}>
                <label className="rx-check"><input type="checkbox" checked={f.taxExempt} disabled={!can("rate.override")} onChange={(e) => set("taxExempt", e.target.checked)} /> Tax exempt</label>
              </F>
              {f.taxExempt && <>
                <F label="Reason *" span={2}><input value={f.taxExemptReason} disabled={!can("rate.override")} placeholder="e.g. US government, non-profit, state agency" maxLength={200} onChange={(e) => set("taxExemptReason", e.target.value)} /></F>
                <F label="Certificate / tax ID #"><input value={f.taxExemptId} disabled={!can("rate.override")} maxLength={60} onChange={(e) => set("taxExemptId", e.target.value)} /></F>
              </>}
            </div>
            {inHouse && f.taxExempt !== saved?.taxExempt && (
              <p className="hint" style={{ marginBottom: 0 }}>This applies to nights charged from now on. Tax already on the folio stays; use Folio → Reverse on those tax lines if it should come off too.</p>
            )}
          </Card>

          {/* ---------------------------------------------------------------- Vehicle + other guests */}
          <div className="rx-two">
            <Card title="Vehicle">
              <div className="rx-grid cols-2">
                <F label="License plate"><input value={f.licensePlate} disabled={f.hasNoVehicle} onChange={(e) => set("licensePlate", e.target.value.toUpperCase())} /></F>
                <F label="Plate state"><input value={f.plateRegion} disabled={f.hasNoVehicle} maxLength={10} onChange={(e) => set("plateRegion", e.target.value.toUpperCase())} /></F>
                <F label="Make / model / color" span={2}><input value={f.vehicleDescription} disabled={f.hasNoVehicle} onChange={(e) => set("vehicleDescription", e.target.value)} /></F>
              </div>
              <div className="rx-checks">
                <label className="rx-check"><input type="checkbox" checked={f.hasNoVehicle} onChange={(e) => set("hasNoVehicle", e.target.checked)} /> Guest has no vehicle</label>
              </div>
            </Card>
            <Card title="Other guests in the room">
              {!f.otherNames.length && <p className="muted" style={{ margin: "0 0 10px" }}>Only the main guest.</p>}
              {f.otherNames.map((o, i) => (
                <div key={i} className="rx-inline" style={{ marginBottom: 8 }}>
                  <input placeholder="First name" value={o.firstName} onChange={(e) => set("otherNames", f.otherNames.map((x, j) => (j === i ? { ...x, firstName: e.target.value } : x)))} />
                  <input placeholder="Last name" value={o.lastName} onChange={(e) => set("otherNames", f.otherNames.map((x, j) => (j === i ? { ...x, lastName: e.target.value } : x)))} />
                  <button type="button" className="btn sm" onClick={() => set("otherNames", f.otherNames.filter((_, j) => j !== i))} aria-label="Remove"><X size={16} /></button>
                </div>
              ))}
              <button type="button" className="btn sm" onClick={() => set("otherNames", [...f.otherNames, { firstName: "", lastName: f.lastName }])}><Plus size={16} /> Add a guest</button>
            </Card>
          </div>
        </fieldset>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Layout helpers
function Card({ title, note, action, children, id }: { title: string; note?: string | undefined; action?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="rx-card" id={id}>
      <div className="rx-card-head"><h2>{title}{note && <span className="pill green">{note}</span>}</h2>{action}</div>
      {children}
    </section>
  );
}
function F({ label, children, hint, span, warn }: { label: string; children: ReactNode; hint?: string | undefined; span?: number; warn?: boolean }) {
  return (
    <div className="rx-field" style={span ? { gridColumn: `span ${span}` } : undefined}>
      <label>{label}</label>
      {children}
      {hint && <small className={warn ? "warn" : ""}>{hint}</small>}
    </div>
  );
}
function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return <div className={`rx-stat ${tone ?? ""}`}><span>{label}</span><b>{value}</b>{sub && <small>{sub}</small>}</div>;
}

function GuestSearch({ initial, onPick, onClose }: { initial: string; onPick: (g: any) => void; onClose: () => void }) {
  const [q, setQ] = useState(initial);
  const results = useLoad<any[]>(q.trim().length >= 2 ? `/guests?q=${encodeURIComponent(q.trim())}` : null);
  return (
    <div className="guest-pop">
      <div className="with-btn"><input autoFocus value={q} placeholder="Name, phone or email" onChange={(e) => setQ(e.target.value)} /><button type="button" className="x-btn" onClick={onClose}><X size={16} /></button></div>
      <div className="pick-list">
        {q.trim().length < 2 ? <p className="muted">Type at least 2 letters.</p> : !results.data ? <p className="muted">Searching…</p> : !results.data.length ? <p className="muted">No returning guest found.</p> :
          results.data.map((g) => (
            <button type="button" key={g.id} disabled={g.isDoNotRent} onClick={() => onPick(g)}>
              <b>{g.lastName}, {g.firstName}</b> <small>{[g.phone, g.email].filter(Boolean).join(" · ")} · {g.stays} stays</small>
              {g.isDoNotRent && <span className="pill red">Do not rent</span>}
            </button>
          ))}
      </div>
    </div>
  );
}

function RatesPanel({ nights, quote, onClose }: { nights: any[] | null; quote: any; onClose: () => void }) {
  return (
    <div className="panel res-panel">
      <div className="panel-head"><h2>Rates & Taxes</h2><button className="btn sm" onClick={onClose}>Close</button></div>
      {nights ? (
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Night</th><th>Date</th><th>Rate</th><th>Tax</th><th>Total</th></tr></thead>
          <tbody>{nights.map((x, i) => (
            <tr key={x.date}><td>{i + 1}</td><td>{x.date}</td><td>{dollars(x.rateCents)}</td>
              <td>{x.taxCents ? <span title={x.taxes.map((t: any) => `${t.code} ${dollars(t.cents)}`).join("\n")}>{dollars(x.taxCents)}</span> : <span className="pill green">Tax-free</span>}</td>
              <td>{dollars(x.rateCents + x.taxCents)}</td></tr>
          ))}</tbody>
        </table></div>
      ) : quote?.quote ? (
        <div className="panel-body">
          {quote.ratePlan?.code} · {quote.quote.nights} nights · average {dollars(quote.quote.avgRateCents)}/night · room {dollars(quote.quote.roomCents)} · tax {dollars(quote.quote.taxCents)} · total <b>{dollars(quote.quote.totalCents)}</b>
          <p className="hint">Night-by-night detail shows after saving.</p>
        </div>
      ) : <div className="panel-body muted">Pick dates and a room type.</div>}
    </div>
  );
}

function LogPanel({ events, onClose }: { events: any[]; onClose: () => void }) {
  return (
    <div className="panel res-panel">
      <div className="panel-head"><h2>Change Log</h2><button className="btn sm" onClick={onClose}>Close</button></div>
      <ul className="history" style={{ padding: 14 }}>
        {events.map((e) => (
          <li key={e.id}><b>{e.eventType.replace(/_/g, " ")}</b> {describeEvent(e)}<small>{new Date(e.createdAt).toLocaleString()} · {e.by ?? "System"}</small></li>
        ))}
      </ul>
    </div>
  );
}

function describeEvent(e: any) {
  const d = e.details ?? {};
  if (d.text) return `· ${d.text}`;
  if (d.fields) return `· ${d.fields.join(", ")}`;
  if (d.room) return `· room ${d.room}`;
  if (d.from && d.to && typeof d.from === "string") return `· ${d.from} → ${d.to}${d.reason ? ` (${d.reason})` : ""}`;
  if (Array.isArray(d.to)) return `· ${d.to[0]} → ${d.to[1]}${d.rateCode ? `, rate now ${d.rateCode}` : ""}`;
  if (d.rateCode) return `· ${d.rateCode}${d.rateOverrideCents != null ? ` at ${dollars(d.rateOverrideCents)}` : ""}`;
  if (d.reason) return `· ${d.reason}`;
  return "";
}
