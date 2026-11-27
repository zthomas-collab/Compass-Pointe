import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CAPABILITY_CATEGORY_LABELS,
  COUNTY_TAXONOMY,
  DISASTER_EVENT_LABELS,
  HELP_CATEGORY_LABELS,
  OFFER_CATEGORY_LABELS,
  ORGANIZATION_TYPE_LABELS,
  RESOURCE_CATEGORY_LABELS,
  normalizeCounty,
  type CapabilityCategory,
  type DisasterEventType,
  type HelpCategory,
} from "@/config/crisisCompassTaxonomy";
import { ORG_TYPES, type OrgType } from "@/lib/domain";
import { HAZARD_TYPES } from "@/lib/events";
import { OFFER_TYPES, type OfferType } from "@/lib/offers";

export const OUTBOUND_EVENT_TYPES = [
  "organization.registered",
  "organization.approved",
  "volunteer.signup",
  "volunteer.shift_signup",
  "donation.offer",
  "event.registration",
  "help_request.submitted",
] as const;
export type OutboundEventType = (typeof OUTBOUND_EVENT_TYPES)[number];

export interface OutboundEnvelope<TType extends OutboundEventType, TData> {
  eventId: string;
  eventType: TType;
  occurredAt: string;
  schemaVersion: 1;
  data: TData;
}

export interface EventMetadata {
  eventId?: string;
  occurredAt?: Date | string;
}

const metadataSchema = z.object({
  eventId: z.string().uuid().optional(),
  occurredAt: z.union([z.date(), z.string().datetime({ offset: true })]).optional(),
}).strict();

function envelope<TType extends OutboundEventType, TData>(eventType: TType, data: TData, rawMetadata: EventMetadata = {}): OutboundEnvelope<TType, TData> {
  const metadata = metadataSchema.parse(rawMetadata);
  const occurredAt = metadata.occurredAt ?? new Date();
  return {
    eventId: metadata.eventId ?? randomUUID(),
    eventType,
    occurredAt: (occurredAt instanceof Date ? occurredAt : new Date(occurredAt)).toISOString(),
    schemaVersion: 1,
    data,
  };
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

const COUNTY_INPUT = z.object({
  state: z.enum(["NC", "SC"]),
  name: z.string().min(1).max(100).optional(),
  fips: z.string().regex(/^\d{5}$/).optional(),
}).strict();

export function serializeCounty(input: z.input<typeof COUNTY_INPUT>) {
  const county = normalizeCounty(COUNTY_INPUT.parse(input));
  return { county: county.externalName, state: county.state, fips: county.fips } as const;
}

function labelFor<T extends string>(dictionary: Readonly<Record<T, string>>, code: T): string {
  const label = dictionary[code];
  if (!label) throw new Error(`Unknown Crisis Compass taxonomy code: ${code}`);
  return label;
}

const capabilityCodes = Object.keys(CAPABILITY_CATEGORY_LABELS) as [CapabilityCategory, ...CapabilityCategory[]];
const helpCodes = Object.keys(HELP_CATEGORY_LABELS) as [HelpCategory, ...HelpCategory[]];
const hazardCodes = [...HAZARD_TYPES] as [DisasterEventType, ...DisasterEventType[]];
const orgCodes = [...ORG_TYPES] as [OrgType, ...OrgType[]];
const offerCodes = [...OFFER_TYPES] as [OfferType, ...OfferType[]];

export const GHL_TAXONOMY_MAPPINGS = Object.freeze({
  capabilities: CAPABILITY_CATEGORY_LABELS,
  resources: RESOURCE_CATEGORY_LABELS,
  helpCategories: HELP_CATEGORY_LABELS,
  offers: OFFER_CATEGORY_LABELS,
  disasterEvents: DISASTER_EVENT_LABELS,
  organizationTypes: ORGANIZATION_TYPE_LABELS,
  counties: COUNTY_TAXONOMY,
});

const email = z.string().trim().toLowerCase().email().max(254);
const phone = z.string().trim().max(40).optional().nullable();
const optionalString = (max: number) => z.string().trim().max(max).optional().nullable();

export interface OrganizationPayloadSource {
  organizationId: string;
  displayName: string;
  legalName: string;
  organizationType: OrgType;
  contactName: string;
  contactEmail: string;
  contactPhone?: string | null;
  publicEmail?: string | null;
  publicPhone?: string | null;
  website?: string | null;
  description?: string | null;
  capabilityCategories: CapabilityCategory[];
  countiesServed: Array<{ state: "NC" | "SC"; name?: string; fips?: string }>;
}

const organizationSchema = z.object({
  organizationId: z.string().uuid(),
  displayName: z.string().trim().min(1).max(120),
  legalName: z.string().trim().min(1).max(200),
  organizationType: z.enum(orgCodes),
  contactName: z.string().trim().min(1).max(120),
  contactEmail: email,
  contactPhone: phone,
  publicEmail: email.optional().nullable(),
  publicPhone: phone,
  website: z.string().trim().url().max(300).optional().nullable(),
  description: optionalString(2000),
  capabilityCategories: z.array(z.enum(capabilityCodes)).max(capabilityCodes.length),
  countiesServed: z.array(COUNTY_INPUT).max(146),
}).strict();

export interface OrganizationPayloadData {
  organizationId: string;
  displayName: string;
  legalName: string;
  organizationType: string;
  contact: { name: string; email: string; phone: string | null };
  publicContact: { email: string | null; phone: string | null };
  website: string | null;
  description: string | null;
  capabilityCategories: string[];
  countiesServed: Array<{ county: string; state: "NC" | "SC"; fips: string }>;
  verified: boolean;
}

function organizationData(raw: OrganizationPayloadSource, verified: boolean): OrganizationPayloadData {
  const input = organizationSchema.parse(raw);
  return {
    organizationId: input.organizationId,
    displayName: input.displayName,
    legalName: input.legalName,
    organizationType: labelFor(ORGANIZATION_TYPE_LABELS, input.organizationType),
    contact: { name: input.contactName, email: input.contactEmail, phone: input.contactPhone ?? null },
    publicContact: { email: input.publicEmail ?? null, phone: input.publicPhone ?? null },
    website: input.website ?? null,
    description: input.description ?? null,
    capabilityCategories: [...new Set(input.capabilityCategories)].map((code) => labelFor(CAPABILITY_CATEGORY_LABELS, code)),
    countiesServed: input.countiesServed.map((county) => serializeCounty(county)),
    verified,
  };
}

export function serializeOrganizationRegistered(input: OrganizationPayloadSource, metadata?: EventMetadata) {
  return envelope("organization.registered", organizationData(input, false), metadata);
}

export function serializeOrganizationApproved(input: OrganizationPayloadSource, metadata?: EventMetadata) {
  return envelope("organization.approved", organizationData(input, true), metadata);
}

export interface VolunteerSignupSource {
  volunteerName: string;
  email: string;
  phone?: string | null;
  organizationId?: string | null;
  organizationName?: string | null;
}

const volunteerSchema = z.object({
  volunteerName: z.string().trim().min(1).max(120),
  email,
  phone,
  organizationId: z.string().uuid().optional().nullable(),
  organizationName: optionalString(120),
}).strict();

export function serializeVolunteerSignup(raw: VolunteerSignupSource, metadata?: EventMetadata) {
  const input = volunteerSchema.parse(raw);
  return envelope("volunteer.signup", {
    volunteerName: input.volunteerName,
    email: input.email,
    phone: input.phone ?? null,
    organizationId: input.organizationId ?? null,
    organizationName: input.organizationName ?? null,
  }, metadata);
}

export interface VolunteerShiftSignupSource extends VolunteerSignupSource {
  projectId: string;
  projectName: string;
  shiftId: string;
  shiftName: string;
  startsAt: Date | string;
  endsAt?: Date | string | null;
}

const dateValue = z.union([z.date(), z.string().datetime({ offset: true })]);
const volunteerShiftSchema = volunteerSchema.extend({
  projectId: z.string().uuid(),
  projectName: z.string().trim().min(1).max(160),
  shiftId: z.string().uuid(),
  shiftName: z.string().trim().min(1).max(160),
  startsAt: dateValue,
  endsAt: dateValue.optional().nullable(),
}).strict();

export function serializeVolunteerShiftSignup(raw: VolunteerShiftSignupSource, metadata?: EventMetadata) {
  const input = volunteerShiftSchema.parse(raw);
  return envelope("volunteer.shift_signup", {
    volunteerName: input.volunteerName,
    email: input.email,
    phone: input.phone ?? null,
    organizationId: input.organizationId ?? null,
    organizationName: input.organizationName ?? null,
    projectId: input.projectId,
    projectName: input.projectName,
    shiftId: input.shiftId,
    shiftName: input.shiftName,
    startsAt: isoString(input.startsAt),
    endsAt: input.endsAt ? isoString(input.endsAt) : null,
  }, metadata);
}

export interface DonationOfferSource {
  offerId: string;
  contributorName: string;
  organizationName?: string | null;
  email: string;
  phone?: string | null;
  zip: string;
  county?: { state: "NC" | "SC"; name?: string; fips?: string } | null;
  contributionType: OfferType;
  quantity?: number | null;
  unit?: string | null;
  description: string;
  availableFrom?: string | null;
  availableUntil?: string | null;
  deliveryNotes?: string | null;
  preferredProject?: string | null;
  organizationId?: string | null;
}

const donationSchema = z.object({
  offerId: z.string().uuid(),
  contributorName: z.string().trim().min(1).max(120),
  organizationName: optionalString(160),
  email,
  phone,
  zip: z.string().regex(/^\d{5}$/),
  county: COUNTY_INPUT.optional().nullable(),
  contributionType: z.enum(offerCodes),
  quantity: z.number().positive().finite().optional().nullable(),
  unit: optionalString(40),
  description: z.string().trim().min(1).max(2000),
  availableFrom: z.string().date().optional().nullable(),
  availableUntil: z.string().date().optional().nullable(),
  deliveryNotes: optionalString(1000),
  preferredProject: optionalString(140),
  organizationId: z.string().uuid().optional().nullable(),
}).strict();

export function serializeDonationOffer(raw: DonationOfferSource, metadata?: EventMetadata) {
  const input = donationSchema.parse(raw);
  return envelope("donation.offer", {
    offerId: input.offerId,
    contributorName: input.contributorName,
    organizationName: input.organizationName ?? null,
    email: input.email,
    phone: input.phone ?? null,
    zip: input.zip,
    county: input.county ? serializeCounty(input.county) : null,
    contributionType: labelFor(OFFER_CATEGORY_LABELS, input.contributionType),
    quantity: input.quantity ?? null,
    unit: input.unit ?? null,
    description: input.description,
    availableFrom: input.availableFrom ?? null,
    availableUntil: input.availableUntil ?? null,
    deliveryNotes: input.deliveryNotes ?? null,
    preferredProject: input.preferredProject ?? null,
    organizationId: input.organizationId ?? null,
  }, metadata);
}

export interface EventRegistrationSource {
  eventId: string;
  eventName: string;
  eventType: DisasterEventType;
  attendeeName: string;
  email: string;
  phone?: string | null;
  county?: { state: "NC" | "SC"; name?: string; fips?: string } | null;
  startsAt?: Date | string | null;
}

const eventRegistrationSchema = z.object({
  eventId: z.string().uuid(),
  eventName: z.string().trim().min(1).max(120),
  eventType: z.enum(hazardCodes),
  attendeeName: z.string().trim().min(1).max(120),
  email,
  phone,
  county: COUNTY_INPUT.optional().nullable(),
  startsAt: dateValue.optional().nullable(),
}).strict();

export function serializeEventRegistration(raw: EventRegistrationSource, metadata?: EventMetadata) {
  const input = eventRegistrationSchema.parse(raw);
  return envelope("event.registration", {
    eventId: input.eventId,
    eventName: input.eventName,
    eventType: labelFor(DISASTER_EVENT_LABELS, input.eventType),
    attendeeName: input.attendeeName,
    email: input.email,
    phone: input.phone ?? null,
    county: input.county ? serializeCounty(input.county) : null,
    startsAt: input.startsAt ? isoString(input.startsAt) : null,
  }, metadata);
}

/**
 * Internal/request-shaped inputs are intentionally accepted as unknown and projected onto an
 * exact positive allowlist. This is a privacy boundary: extra keys (including PII, document
 * metadata, or fields added to the DB model in the future) are never copied into the payload.
 */
export interface HelpRequestSource {
  requestId: string;
  county: string;
  state: "NC" | "SC";
  helpCategory: HelpCategory;
  submittedDate: Date | string;
  assignedOrganizationId: string | null;
  assignedOrganizationName: string | null;
}

const helpRequestProjectionSchema = z.object({
  requestId: z.string().uuid(),
  county: z.string().trim().min(1).max(100),
  state: z.enum(["NC", "SC"]),
  helpCategory: z.enum(helpCodes),
  submittedDate: z.union([z.date(), z.string().datetime({ offset: true })]),
  assignedOrganizationId: z.string().uuid().nullable(),
  assignedOrganizationName: z.string().trim().min(1).max(120).nullable(),
}).passthrough();

const helpRequestPayloadSchema = z.object({
  requestId: z.string().uuid(),
  county: z.string().min(1).max(120),
  state: z.enum(["NC", "SC"]),
  helpCategory: z.string().min(1).max(100),
  submittedDate: z.string().datetime({ offset: true }),
  assignedOrganizationId: z.string().uuid().nullable(),
  assignedOrganizationName: z.string().min(1).max(120).nullable(),
}).strict();

export type HelpRequestPayload = z.infer<typeof helpRequestPayloadSchema>;

export function sanitizeHelpRequestPayload(raw: unknown): HelpRequestPayload {
  const input = helpRequestProjectionSchema.parse(raw);
  const county = normalizeCounty({ state: input.state, name: input.county });
  const projected = {
    county: county.externalName,
    state: county.state,
    helpCategory: labelFor(HELP_CATEGORY_LABELS, input.helpCategory),
    submittedDate: (input.submittedDate instanceof Date ? input.submittedDate : new Date(input.submittedDate)).toISOString(),
    assignedOrganizationId: input.assignedOrganizationId,
    assignedOrganizationName: input.assignedOrganizationName,
    requestId: input.requestId,
  };
  return helpRequestPayloadSchema.parse(projected);
}

export function serializeHelpRequestSubmitted(raw: unknown, metadata?: EventMetadata) {
  return envelope("help_request.submitted", sanitizeHelpRequestPayload(raw), metadata);
}
