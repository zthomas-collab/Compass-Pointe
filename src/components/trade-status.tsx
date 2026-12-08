import type { ListingStatus, ProposalStatus } from "@/server/modules/trading-post";

export const LISTING_STATUS_LABELS: Record<ListingStatus, { label: string; tone: string; icon: string }> = {
  AVAILABLE: { label: "Available", tone: "tone-ok", icon: "●" },
  PAUSED: { label: "Paused (hidden)", tone: "tone-warn", icon: "‖" },
  PENDING_TRADE: { label: "Pending trade", tone: "tone-warn", icon: "⏳" },
  COMPLETED: { label: "Completed", tone: "tone-brand", icon: "✓" },
  CLOSED: { label: "Closed", tone: "tone-muted", icon: "✕" },
};

export const PROPOSAL_STATUS_LABELS: Record<ProposalStatus, { label: string; tone: string; icon: string }> = {
  PENDING: { label: "Waiting for a decision", tone: "tone-warn", icon: "⏳" },
  ACCEPTED: { label: "Accepted", tone: "tone-ok", icon: "●" },
  DECLINED: { label: "Declined", tone: "tone-bad", icon: "✕" },
  WITHDRAWN: { label: "Withdrawn", tone: "tone-muted", icon: "↩" },
  CANCELED: { label: "Canceled", tone: "tone-bad", icon: "✕" },
  COMPLETED: { label: "Completed", tone: "tone-brand", icon: "✓" },
};

export const CATEGORY_LABELS: Record<string, string> = {
  OFFICE_EQUIPMENT: "Office equipment",
  EVENT_SUPPLIES: "Event supplies",
  FOOD_GOODS: "Food and goods",
  VOLUNTEER_HOURS: "Volunteer hours",
  STORAGE_SPACE: "Storage space",
  BUILDING_SUPPLIES: "Building supplies",
  VEHICLES_TRANSPORT: "Vehicles and transport",
  OTHER: "Other",
};

export const CONDITION_LABELS: Record<string, string> = {
  NEW: "New",
  LIKE_NEW: "Like new",
  GOOD: "Good",
  FAIR: "Fair",
  FOR_PARTS: "For parts or repair",
  NOT_APPLICABLE: "Not applicable",
};

export const EXCHANGE_LABELS: Record<string, string> = {
  TRADE: "Trade",
  FREE: "Free",
  OPEN_TO_OFFERS: "Open to offers",
};

/** Listing status: icon + text + color, never color alone. */
export function ListingStatusBadge({ status }: { status: ListingStatus }) {
  const l = LISTING_STATUS_LABELS[status];
  return (
    <span className={`badge ${l.tone}`}>
      <span aria-hidden="true">{l.icon}</span> {l.label}
    </span>
  );
}

/** Request status: icon + text + color, never color alone. */
export function ProposalStatusBadge({ status }: { status: ProposalStatus }) {
  const l = PROPOSAL_STATUS_LABELS[status];
  return (
    <span className={`badge ${l.tone}`}>
      <span aria-hidden="true">{l.icon}</span> {l.label}
    </span>
  );
}

export function quantityText(quantity: number, unit: string | null): string {
  return unit ? `${quantity} ${unit}` : String(quantity);
}
