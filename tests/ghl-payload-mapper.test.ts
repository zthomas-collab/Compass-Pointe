import { describe, expect, it } from "vitest";
import {
  CAPABILITY_CATEGORY_LABELS,
  COUNTY_TAXONOMY,
  DISASTER_EVENT_LABELS,
  EXPECTED_COUNTIES_BY_STATE,
  HELP_CATEGORY_LABELS,
  RESOURCE_CATEGORY_LABELS,
  normalizeCounty,
  validateCountyTaxonomy,
  type CapabilityCategory,
} from "@/config/crisisCompassTaxonomy";
import {
  sanitizeHelpRequestPayload,
  serializeHelpRequestSubmitted,
  serializeOrganizationApproved,
  serializeOrganizationRegistered,
} from "@/services/ghlPayloadMapper";

const META = { eventId: "11111111-1111-4111-8111-111111111111", occurredAt: "2026-01-02T03:04:05.000Z" };

describe("Crisis Compass GHL taxonomy", () => {
  it("contains every NC and SC county once, keyed by county FIPS", () => {
    expect(validateCountyTaxonomy()).toBe(true);
    expect(COUNTY_TAXONOMY).toHaveLength(146);
    expect(COUNTY_TAXONOMY.filter((county) => county.state === "NC")).toHaveLength(EXPECTED_COUNTIES_BY_STATE.NC);
    expect(COUNTY_TAXONOMY.filter((county) => county.state === "SC")).toHaveLength(EXPECTED_COUNTIES_BY_STATE.SC);
    expect(new Set(COUNTY_TAXONOMY.map((county) => county.fips)).size).toBe(146);
    expect(normalizeCounty({ fips: "37021" })).toMatchObject({ state: "NC", name: "Buncombe", externalName: "Buncombe County" });
    expect(normalizeCounty({ name: "  buncombe COUNTY ", state: "nc" })).toMatchObject({ fips: "37021", state: "NC" });
    expect(() => normalizeCounty({ name: "Unknown", state: "NC" })).toThrow();
  });

  it("keeps resource, capability, help, and disaster labels as separate mappings", () => {
    expect(CAPABILITY_CATEGORY_LABELS.DISASTER_CASE_MANAGEMENT).toBe("Disaster case management (FEMA & state programs)");
    expect(RESOURCE_CATEGORY_LABELS.REAL_ESTATE_TITLE_INFO).toBe("Real estate and title information");
    expect(HELP_CATEGORY_LABELS.CLEANUP_REPAIR).toBe("Cleanup and repair");
    expect(DISASTER_EVENT_LABELS.WINTER_STORM).toBe("Winter storm");
    for (const mapping of [CAPABILITY_CATEGORY_LABELS, RESOURCE_CATEGORY_LABELS, HELP_CATEGORY_LABELS, DISASTER_EVENT_LABELS]) {
      expect(new Set(Object.keys(mapping)).size).toBe(Object.keys(mapping).length);
      expect(new Set(Object.values(mapping)).size).toBe(Object.values(mapping).length);
    }
  });
});

describe("GHL payload serializers", () => {
  const org = {
    organizationId: "22222222-2222-4222-8222-222222222222",
    displayName: "Community Recovery",
    legalName: "Community Recovery Inc.",
    organizationType: "NONPROFIT" as const,
    contactName: "Casey Example",
    contactEmail: "casey@example.org",
    contactPhone: "828-555-0100",
    publicEmail: "help@example.org",
    publicPhone: null,
    website: "https://example.org",
    description: "Local recovery support",
    capabilityCategories: ["FOOD", "SHELTER"] as CapabilityCategory[],
    countiesServed: [{ state: "NC" as const, fips: "37021" }],
  };

  it("distinguishes an unverified registration from an approved organization", () => {
    expect(serializeOrganizationRegistered(org, META)).toMatchObject({
      eventType: "organization.registered",
      data: { verified: false, countiesServed: [{ county: "Buncombe County", state: "NC", fips: "37021" }] },
    });
    expect(serializeOrganizationApproved(org, META)).toMatchObject({ eventType: "organization.approved", data: { verified: true } });
    expect(() => serializeOrganizationApproved({ ...org, privateNotes: "unexpected" } as never, META)).toThrow();
  });

  it("strips all extra personal and sensitive fields from help request payloads", () => {
    const request = {
      requestId: "33333333-3333-4333-8333-333333333333",
      county: "Buncombe County",
      state: "NC",
      helpCategory: "HOUSING",
      submittedDate: "2026-01-02T03:04:05.000Z",
      assignedOrganizationId: org.organizationId,
      assignedOrganizationName: "Community Recovery",
      applicantName: "PII_NAME_CANARY",
      name: "PII_NAME_CANARY",
      phone: "PII_PHONE_CANARY",
      email: "PII_EMAIL_CANARY@example.org",
      streetAddress: "PII_ADDRESS_CANARY",
      ssn: "PII_SSN_CANARY",
      photoUrl: "PII_PHOTO_CANARY",
      medicalNeeds: "PII_MEDICAL_CANARY",
      insuranceDetails: "PII_INSURANCE_CANARY",
      femaDetails: "PII_FEMA_CANARY",
      financialHardshipNotes: "PII_FINANCIAL_CANARY",
      situation: "PII_NARRATIVE_CANARY",
      householdSize: 6,
      document: { filename: "PII_DOCUMENT_CANARY.pdf", url: "https://private.example/PII_DOC_CANARY" },
    };

    const payload = sanitizeHelpRequestPayload(request);
    expect(payload).toEqual({
      county: "Buncombe County",
      state: "NC",
      helpCategory: "Housing and shelter",
      submittedDate: "2026-01-02T03:04:05.000Z",
      assignedOrganizationId: org.organizationId,
      assignedOrganizationName: "Community Recovery",
      requestId: request.requestId,
    });
    const serialized = JSON.stringify(serializeHelpRequestSubmitted(request, META));
    for (const canary of Object.values(request).filter((value): value is string => typeof value === "string" && value.includes("PII_"))) {
      expect(serialized).not.toContain(canary);
    }
    expect(Object.keys(payload).sort()).toEqual([
      "assignedOrganizationId", "assignedOrganizationName", "county", "helpCategory", "requestId", "state", "submittedDate",
    ]);
  });

  it("rejects malformed or unrecognized help request data instead of guessing", () => {
    expect(() => sanitizeHelpRequestPayload({
      requestId: "not-a-reference",
      county: "Buncombe",
      state: "NC",
      helpCategory: "NOT_A_CATEGORY",
      submittedDate: "yesterday",
      assignedOrganizationId: null,
      assignedOrganizationName: null,
    })).toThrow();
    expect(() => sanitizeHelpRequestPayload({
      requestId: "33333333-3333-4333-8333-333333333333",
      county: "Buncombe",
      state: "NC",
      helpCategory: "HOUSING",
      submittedDate: "2026-01-02T03:04:05.000Z",
      assignedOrganizationId: null,
      assignedOrganizationName: null,
    })).not.toThrow();
  });
});
