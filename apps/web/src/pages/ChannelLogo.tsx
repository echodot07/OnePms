/**
 * Logo badge for each place the hotel sells: the site's own mark (Simple
 * Icons, public domain) in white on its brand color; our own channels get
 * a plain icon.
 */
import type { ComponentType } from "react";
import { siBookingdotcom, siExpedia, siGoogle, siHotelsdotcom, siAirbnb, siTripadvisor } from "simple-icons";
import { Globe, Plane, Store } from "lucide-react";

type Brand = { path: string; hex: string; title: string };
const BRANDS: Record<string, Brand> = {
  expedia: siExpedia, booking_com: siBookingdotcom, google: siGoogle,
  hotels_com: siHotelsdotcom, airbnb: siAirbnb, tripadvisor: siTripadvisor,
};
const OWN: Record<string, { ico: ComponentType<{ size?: number; strokeWidth?: number }>; title: string }> = {
  shr_brand: { ico: Globe, title: "Brand website & call center" },
  web: { ico: Globe, title: "Hotel website" },
  gds: { ico: Plane, title: "GDS (travel agents)" },
};

export function ChannelLogo({ code, size = 40 }: { code: string; size?: number }) {
  const b = BRANDS[code];
  const inner = Math.round(size * 0.55);
  if (b) {
    return (
      <span className="ch-logo" style={{ width: size, height: size, background: `#${b.hex}` }} title={b.title} aria-label={b.title} role="img">
        <svg viewBox="0 0 24 24" width={inner} height={inner} fill="#fff" aria-hidden="true"><path d={b.path} /></svg>
      </span>
    );
  }
  const o = OWN[code] ?? { ico: Store, title: code };
  return (
    <span className="ch-logo own" style={{ width: size, height: size }} title={o.title} aria-label={o.title} role="img">
      <o.ico size={inner} strokeWidth={1.8} />
    </span>
  );
}
