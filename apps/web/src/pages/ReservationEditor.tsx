/**
 * Full reservation screen, laid out like the Jonas Chorum reservation page:
 * toolbar, summary bar, stay details, guest info, billing, profiles, other names.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, dollars } from "../api";
import { Loading, useLoad, useMe, useToast } from "../ui";
import { FolioPanel } from "./FolioPanel";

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
  travelAgent: string; booker: string; corporateName: string; otherNames: { firstName: string; lastName: string }[];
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
    travelAgent: "", booker: "", corporateName: "", otherNames: [],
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
    saveDefaultPayment: false, travelAgent: n(r.travelAgent), booker: n(r.booker), corporateName: n(r.corporateName),
    otherNames: d.otherNames,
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
  corporateName: f.corporateName, specialRequests: f.specialRequests, comments: f.comments, hasNoVehicle: f.hasNoVehicle,
  licensePlate: f.licensePlate, plateRegion: f.plateRegion, vehicleDescription: f.vehicleDescription,
  saveDefaultPayment: f.saveDefaultPayment, otherNames: f.otherNames.filter((o) => o.firstName.trim() && o.lastName.trim()),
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
  const lookups = useLoad<{ lists: Record<string, string>; values: any[] }>("/lookups");
  const detail = useLoad<any>(id ? `/reservations/${id}` : null);
  const [f, setF] = useState<Form | null>(null);
  const [saved, setSaved] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<null | "rates" | "log" | "folio">(null);
  const folio = useLoad<any>(id && can("folio.view") ? `/reservations/${id}/folio` : null);
  const [guestSearch, setGuestSearch] = useState(false);
  const [overrideRestrictions, setOverrideRestrictions] = useState(false);
  const guestRef = useRef<HTMLDivElement>(null);

  // Load form
  useEffect(() => {
    if (id && detail.data) { const x = fromDetail(detail.data); setF(x); setSaved(x); }
    if (!id) {
      const x = { ...blank(me.businessDate, walkIn), ...(copySource ?? {}) };
      copySource = null;
      setF(x); setSaved(null);
    }
  }, [id, detail.data, walkIn, me.businessDate]);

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
    ? `/availability?arrival=${f.arrivalDate}&departure=${f.departureDate}${f.ratePlanId ? `&ratePlanId=${f.ratePlanId}` : ""}${overrideCents != null ? `&rateOverrideCents=${overrideCents}` : ""}`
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
      if (isNew) {
        const res = await api<{ id: string; confirmationNumber: string }>("POST", "/reservations", {
          ...detailPayload(f), guest: { ...(f.guestId ? { id: f.guestId } : {}), ...guestPayload(f) },
          arrivalDate: f.arrivalDate, departureDate: f.departureDate, roomTypeId: f.roomTypeId, roomId: f.roomId || null,
          channel: f.walkIn ? "walk_in" : f.sourceCode === "PHONE" ? "phone" : "direct",
          ratePlanId: f.ratePlanId || null, rateOverrideCents: overrideCents, checkInNow: f.walkIn,
          overrideRestrictions,
        });
        toast(f.walkIn ? `Walk-in checked in · ${res.confirmationNumber}` : `Saved · confirmation ${res.confirmationNumber}`);
        window.location.hash = close ? "#/reservations" : `#/reservations/${res.id}`;
        return;
      }
      // Existing: send only what changed, in a safe order.
      const s = saved!;
      const steps: string[] = [];
      await api("PATCH", `/reservations/${id}`, { ...detailPayload(f), guest: guestPayload(f) });
      if (f.arrivalDate !== s.arrivalDate || f.departureDate !== s.departureDate) {
        const x = await api<{ rateCode: string | null }>("POST", `/reservations/${id}/change-dates`, { arrivalDate: f.arrivalDate, departureDate: f.departureDate });
        steps.push(x.rateCode ? `dates (rate now ${x.rateCode})` : "dates");
      }
      if (f.roomTypeId !== s.roomTypeId || f.roomId !== s.roomId) {
        if (inHouse) {
          if (!f.roomId) throw new Error("Pick the new room for the in-house guest");
          await api("POST", `/reservations/${id}/move`, { roomId: f.roomId, keepRate: true });
          steps.push("room move");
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
      if (close) window.location.hash = "#/reservations";
      else detail.reload();
    } catch (e: any) {
      toast(e.message, "error");
      if (!isNew) detail.reload();
    } finally {
      setBusy(false);
    }
  };

  const action = async (path: string, body: object, msg: string) => {
    setBusy(true);
    try { await api("POST", `/reservations/${id}/${path}`, body); toast(msg); detail.reload(); folio.reload(); }
    catch (e: any) {
      toast(e.message, "error");
      // Balance or deposit problems at check-out: show the folio.
      if (path === "check-out") { setPanel("folio"); folio.reload(); }
    }
    finally { setBusy(false); }
  };

  const checkIn = async () => {
    if (dirty) return toast("Save your changes first", "error");
    const hk = active?.housekeepingStatus;
    const dirtyRoom = hk === "dirty" || hk === "in_progress";
    if (dirtyRoom && !window.confirm(`Room ${active.roomNumber} isn't clean yet. Check in anyway?`)) return;
    await action("check-in", { allowDirty: dirtyRoom }, `${f.firstName} checked in to ${active?.roomNumber}`);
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

  const tb =(label: string, icon: string, onClick: () => void, opts: { disabled?: boolean; primary?: boolean; soon?: boolean; title?: string } = {}) => (
    <button type="button" className={`tb ${opts.primary ? "primary" : ""} ${opts.soon ? "soon" : ""}`} disabled={busy || opts.disabled || opts.soon}
      title={opts.soon ? "Coming soon" : opts.title} onClick={onClick}>
      <span className="tb-ico">{icon}</span>{label}
    </button>
  );

  const canCheckIn = status === "confirmed" && r?.arrivalDate === me.businessDate && !!active?.roomId;

  return (
    <div className="res-screen">
      {/* ---------------------------------------------------------------- Toolbar */}
      <div className="res-toolbar">
        <div className="tb-group">
          <div className="tb-row">
            {tb(isNew && f.walkIn ? "Save & Check In" : "Save & Close", "✔", () => save(true), { primary: true, disabled: !editable })}
            <div className="tb-stack">
              {tb("Save", "✓", () => save(false), { disabled: !editable })}
              {tb("Reload", "⟳", () => (!dirty || window.confirm("Discard unsaved changes?")) && (id ? detail.reload() : setF(blank(me.businessDate, walkIn))))}
              {tb("Undo Check In", "↶", () => window.confirm("Undo this check-in?") && action("undo-check-in", {}, "Check-in undone"), { disabled: !inHouse || r?.arrivalDate !== me.businessDate || !can("reservation.checkin") })}
            </div>
            {!inHouse ? tb("Check In", "🛎", checkIn, { disabled: !canCheckIn || !can("reservation.checkin"), title: !active?.roomId ? "Assign a room first" : r?.arrivalDate !== me.businessDate ? `Arrival is ${r?.arrivalDate}` : "" })
              : tb("Check Out", "🚪", () => {
                if (dirty) return toast("Save your changes first", "error");
                const early = r.departureDate > me.businessDate;
                if (early && !window.confirm(`Departure is ${r.departureDate}. Check out early today? Unused nights are released.`)) return;
                action("check-out", {}, `${f.firstName} checked out. Room ${active?.roomNumber} marked dirty.`);
              }, { disabled: !can("reservation.checkout") })}
            <div className="tb-stack">
              {tb("Copy Reservation", "⧉", copy, { disabled: isNew })}
              {tb("Cancel Booking", "✕", () => {
                const reason = window.prompt("Reason for cancelling?");
                if (reason?.trim()) action("cancel", { reason }, "Reservation cancelled");
              }, { disabled: status !== "confirmed" || !can("reservation.cancel") })}
              {tb("Flag as No-Show", "⚑", () => window.confirm("Mark as no-show? The room is released.") && action("no-show", {}, "Marked no-show"),
                { disabled: status !== "confirmed" || !r || r.arrivalDate > me.businessDate || !can("reservation.no_show") })}
            </div>
            {tb("Staff Notes", "💬", () => { const t = window.prompt("Staff note"); if (t?.trim()) action("notes", { text: t }, "Note added"); }, { disabled: isNew })}
          </div>
          <div className="tb-caption">Actions</div>
        </div>
        <div className="tb-group">
          <div className="tb-row">
            {tb("Guest Info", "ⓘ", () => guestRef.current?.scrollIntoView({ behavior: "smooth" }))}
            {tb("Folio", "💲", () => setPanel(panel === "folio" ? null : "folio"), { disabled: isNew || !can("folio.view") })}
            {tb("Rates & Taxes", "▦", () => setPanel(panel === "rates" ? null : "rates"))}
            {tb("Guest Profile", "👤", () => guestRef.current?.scrollIntoView({ behavior: "smooth" }))}
            {tb("Change Log", "🕘", () => setPanel(panel === "log" ? null : "log"), { disabled: isNew })}
            {tb("Add/Edit Task", "☰", () => {}, { soon: true })}
            {tb("Credit Cards", "💳", () => setPanel("folio"), { disabled: isNew || !can("folio.view") })}
          </div>
          <div className="tb-caption">Show</div>
        </div>
        <div className="tb-group">
          <div className="tb-row">{tb("Print Guest Forms", "🖨", () => printRegCard(f, r, active, me, shownTotals), { disabled: isNew })}</div>
          <div className="tb-caption">Print</div>
        </div>
      </div>

      <div className="res-tab">{isNew ? (f.walkIn ? "New Walk-in" : "New Reservation") : `${f.lastName}, ${f.firstName}`}
        {!isNew && <span className={`pill ${status === "checked_in" ? "green" : status === "cancelled" ? "red" : status === "no_show" ? "orange" : ""}`}>{status.replace("_", " ")}</span>}
        {dirty && <span className="pill orange">Unsaved changes</span>}
      </div>

      {/* ---------------------------------------------------------------- Summary bar */}
      <div className="res-summary">
        <span>Confirmation #: <b>{r?.confirmationNumber ?? ""}</b></span>
        <span>Folio: <b>{folio.data?.folio.folioNumber ?? "—"}</b></span>
        <span>Credit Card Authorization: <b>{dollars(folio.data?.authorizedCents ?? 0)}</b></span>
        <span>Folio Balance: <b className={folio.data?.balanceCents > 0 ? "text-due" : ""}>{dollars(folio.data?.balanceCents ?? 0)}</b></span>
        <span>Deposit: <b>{folio.data ? (folio.data.deposit.heldCents > 0 ? `${dollars(folio.data.deposit.heldCents)} held` : folio.data.deposit.status.replace(/_/g, " ")) : "—"}</b></span>
        <span>Pay By: <b>{lookups.data.values.find((v) => v.list === "payment_type" && v.code === f.paymentType)?.label ?? ""}</b></span>
      </div>
      <div className="res-summary alt">
        <b>Total Stay</b>
        <span>Room: <b>{shownTotals ? dollars(shownTotals.roomCents) : ""}</b></span>
        <span>Room Tax: <b>{shownTotals ? dollars(shownTotals.taxCents) : ""}</b></span>
        <span>Total Room + Room Tax: <b>{shownTotals ? dollars(shownTotals.totalCents) : ""}</b></span>
        <span>Special Requests/Packages/Fees: <b>$0.00</b></span>
        <span>Special Requests/Packages/Fees Taxes: <b>$0.00</b></span>
        <span>Total Stay Cost: <b>{shownTotals ? dollars(shownTotals.totalCents) : ""}</b></span>
      </div>

      {panel === "rates" && <RatesPanel nights={!isNew && !dirty ? d.nights : null} quote={typeRow} onClose={() => setPanel(null)} />}
      {panel === "log" && d && <LogPanel events={d.events} onClose={() => setPanel(null)} />}
      {panel === "folio" && <FolioPanel data={folio.data} onChanged={() => { folio.reload(); detail.reload(); }} />}

      <fieldset disabled={!editable || busy} className="res-form">
        {/* ---------------------------------------------------------------- Stay */}
        <div className="res-grid stay">
          <L label="Arrival Date"><input type="date" value={f.arrivalDate} min={isNew ? me.businessDate : undefined} disabled={inHouse || (isNew && f.walkIn)}
            onChange={(e) => { const a = e.target.value; setF((p) => p && ({ ...p, arrivalDate: a, departureDate: addDays(a, Math.max(1, nights)) })); }} />
            <small className="date-name">{niceDate(f.arrivalDate)}</small></L>
          <L label="Nights"><input type="number" min={1} max={365} value={nights || ""} className="req"
            onChange={(e) => { const x = Math.max(1, Number(e.target.value) || 1); set("departureDate", addDays(f.arrivalDate, x)); }} /></L>
          <L label="Departure Date"><input type="date" className="req" value={f.departureDate} min={addDays(inHouse ? me.businessDate : f.arrivalDate, inHouse ? 1 : 1)}
            onChange={(e) => set("departureDate", e.target.value)} /><small className="date-name">{validDates ? niceDate(f.departureDate) : "Must be after arrival"}</small></L>
          <L label="Walk In"><input type="checkbox" checked={f.walkIn} disabled={!isNew}
            onChange={(e) => setF((p) => p && ({ ...p, walkIn: e.target.checked, arrivalDate: e.target.checked ? me.businessDate : p.arrivalDate, departureDate: e.target.checked && p.arrivalDate !== me.businessDate ? addDays(me.businessDate, 1) : p.departureDate, sourceCode: e.target.checked ? "WALKIN" : p.sourceCode }))} /></L>
          <L label="Adults"><input type="number" min={1} max={12} value={f.adults} onChange={(e) => set("adults", Number(e.target.value))} /></L>
          <L label="Child Over"><input type="number" min={0} max={12} value={f.children} onChange={(e) => set("children", Number(e.target.value))} /></L>
          <L label="Child Under"><input type="number" min={0} max={12} value={f.childrenUnder} onChange={(e) => set("childrenUnder", Number(e.target.value))} /></L>
          <L label="Group"><select disabled title="Groups come later"><option>—</option></select></L>
        </div>
        <div className="res-grid stay">
          <L label="Next Payment Due Date"><input type="date" value={f.nextPaymentDue} onChange={(e) => set("nextPaymentDue", e.target.value)} /></L>
          <L label="Rate Code" wide>
            <select className="req" value={f.ratePlanId} onChange={(e) => set("ratePlanId", e.target.value)}>
              <option value="">Auto by stay length{typeRow?.ratePlan ? ` → ${typeRow.ratePlan.code} - ${typeRow.ratePlan.name}` : ""}</option>
              {(avail.data?.plans ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.code} - {p.name} ({p.minNights}{p.maxNights ? `–${p.maxNights}` : "+"} nights)</option>)}
            </select>
            {typeRow?.warning && !f.ratePlanId && <small className="warn">{typeRow.warning}</small>}
          </L>
          <L label="Rate">
            <input type="number" min={0} step="0.01" value={f.rateOverride} disabled={!can("rate.override")}
              placeholder={typeRow?.quote ? (typeRow.quote.avgRateCents / 100).toFixed(2) : "0.00"} onChange={(e) => set("rateOverride", e.target.value)}
              title={can("rate.override") ? "Leave empty for the standard rate" : "Only managers can change the rate"} />
            <small className="date-name">{f.rateOverride ? "Custom rate per night" : "Standard rate"}</small>
          </L>
          <L label="Room Type">
            <select className="req" value={f.roomTypeId} disabled={inHouse} onChange={(e) => setF((p) => p && ({ ...p, roomTypeId: e.target.value, roomId: "" }))}>
              <option value="">Room Type</option>
              {(avail.data?.types ?? []).map((t: any) => (
                <option key={t.id} value={t.id} disabled={(t.available <= 0 && t.id !== saved?.roomTypeId) || f.adults + f.children > t.maxOccupancy}>
                  {t.code} · {t.available} left{t.quote ? ` · ${dollars(t.quote.avgRateCents)}` : " · no rate"}{t.restrictions?.length ? " · ⛔ restricted" : ""}
                </option>
              ))}
            </select>
          </L>
          <L label="Room Number">
            <div className="with-btn">
              <select className="req" value={f.roomId} onChange={(e) => set("roomId", e.target.value)}>
                <option value="">{inHouse ? "Current room" : "Room Number"}</option>
                {saved?.roomId && active?.roomNumber && <option value={saved.roomId}>{active.roomNumber} (current)</option>}
                {(rooms.data ?? []).filter((x) => x.id !== saved?.roomId).map((x) => (
                  <option key={x.id} value={x.id} disabled={x.serviceStatus !== "in_service" && (inHouse || f.walkIn)}>
                    {x.number} · {x.serviceStatus !== "in_service" ? "out of order" : x.housekeepingStatus}
                  </option>
                ))}
              </select>
              {f.roomId && !inHouse && <button type="button" className="x-btn" onClick={() => set("roomId", "")} title="Clear">✕</button>}
            </div>
          </L>
        </div>
        {isNew && typeRow?.restrictions?.length > 0 && (
          <div className="form-error" style={{ marginBottom: 10 }}>
            ⛔ {typeRow.restrictions.join(" · ")}
            {can("rate.override") && <label className="check" style={{ marginTop: 6 }}><input type="checkbox" checked={overrideRestrictions} onChange={(e) => setOverrideRestrictions(e.target.checked)} /> Book anyway (manager override)</label>}
          </div>
        )}
        <div className="res-grid stay">
          <div><button type="button" className="btn sm" onClick={autoAssign} disabled={!f.roomTypeId}>Auto Assign</button></div>
          <L label="Private Profile"><input type="checkbox" checked={f.isPrivate} onChange={(e) => set("isPrivate", e.target.checked)} /></L>
        </div>

        {/* ---------------------------------------------------------------- Guest info */}
        <h2 className="res-h" ref={guestRef}>Guest Info {f.guestId && <small className="muted">returning guest</small>}</h2>
        <div className="res-two">
          <div className="res-grid labels">
            <R label="Last Name">
              <div className="with-btn">
                <input className="req" value={f.lastName} placeholder="Last Name" onChange={(e) => set("lastName", e.target.value)} />
                <button type="button" className="dots" title="Find returning guest" onClick={() => setGuestSearch(true)}>•••</button>
                {f.guestId && <button type="button" className="x-btn" title="New guest instead" onClick={() => setF((p) => p && ({ ...p, guestId: null, idLast4: null }))}>✕</button>}
              </div>
            </R>
            {guestSearch && <GuestSearch initial={f.lastName} onPick={pickGuest} onClose={() => setGuestSearch(false)} />}
            <R label="First Name"><input className="req" value={f.firstName} placeholder="First Name" onChange={(e) => set("firstName", e.target.value)} /></R>
            <R label="Address"><textarea value={f.address} placeholder="Address" onChange={(e) => set("address", e.target.value)} /></R>
            <R label="City" inline={<><span>State/Prov</span><input value={f.region} maxLength={50} onChange={(e) => set("region", e.target.value)} /></>}>
              <input value={f.city} placeholder="City" onChange={(e) => set("city", e.target.value)} />
            </R>
            <R label="Postal Code" inline={<><span>Country</span><select value={f.country} onChange={(e) => set("country", e.target.value)}>
              <option value="US">United States</option><option value="CA">Canada</option><option value="MX">Mexico</option><option value="">Other</option></select></>}>
              <input value={f.postalCode} placeholder="Postal Code" onChange={(e) => set("postalCode", e.target.value)} />
            </R>
            <R label="Telephone" inline={<><span>Email</span><input type="email" value={f.email} placeholder="Email" onChange={(e) => set("email", e.target.value)} /></>}>
              <div className="with-btn"><input type="tel" value={f.phone} placeholder="Telephone" onChange={(e) => set("phone", e.target.value)} />
                <select className="narrow" value={f.phoneType} onChange={(e) => set("phoneType", e.target.value)}>{options("phone_type", f.phoneType)}</select></div>
            </R>
            <R label="VIP Code" inline={<><label className="chk"><input type="checkbox" checked={f.emailOptOut} onChange={(e) => set("emailOptOut", e.target.checked)} /> Opt Out</label>
              <select value={f.optOutReason} disabled={!f.emailOptOut} onChange={(e) => set("optOutReason", e.target.value)}>{options("opt_out_reason", f.optOutReason)}</select></>}>
              <select value={f.vipCode} onChange={(e) => set("vipCode", e.target.value)}>{options("vip", f.vipCode)}</select>
            </R>
            <R label="">
              <div className="chk-row">
                <label className="chk"><input type="checkbox" checked={f.communicationOptIn} onChange={(e) => set("communicationOptIn", e.target.checked)} /> Communication Opt-In</label>
                <label className="chk"><input type="checkbox" checked={f.doNotShare} onChange={(e) => set("doNotShare", e.target.checked)} /> Do Not Share</label>
              </div>
            </R>
          </div>
          <div className="res-grid labels">
            <R label="Res Source" inline={<><span>Market</span><select value={f.marketCode} onChange={(e) => set("marketCode", e.target.value)}>{options("market", f.marketCode)}</select></>}>
              <select value={f.sourceCode} onChange={(e) => set("sourceCode", e.target.value)}>{options("source", f.sourceCode)}</select>
            </R>
            <R label="Packages"><input disabled placeholder="Coming with Folios" /></R>
            <R label="Special Requests"><input value={f.specialRequests} placeholder="e.g. ground floor, extra towels" onChange={(e) => set("specialRequests", e.target.value)} /></R>
            <R label="ID Number">
              <div className="with-btn">
                <select className="narrow wide-ish" value={f.idType} onChange={(e) => set("idType", e.target.value)}>{options("id_type", f.idType)}</select>
                <input value={f.idNumber} placeholder={f.idLast4 ? `On file: ••••${f.idLast4}` : "ID Number"} onChange={(e) => set("idNumber", e.target.value)}
                  title="Only the last 4 characters are stored" autoComplete="off" />
              </div>
            </R>
            <R label="Guest has no Vehicle" inline={<><span>License Plate #</span><input value={f.licensePlate} disabled={f.hasNoVehicle} placeholder="License" onChange={(e) => set("licensePlate", e.target.value.toUpperCase())} />
              <span>Auto State/Prov</span><input className="tiny" value={f.plateRegion} disabled={f.hasNoVehicle} placeholder="St" maxLength={10} onChange={(e) => set("plateRegion", e.target.value.toUpperCase())} /></>}>
              <input type="checkbox" checked={f.hasNoVehicle} onChange={(e) => set("hasNoVehicle", e.target.checked)} />
            </R>
            <R label="Auto Description"><input value={f.vehicleDescription} disabled={f.hasNoVehicle} placeholder="Auto Description" onChange={(e) => set("vehicleDescription", e.target.value)} /></R>
            <R label="ETA"><input type="time" value={f.eta} onChange={(e) => set("eta", e.target.value)} /></R>
          </div>
        </div>
        <div className="res-grid labels">
          <R label="Reservation Comments"><textarea rows={3} value={f.comments} placeholder="Comments (staff only)" onChange={(e) => set("comments", e.target.value)} /></R>
        </div>

        {/* ---------------------------------------------------------------- Billing */}
        <h2 className="res-h">Billing</h2>
        <div className="res-grid labels">
          <R label="Hold Type" inline={<><span>Payment Type</span><select value={f.paymentType} onChange={(e) => set("paymentType", e.target.value)}>{options("payment_type", f.paymentType)}</select></>}>
            <select className="req" value={f.guaranteeType} onChange={(e) => set("guaranteeType", e.target.value)}>{options("hold_type", f.guaranteeType)}</select>
          </R>
          <R label="Billing Reference" inline={<label className="chk"><input type="checkbox" checked={f.saveDefaultPayment} onChange={(e) => set("saveDefaultPayment", e.target.checked)} /> Save as Default Payment Type on Guest Profile</label>}>
            <input value={f.billingReference} placeholder="Billing Reference #" onChange={(e) => set("billingReference", e.target.value)} />
          </R>
        </div>

        {/* ---------------------------------------------------------------- Profiles */}
        <h2 className="res-h">Profiles</h2>
        <div className="res-grid labels">
          <R label="Travel Agent" inline={<><span>Booker</span><input value={f.booker} placeholder="Booker" onChange={(e) => set("booker", e.target.value)} /></>}>
            <input value={f.travelAgent} placeholder="Travel Agent" onChange={(e) => set("travelAgent", e.target.value)} />
          </R>
          <R label="Corporate Profile"><input value={f.corporateName} placeholder="Company name" onChange={(e) => set("corporateName", e.target.value)} /></R>
        </div>

        {/* ---------------------------------------------------------------- Other names */}
        <h2 className="res-h">Other Names - Guests</h2>
        <div className="other-names">
          {f.otherNames.map((o, i) => (
            <div key={i} className="with-btn">
              <input placeholder="First name" value={o.firstName} onChange={(e) => set("otherNames", f.otherNames.map((x, j) => (j === i ? { ...x, firstName: e.target.value } : x)))} />
              <input placeholder="Last name" value={o.lastName} onChange={(e) => set("otherNames", f.otherNames.map((x, j) => (j === i ? { ...x, lastName: e.target.value } : x)))} />
              <button type="button" className="x-btn" onClick={() => set("otherNames", f.otherNames.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <button type="button" className="btn sm" onClick={() => set("otherNames", [...f.otherNames, { firstName: "", lastName: f.lastName }])}>＋ Add name</button>
        </div>
      </fieldset>
      {!editable && !isNew && <p className="muted" style={{ padding: "0 4px" }}>This reservation is {status.replace("_", " ")}, so it can't be changed. Use Staff Notes to add a note.</p>}
    </div>
  );
}

// ---------------------------------------------------------------- Layout helpers
function L({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return <label className={`res-field ${wide ? "wide" : ""}`}><span className="res-label">{label}</span>{children}</label>;
}
function R({ label, children, inline }: { label: string; children: ReactNode; inline?: ReactNode }) {
  return (
    <div className="res-row">
      <span className="res-label right">{label}</span>
      <div className="res-row-main">{children}</div>
      {inline && <div className="res-row-inline">{inline}</div>}
    </div>
  );
}

function GuestSearch({ initial, onPick, onClose }: { initial: string; onPick: (g: any) => void; onClose: () => void }) {
  const [q, setQ] = useState(initial);
  const results = useLoad<any[]>(q.trim().length >= 2 ? `/guests?q=${encodeURIComponent(q.trim())}` : null);
  return (
    <div className="guest-pop">
      <div className="with-btn"><input autoFocus value={q} placeholder="Name, phone or email" onChange={(e) => setQ(e.target.value)} /><button type="button" className="x-btn" onClick={onClose}>✕</button></div>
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

/** Registration card for the guest to sign. */
function printRegCard(f: Form, r: any, active: any, me: any, totals: any) {
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) return;
  const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  w.document.write(`<!doctype html><title>Registration ${esc(r?.confirmationNumber)}</title>
<style>body{font:14px Arial;margin:32px;color:#111}h1{font-size:20px;margin:0}table{width:100%;border-collapse:collapse;margin:16px 0}td{border:1px solid #999;padding:8px;vertical-align:top}td b{display:block;font-size:11px;color:#555;text-transform:uppercase}.sig{margin-top:40px;border-top:1px solid #000;width:60%;padding-top:4px}</style>
<h1>${esc(me.property.name)}</h1><p>Guest Registration · Confirmation ${esc(r?.confirmationNumber)}</p>
<table><tr><td><b>Guest</b>${esc(f.lastName)}, ${esc(f.firstName)}</td><td><b>Phone</b>${esc(f.phone)}</td><td><b>Email</b>${esc(f.email)}</td></tr>
<tr><td colspan="3"><b>Address</b>${esc(f.address)} ${esc(f.city)} ${esc(f.region)} ${esc(f.postalCode)}</td></tr>
<tr><td><b>Arrival</b>${esc(f.arrivalDate)}</td><td><b>Departure</b>${esc(f.departureDate)}</td><td><b>Room</b>${esc(active?.roomNumber)} ${esc(active?.roomTypeCode)}</td></tr>
<tr><td><b>Guests</b>${f.adults} adults, ${f.children + f.childrenUnder} children</td><td><b>Vehicle</b>${f.hasNoVehicle ? "None" : `${esc(f.licensePlate)} ${esc(f.plateRegion)} ${esc(f.vehicleDescription)}`}</td><td><b>Estimated total</b>${totals ? esc(dollars(totals.totalCents)) : ""}</td></tr>
${f.otherNames.length ? `<tr><td colspan="3"><b>Other guests</b>${f.otherNames.map((o) => `${esc(o.firstName)} ${esc(o.lastName)}`).join(", ")}</td></tr>` : ""}</table>
<p>I agree to pay all charges incurred during my stay. Check-out time is subject to hotel policy.</p>
<div class="sig">Guest signature</div><script>window.print()</script>`);
  w.document.close();
}
