import { STATUS_KEY, type StatusKind } from "@/lib/domain";

/*
 * Pieces shared by the map (ResourceMap), its site panel (SiteDetail) and its key (MapLegend). Client-safe: no server
 * imports.
 */

/**
 * Map-marker status badge colors (semantic, reserved for resource status). Same hues as the --status-*-solid tokens in
 * globals.css so pins and list badges match. Text color keeps >= 4.5:1.
 */
export const STATUS_FILL: Record<StatusKind, { fill: string; text: string }> = {
  available: { fill: "#17734F", text: "#FFFFFF" },
  limited: { fill: "#E0A526", text: "#16202E" },
  depleted: { fill: "#B3283B", text: "#FFFFFF" },
  closed: { fill: "#8C4A55", text: "#FFFFFF" },
  unknown: { fill: "#D5DBE3", text: "#16202E" },
  unconfirmed: { fill: "#D5DBE3", text: "#16202E" },
};
export const BRAND_NAVY = "#1B3A5C";
export const CHARCOAL = "#16202E";
/** Outline for restricted (signed-in only) pins: the same crimson as the "Restricted" list badge. */
export const RESTRICTED = "#9A1D2E";
export const statusMatch = (key: "fill" | "text") =>
  ["match", ["get", "status"], ...STATUS_KEY.flatMap((k) => [k.kind, STATUS_FILL[k.kind][key]]), STATUS_FILL.unconfirmed[key]] as unknown as string;

export function fmtTime(iso: string | null) {
  if (!iso) return "never";
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
