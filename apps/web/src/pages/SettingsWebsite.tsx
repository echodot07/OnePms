/**
 * Settings → Website & booking engine: the hotel's public page at /h/<address>,
 * its photos and room descriptions, and the rules for booking online.
 */
import { useState } from "react";
import { Copy, ExternalLink, ImagePlus, Trash2 } from "lucide-react";
import { api } from "../api";
import { Field, Loading, Switch, useDialog, useLoad, useToast } from "../ui";

const fileToBase64 = (f: File) => new Promise<string>((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(",")[1] ?? "");
  r.onerror = () => fail(new Error("Couldn't read the file"));
  r.readAsDataURL(f);
});

export function WebsiteTab() {
  const { data, error, reload } = useLoad<any>("/website");
  const toast = useToast();
  const dialog = useDialog();
  const [f, setF] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return <Loading error={error} />;
  const site = data.site;
  const v = f ?? { ...site, amenitiesText: (site.amenities ?? []).join("\n"), headline: site.headline ?? "", about: site.about ?? "", phone: site.phone ?? "", email: site.email ?? "", address: site.address ?? "", policies: site.policies ?? "" };
  const set = (k: string, val: unknown) => setF({ ...v, [k]: val });
  const url = `${location.origin}/h/${site.slug}`;
  const img = (id: string) => `/api/public/hotels/${site.slug}/images/${id}`;
  const rt = (id: string) => v.roomTypes?.[id] ?? {};
  const setRt = (id: string, patch: object) => set("roomTypes", { ...v.roomTypes, [id]: { ...rt(id), ...patch } });

  const save = async () => {
    setBusy(true);
    try {
      await api("PUT", "/website", {
        slug: v.slug, published: v.published, headline: v.headline || null, about: v.about || null, phone: v.phone || null, email: v.email || null, address: v.address || null,
        amenities: v.amenitiesText.split(/\r?\n|,/).map((x: string) => x.trim()).filter(Boolean).slice(0, 40), policies: v.policies || null,
        accentColor: v.accentColor, heroImageId: v.heroImageId || null, roomTypes: v.roomTypes ?? {},
        bookingEnabled: v.bookingEnabled, cardRequired: v.cardRequired, ratePlanIds: v.ratePlanIds ?? [], minLeadDays: Number(v.minLeadDays) || 0, maxNights: Number(v.maxNights) || 30, maxAdults: Number(v.maxAdults) || 4,
      });
      toast("Website saved"); setF(null); reload();
    } catch (e: any) { toast(e.message, "error"); } finally { setBusy(false); }
  };
  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    for (const file of Array.from(files)) {
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { toast(`${file.name}: use a JPEG, PNG or WebP photo`, "error"); continue; }
      if (file.size > 3 * 1024 * 1024) { toast(`${file.name} is over 3 MB. Make it smaller first.`, "error"); continue; }
      try { await api("POST", "/website/images", { contentType: file.type, dataBase64: await fileToBase64(file), caption: null }); }
      catch (e: any) { toast(`${file.name}: ${e.message}`, "error"); }
    }
    toast("Photos uploaded"); reload();
  };
  const photoSelect = (value: string | null | undefined, onChange: (id: string | null) => void, label: string) => (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)} aria-label={label}>
      <option value="">No photo</option>
      {data.images.map((p: any, i: number) => <option key={p.id} value={p.id}>Photo {i + 1}{p.caption ? ` · ${p.caption}` : ""}</option>)}
    </select>
  );

  return (
    <>
      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Your hotel's page</h2><span>Guests see your hotel and book direct, with no commission.</span></div>
          <Switch on={!!v.published} onChange={(on) => set("published", on)} label="Published" />
        </div>
        <div className="form-section">
          <div className="info-box" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <b>{site.published ? "Live at" : "Not published yet. It will be at"}</b> <span className="mono">{url}</span>
            <button className="btn sm" onClick={() => navigator.clipboard?.writeText(url).then(() => toast("Link copied"), () => toast("Copy it by hand", "error"))}><Copy size={14} /> Copy</button>
            {site.published && <a className="btn sm" href={url} target="_blank" rel="noopener"><ExternalLink size={14} /> Open</a>}
          </div>
          <p className="hint">Put this link on your Google Business profile, social pages and your own website's "Book now" button.</p>
          <div className="form-grid">
            <Field label="Web address" hint={`${location.host}/h/…`}><input value={v.slug} onChange={(e) => set("slug", e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))} /></Field>
            <Field label="Brand color"><input type="color" value={v.accentColor} onChange={(e) => set("accentColor", e.target.value)} style={{ padding: 4 }} /></Field>
            <Field label="Phone"><input value={v.phone} onChange={(e) => set("phone", e.target.value)} /></Field>
            <Field label="Email"><input type="email" value={v.email} onChange={(e) => set("email", e.target.value)} /></Field>
            <Field label="Headline" wide><input value={v.headline} maxLength={120} onChange={(e) => set("headline", e.target.value)} placeholder="Comfortable rooms near the airport, free breakfast" /></Field>
            <Field label="Address" wide><input value={v.address} onChange={(e) => set("address", e.target.value)} /></Field>
            <Field label="About the hotel" wide><textarea rows={4} value={v.about} onChange={(e) => set("about", e.target.value)} /></Field>
            <Field label="Amenities (one per line)" wide><textarea rows={4} value={v.amenitiesText} onChange={(e) => set("amenitiesText", e.target.value)} placeholder={"Free Wi-Fi\nFree parking\nPool"} /></Field>
            <Field label="Policies" wide hint="Cancellation, deposits, pets, smoking…"><textarea rows={4} value={v.policies} onChange={(e) => set("policies", e.target.value)} /></Field>
            <Field label="Big top photo">{photoSelect(v.heroImageId, (id) => set("heroImageId", id), "Big top photo")}</Field>
          </div>
        </div>
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Photos ({data.images.length}/30)</h2><span>JPEG, PNG or WebP, up to 3 MB each.</span></div>
          <label className="btn sm primary" style={{ cursor: "pointer" }}><ImagePlus size={14} /> Upload photos<input type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={(e) => { upload(e.target.files); e.target.value = ""; }} /></label>
        </div>
        {!data.images.length ? <div className="empty-note">No photos yet. Hotels with photos get more bookings.</div> : (
          <div className="photo-grid">{data.images.map((p: any, i: number) => (
            <figure key={p.id}>
              <img src={img(p.id)} alt={p.caption ?? `Photo ${i + 1}`} loading="lazy" />
              <figcaption>
                <input className="search-sm" defaultValue={p.caption ?? ""} placeholder={`Photo ${i + 1} caption`} onBlur={(e) => e.target.value !== (p.caption ?? "") && api("PATCH", `/website/images/${p.id}`, { caption: e.target.value || null }).then(reload)} />
                <span className="action-row">
                  <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={p.inGallery} onChange={(e) => api("PATCH", `/website/images/${p.id}`, { inGallery: e.target.checked }).then(reload)} /> Gallery</label>
                  <button className="btn sm danger-ghost" aria-label="Delete photo" onClick={async () => { if (await dialog.confirm({ title: "Delete this photo?", message: "It's removed from your page.", ok: "Delete", danger: true })) { await api("DELETE", `/website/images/${p.id}`); reload(); } }}><Trash2 size={14} /></button>
                </span>
              </figcaption>
            </figure>
          ))}</div>
        )}
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Rooms on your page</h2><span>A description and photo for each room type.</span></div></div>
        <div className="table-wrap"><table className="data-table compact">
          <thead><tr><th>Room type</th><th>Description</th><th>Photo</th><th>Show</th></tr></thead>
          <tbody>{data.roomTypes.map((t: any) => (
            <tr key={t.id}>
              <td><b>{t.code}</b><small className="muted" style={{ display: "block" }}>{t.name} · up to {t.maxOccupancy}</small></td>
              <td style={{ minWidth: 260 }}><textarea rows={2} className="cell-input" value={rt(t.id).description ?? ""} onChange={(e) => setRt(t.id, { description: e.target.value })} placeholder="2 queen beds, microwave, fridge" /></td>
              <td>{photoSelect(rt(t.id).imageId, (id) => setRt(t.id, { imageId: id }), `${t.code} photo`)}</td>
              <td><input type="checkbox" checked={!rt(t.id).hidden} onChange={(e) => setRt(t.id, { hidden: !e.target.checked })} aria-label={`Show ${t.code}`} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-head"><div><h2>Booking engine</h2><span>Rooms and prices come live from your rates and availability.</span></div>
          <Switch on={!!v.bookingEnabled} onChange={(on) => set("bookingEnabled", on)} label="Online booking" />
        </div>
        <div className="form-section">
          <label className="check"><input type="checkbox" checked={!!v.cardRequired} onChange={(e) => set("cardRequired", e.target.checked)} /> Guest must give a card to book (saved with Shift4)</label>
          {v.cardRequired && !data.cardReady && <div className="form-error" style={{ marginTop: 8 }}>Add your Shift4 sandbox public key (pk_test_…) in <a href="#/settings/shift4">Shift4 → Sandbox</a> first. Until then, guests see "call the hotel".</div>}
          {v.cardRequired && data.cardReady && <p className="hint">Cards are saved in your Shift4 <b>sandbox</b> (test mode) until Shift4 certifies OnePMS. Saved cards show in Shift4 → Transactions.</p>}
          <div className="form-grid" style={{ marginTop: 12 }}>
            <Field label="Book at least (days ahead)"><input type="number" min={0} max={60} value={v.minLeadDays} onChange={(e) => set("minLeadDays", e.target.value)} /></Field>
            <Field label="Longest stay (nights)"><input type="number" min={1} max={60} value={v.maxNights} onChange={(e) => set("maxNights", e.target.value)} /></Field>
            <Field label="Most adults per room"><input type="number" min={1} max={12} value={v.maxAdults} onChange={(e) => set("maxAdults", e.target.value)} /></Field>
          </div>
          <h3>Rate codes sold online</h3>
          <p className="hint" style={{ marginTop: 0 }}>None ticked = BAR only. Guests get the cheapest ticked rate that fits their stay.</p>
          <div className="checklist-grid">{data.ratePlans.map((r: any) => (
            <label key={r.id} className="check"><input type="checkbox" checked={(v.ratePlanIds ?? []).includes(r.id)} onChange={(e) => set("ratePlanIds", e.target.checked ? [...(v.ratePlanIds ?? []), r.id] : (v.ratePlanIds ?? []).filter((x: string) => x !== r.id))} /> {r.code} <small className="muted">{r.name}</small></label>
          ))}</div>
        </div>
      </div>

      <div className="action-row sticky-save">
        <button className="btn primary" disabled={!f || busy} onClick={save}>{busy ? "Saving…" : "Save website"}</button>
        {f && <button className="btn" onClick={() => setF(null)}>Undo changes</button>}
      </div>
    </>
  );
}
