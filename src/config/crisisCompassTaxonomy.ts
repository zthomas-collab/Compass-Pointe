/**
 * External-facing Crisis Compass taxonomy. Internal database codes remain unchanged;
 * only serializers should translate them to these client labels.
 * County reference rows are sourced from db/data/zip_county_nc_sc.csv.
 */
import { ORG_TYPE_LABELS, type OrgType } from "@/lib/domain";
import { OFFER_TYPE_LABELS, type OfferType } from "@/lib/offers";
import { HAZARD_TYPES } from "@/lib/events";

export type StateCode = "NC" | "SC";
export interface CountyTaxonomyEntry {
  state: StateCode;
  fips: string;
  name: string;
  externalName: string;
}

export const COUNTY_TAXONOMY = [
  { state: "NC", fips: "37001", name: "Alamance", externalName: "Alamance County" },
  { state: "NC", fips: "37003", name: "Alexander", externalName: "Alexander County" },
  { state: "NC", fips: "37005", name: "Alleghany", externalName: "Alleghany County" },
  { state: "NC", fips: "37007", name: "Anson", externalName: "Anson County" },
  { state: "NC", fips: "37009", name: "Ashe", externalName: "Ashe County" },
  { state: "NC", fips: "37011", name: "Avery", externalName: "Avery County" },
  { state: "NC", fips: "37013", name: "Beaufort", externalName: "Beaufort County" },
  { state: "NC", fips: "37015", name: "Bertie", externalName: "Bertie County" },
  { state: "NC", fips: "37017", name: "Bladen", externalName: "Bladen County" },
  { state: "NC", fips: "37019", name: "Brunswick", externalName: "Brunswick County" },
  { state: "NC", fips: "37021", name: "Buncombe", externalName: "Buncombe County" },
  { state: "NC", fips: "37023", name: "Burke", externalName: "Burke County" },
  { state: "NC", fips: "37025", name: "Cabarrus", externalName: "Cabarrus County" },
  { state: "NC", fips: "37027", name: "Caldwell", externalName: "Caldwell County" },
  { state: "NC", fips: "37029", name: "Camden", externalName: "Camden County" },
  { state: "NC", fips: "37031", name: "Carteret", externalName: "Carteret County" },
  { state: "NC", fips: "37033", name: "Caswell", externalName: "Caswell County" },
  { state: "NC", fips: "37035", name: "Catawba", externalName: "Catawba County" },
  { state: "NC", fips: "37037", name: "Chatham", externalName: "Chatham County" },
  { state: "NC", fips: "37039", name: "Cherokee", externalName: "Cherokee County" },
  { state: "NC", fips: "37041", name: "Chowan", externalName: "Chowan County" },
  { state: "NC", fips: "37043", name: "Clay", externalName: "Clay County" },
  { state: "NC", fips: "37045", name: "Cleveland", externalName: "Cleveland County" },
  { state: "NC", fips: "37047", name: "Columbus", externalName: "Columbus County" },
  { state: "NC", fips: "37049", name: "Craven", externalName: "Craven County" },
  { state: "NC", fips: "37051", name: "Cumberland", externalName: "Cumberland County" },
  { state: "NC", fips: "37053", name: "Currituck", externalName: "Currituck County" },
  { state: "NC", fips: "37055", name: "Dare", externalName: "Dare County" },
  { state: "NC", fips: "37057", name: "Davidson", externalName: "Davidson County" },
  { state: "NC", fips: "37059", name: "Davie", externalName: "Davie County" },
  { state: "NC", fips: "37061", name: "Duplin", externalName: "Duplin County" },
  { state: "NC", fips: "37063", name: "Durham", externalName: "Durham County" },
  { state: "NC", fips: "37065", name: "Edgecombe", externalName: "Edgecombe County" },
  { state: "NC", fips: "37067", name: "Forsyth", externalName: "Forsyth County" },
  { state: "NC", fips: "37069", name: "Franklin", externalName: "Franklin County" },
  { state: "NC", fips: "37071", name: "Gaston", externalName: "Gaston County" },
  { state: "NC", fips: "37073", name: "Gates", externalName: "Gates County" },
  { state: "NC", fips: "37075", name: "Graham", externalName: "Graham County" },
  { state: "NC", fips: "37077", name: "Granville", externalName: "Granville County" },
  { state: "NC", fips: "37079", name: "Greene", externalName: "Greene County" },
  { state: "NC", fips: "37081", name: "Guilford", externalName: "Guilford County" },
  { state: "NC", fips: "37083", name: "Halifax", externalName: "Halifax County" },
  { state: "NC", fips: "37085", name: "Harnett", externalName: "Harnett County" },
  { state: "NC", fips: "37087", name: "Haywood", externalName: "Haywood County" },
  { state: "NC", fips: "37089", name: "Henderson", externalName: "Henderson County" },
  { state: "NC", fips: "37091", name: "Hertford", externalName: "Hertford County" },
  { state: "NC", fips: "37093", name: "Hoke", externalName: "Hoke County" },
  { state: "NC", fips: "37095", name: "Hyde", externalName: "Hyde County" },
  { state: "NC", fips: "37097", name: "Iredell", externalName: "Iredell County" },
  { state: "NC", fips: "37099", name: "Jackson", externalName: "Jackson County" },
  { state: "NC", fips: "37101", name: "Johnston", externalName: "Johnston County" },
  { state: "NC", fips: "37103", name: "Jones", externalName: "Jones County" },
  { state: "NC", fips: "37105", name: "Lee", externalName: "Lee County" },
  { state: "NC", fips: "37107", name: "Lenoir", externalName: "Lenoir County" },
  { state: "NC", fips: "37109", name: "Lincoln", externalName: "Lincoln County" },
  { state: "NC", fips: "37113", name: "Macon", externalName: "Macon County" },
  { state: "NC", fips: "37115", name: "Madison", externalName: "Madison County" },
  { state: "NC", fips: "37117", name: "Martin", externalName: "Martin County" },
  { state: "NC", fips: "37111", name: "McDowell", externalName: "McDowell County" },
  { state: "NC", fips: "37119", name: "Mecklenburg", externalName: "Mecklenburg County" },
  { state: "NC", fips: "37121", name: "Mitchell", externalName: "Mitchell County" },
  { state: "NC", fips: "37123", name: "Montgomery", externalName: "Montgomery County" },
  { state: "NC", fips: "37125", name: "Moore", externalName: "Moore County" },
  { state: "NC", fips: "37127", name: "Nash", externalName: "Nash County" },
  { state: "NC", fips: "37129", name: "New Hanover", externalName: "New Hanover County" },
  { state: "NC", fips: "37131", name: "Northampton", externalName: "Northampton County" },
  { state: "NC", fips: "37133", name: "Onslow", externalName: "Onslow County" },
  { state: "NC", fips: "37135", name: "Orange", externalName: "Orange County" },
  { state: "NC", fips: "37137", name: "Pamlico", externalName: "Pamlico County" },
  { state: "NC", fips: "37139", name: "Pasquotank", externalName: "Pasquotank County" },
  { state: "NC", fips: "37141", name: "Pender", externalName: "Pender County" },
  { state: "NC", fips: "37143", name: "Perquimans", externalName: "Perquimans County" },
  { state: "NC", fips: "37145", name: "Person", externalName: "Person County" },
  { state: "NC", fips: "37147", name: "Pitt", externalName: "Pitt County" },
  { state: "NC", fips: "37149", name: "Polk", externalName: "Polk County" },
  { state: "NC", fips: "37151", name: "Randolph", externalName: "Randolph County" },
  { state: "NC", fips: "37153", name: "Richmond", externalName: "Richmond County" },
  { state: "NC", fips: "37155", name: "Robeson", externalName: "Robeson County" },
  { state: "NC", fips: "37157", name: "Rockingham", externalName: "Rockingham County" },
  { state: "NC", fips: "37159", name: "Rowan", externalName: "Rowan County" },
  { state: "NC", fips: "37161", name: "Rutherford", externalName: "Rutherford County" },
  { state: "NC", fips: "37163", name: "Sampson", externalName: "Sampson County" },
  { state: "NC", fips: "37165", name: "Scotland", externalName: "Scotland County" },
  { state: "NC", fips: "37167", name: "Stanly", externalName: "Stanly County" },
  { state: "NC", fips: "37169", name: "Stokes", externalName: "Stokes County" },
  { state: "NC", fips: "37171", name: "Surry", externalName: "Surry County" },
  { state: "NC", fips: "37173", name: "Swain", externalName: "Swain County" },
  { state: "NC", fips: "37175", name: "Transylvania", externalName: "Transylvania County" },
  { state: "NC", fips: "37177", name: "Tyrrell", externalName: "Tyrrell County" },
  { state: "NC", fips: "37179", name: "Union", externalName: "Union County" },
  { state: "NC", fips: "37181", name: "Vance", externalName: "Vance County" },
  { state: "NC", fips: "37183", name: "Wake", externalName: "Wake County" },
  { state: "NC", fips: "37185", name: "Warren", externalName: "Warren County" },
  { state: "NC", fips: "37187", name: "Washington", externalName: "Washington County" },
  { state: "NC", fips: "37189", name: "Watauga", externalName: "Watauga County" },
  { state: "NC", fips: "37191", name: "Wayne", externalName: "Wayne County" },
  { state: "NC", fips: "37193", name: "Wilkes", externalName: "Wilkes County" },
  { state: "NC", fips: "37195", name: "Wilson", externalName: "Wilson County" },
  { state: "NC", fips: "37197", name: "Yadkin", externalName: "Yadkin County" },
  { state: "NC", fips: "37199", name: "Yancey", externalName: "Yancey County" },
  { state: "SC", fips: "45001", name: "Abbeville", externalName: "Abbeville County" },
  { state: "SC", fips: "45003", name: "Aiken", externalName: "Aiken County" },
  { state: "SC", fips: "45005", name: "Allendale", externalName: "Allendale County" },
  { state: "SC", fips: "45007", name: "Anderson", externalName: "Anderson County" },
  { state: "SC", fips: "45009", name: "Bamberg", externalName: "Bamberg County" },
  { state: "SC", fips: "45011", name: "Barnwell", externalName: "Barnwell County" },
  { state: "SC", fips: "45013", name: "Beaufort", externalName: "Beaufort County" },
  { state: "SC", fips: "45015", name: "Berkeley", externalName: "Berkeley County" },
  { state: "SC", fips: "45017", name: "Calhoun", externalName: "Calhoun County" },
  { state: "SC", fips: "45019", name: "Charleston", externalName: "Charleston County" },
  { state: "SC", fips: "45021", name: "Cherokee", externalName: "Cherokee County" },
  { state: "SC", fips: "45023", name: "Chester", externalName: "Chester County" },
  { state: "SC", fips: "45025", name: "Chesterfield", externalName: "Chesterfield County" },
  { state: "SC", fips: "45027", name: "Clarendon", externalName: "Clarendon County" },
  { state: "SC", fips: "45029", name: "Colleton", externalName: "Colleton County" },
  { state: "SC", fips: "45031", name: "Darlington", externalName: "Darlington County" },
  { state: "SC", fips: "45033", name: "Dillon", externalName: "Dillon County" },
  { state: "SC", fips: "45035", name: "Dorchester", externalName: "Dorchester County" },
  { state: "SC", fips: "45037", name: "Edgefield", externalName: "Edgefield County" },
  { state: "SC", fips: "45039", name: "Fairfield", externalName: "Fairfield County" },
  { state: "SC", fips: "45041", name: "Florence", externalName: "Florence County" },
  { state: "SC", fips: "45043", name: "Georgetown", externalName: "Georgetown County" },
  { state: "SC", fips: "45045", name: "Greenville", externalName: "Greenville County" },
  { state: "SC", fips: "45047", name: "Greenwood", externalName: "Greenwood County" },
  { state: "SC", fips: "45049", name: "Hampton", externalName: "Hampton County" },
  { state: "SC", fips: "45051", name: "Horry", externalName: "Horry County" },
  { state: "SC", fips: "45053", name: "Jasper", externalName: "Jasper County" },
  { state: "SC", fips: "45055", name: "Kershaw", externalName: "Kershaw County" },
  { state: "SC", fips: "45057", name: "Lancaster", externalName: "Lancaster County" },
  { state: "SC", fips: "45059", name: "Laurens", externalName: "Laurens County" },
  { state: "SC", fips: "45061", name: "Lee", externalName: "Lee County" },
  { state: "SC", fips: "45063", name: "Lexington", externalName: "Lexington County" },
  { state: "SC", fips: "45067", name: "Marion", externalName: "Marion County" },
  { state: "SC", fips: "45069", name: "Marlboro", externalName: "Marlboro County" },
  { state: "SC", fips: "45065", name: "McCormick", externalName: "McCormick County" },
  { state: "SC", fips: "45071", name: "Newberry", externalName: "Newberry County" },
  { state: "SC", fips: "45073", name: "Oconee", externalName: "Oconee County" },
  { state: "SC", fips: "45075", name: "Orangeburg", externalName: "Orangeburg County" },
  { state: "SC", fips: "45077", name: "Pickens", externalName: "Pickens County" },
  { state: "SC", fips: "45079", name: "Richland", externalName: "Richland County" },
  { state: "SC", fips: "45081", name: "Saluda", externalName: "Saluda County" },
  { state: "SC", fips: "45083", name: "Spartanburg", externalName: "Spartanburg County" },
  { state: "SC", fips: "45085", name: "Sumter", externalName: "Sumter County" },
  { state: "SC", fips: "45087", name: "Union", externalName: "Union County" },
  { state: "SC", fips: "45089", name: "Williamsburg", externalName: "Williamsburg County" },
  { state: "SC", fips: "45091", name: "York", externalName: "York County" },
] as const satisfies readonly CountyTaxonomyEntry[];

export const COUNTY_BY_FIPS: Readonly<Record<string, CountyTaxonomyEntry>> = Object.freeze(
  Object.fromEntries(COUNTY_TAXONOMY.map((county) => [county.fips, county])) as Record<string, CountyTaxonomyEntry>,
);

export const COUNTY_BY_STATE_NAME: Readonly<Record<string, CountyTaxonomyEntry>> = Object.freeze(
  Object.fromEntries(COUNTY_TAXONOMY.map((county) => [`${county.state}:${county.name.toLowerCase()}`, county])) as Record<string, CountyTaxonomyEntry>,
);

export const EXPECTED_COUNTIES_BY_STATE = Object.freeze({ NC: 100, SC: 46 });

export function normalizeCounty(input: { state?: string; name?: string; fips?: string }): CountyTaxonomyEntry {
  const state = input.state?.trim().toUpperCase();
  const fips = input.fips?.replace(/\D/g, "").padStart(5, "0");
  const byFips = fips ? COUNTY_BY_FIPS[fips] : undefined;
  if (byFips && (!state || byFips.state === state)) return byFips;

  const countyName = input.name?.trim().replace(/\s+county$/i, "").replace(/\s+/g, " ").toLowerCase();
  const byName = state && countyName ? COUNTY_BY_STATE_NAME[`${state}:${countyName}`] : undefined;
  if (byName) return byName;

  throw new Error("County is not in the North Carolina / South Carolina county taxonomy.");
}

export const ORGANIZATION_TYPE_LABELS = Object.freeze({ ...ORG_TYPE_LABELS } satisfies Record<OrgType, string>);

/** Organization capabilities used on resource/organization records. Labels match the current app taxonomy. */
export const CAPABILITY_CATEGORY_LABELS = {
  SUPPLIES: "Supplies & distribution",
  WATER: "Water",
  FOOD: "Food",
  SHELTER: "Shelter",
  DISASTER_CASE_MANAGEMENT: "Disaster case management (FEMA & state programs)",
  HEALTHCARE: "Healthcare",
  DEBRIS_CLEANUP: "Debris removal & cleanup",
  HOUSING: "Housing assistance",
  TRANSPORTATION: "Transportation",
  FINANCIAL_ASSISTANCE: "Financial assistance",
  LEGAL_TITLE: "Legal, title & real estate help",
  CONTRACTORS_EQUIPMENT: "Contractors & equipment",
  UTILITIES: "Utilities support",
  VOLUNTEER: "Volunteer coordination",
  OTHER: "Other recovery services",
} as const;
export type CapabilityCategory = keyof typeof CAPABILITY_CATEGORY_LABELS;

/** Site-level resource categories; intentionally distinct from organization capabilities. */
export const RESOURCE_CATEGORY_LABELS = {
  FOOD: "Food",
  WATER: "Water",
  SHELTER: "Shelter",
  MEDICAL_SUPPORT: "Medical support listings",
  TRANSPORTATION: "Transportation",
  EQUIPMENT: "Equipment",
  FUEL: "Fuel",
  DEBRIS_REMOVAL: "Debris removal",
  BUILDING_MATERIALS: "Building materials",
  VOLUNTEER_SUPPORT: "Volunteer and nonprofit support",
  FINANCIAL_ASSISTANCE: "Financial assistance",
  HOUSING_ASSISTANCE: "Housing assistance",
  REAL_ESTATE_TITLE_INFO: "Real estate and title information",
  DISASTER_RECOVERY_SERVICES: "Disaster recovery services",
} as const;
export type ResourceCategory = keyof typeof RESOURCE_CATEGORY_LABELS;

/** Applicant assistance categories are separate from resource and capability taxonomies. */
export const HELP_CATEGORY_LABELS = {
  HOUSING: "Housing and shelter",
  FOOD_WATER: "Food and water",
  UTILITIES: "Utilities",
  CLEANUP_REPAIR: "Cleanup and repair",
  MEDICAL: "Medical and health",
  FINANCIAL: "Financial assistance",
  TRANSPORTATION: "Transportation",
  OTHER: "Something else",
} as const;
export type HelpCategory = keyof typeof HELP_CATEGORY_LABELS;

export const OFFER_CATEGORY_LABELS = Object.freeze({ ...OFFER_TYPE_LABELS } satisfies Record<OfferType, string>);
export const DISASTER_EVENT_LABELS = {
  HURRICANE: "Hurricane",
  FLOOD: "Flood",
  WILDFIRE: "Wildfire",
  TORNADO: "Tornado",
  WINTER_STORM: "Winter storm",
  EARTHQUAKE: "Earthquake",
  OTHER: "Other",
} as const satisfies Record<(typeof HAZARD_TYPES)[number], string>;
export type DisasterEventType = keyof typeof DISASTER_EVENT_LABELS;

/** Guard against accidentally removing or duplicating a supported county in the source registry. */
export function validateCountyTaxonomy(): boolean {
  if (COUNTY_TAXONOMY.length !== EXPECTED_COUNTIES_BY_STATE.NC + EXPECTED_COUNTIES_BY_STATE.SC) return false;
  const fips = new Set(COUNTY_TAXONOMY.map((county) => county.fips));
  const byState = COUNTY_TAXONOMY.reduce((counts, county) => {
    counts[county.state] += 1;
    return counts;
  }, { NC: 0, SC: 0 });
  return fips.size === COUNTY_TAXONOMY.length && byState.NC === 100 && byState.SC === 46;
}
