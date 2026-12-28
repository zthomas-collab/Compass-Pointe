import type { StyleSpecification } from "maplibre-gl";

// Keep both viewport axes within the API's 12-degree query limit, even on tall phones.
export function regionalZoom(width: number, height: number) {
  return Math.log2(360 / 512 * Math.max(width / 10, height / 11, 1));
}

// Reference labels only. Resource locations always come from the visibility-filtered API.
const cities: [string, number, number][] = [
  ["Charlotte", -80.84, 35.227], ["Raleigh", -78.639, 35.78], ["Asheville", -82.554, 35.595],
  ["Columbia", -81.035, 34.001], ["Charleston", -79.931, 32.777], ["Wilmington", -77.944, 34.226],
  ["Greensboro", -79.792, 36.073], ["Greenville", -82.398, 34.852], ["Boone", -81.675, 36.217],
  ["Fayetteville", -78.878, 35.053], ["New Bern", -77.044, 35.108], ["Florence", -79.771, 34.195],
  ["Myrtle Beach", -78.887, 33.69], ["Durham", -78.899, 35.994], ["Hickory", -81.344, 35.734],
  ["Rocky Mount", -77.791, 35.938], ["Beaufort", -80.672, 32.431], ["Elizabeth City", -76.224, 36.295],
  ["Hendersonville", -82.461, 35.318], ["Black Mountain", -82.321, 35.618], ["Weaverville", -82.56, 35.697],
];

export function regionalStyle(states: string): StyleSpecification {
  return {
    version: 8,
    sources: {
      states: { type: "geojson", data: states, attribution: "U.S. Census Bureau · us-atlas" },
      counties: { type: "geojson", data: "/maps/carolinas-counties.geojson" },
      cities: { type: "geojson", data: {
        type: "FeatureCollection",
        features: cities.map(([name, lng, lat]) => ({
          type: "Feature", geometry: { type: "Point", coordinates: [lng, lat] }, properties: { name },
        })),
      } },
    },
    layers: [
      { id: "water", type: "background", paint: { "background-color": "#bad9ea" } },
      { id: "land", type: "fill", source: "states", paint: { "fill-color": "#e6eced" } },
      { id: "region", type: "fill", source: "counties", paint: { "fill-color": "#f6f6ed" } },
      { id: "counties", type: "line", source: "counties", paint: { "line-color": "#afbfbd", "line-width": 0.8 } },
      { id: "states", type: "line", source: "states", paint: { "line-color": "#768fa3", "line-width": 1.5 } },
      { id: "county-labels", type: "symbol", source: "counties", minzoom: 8,
        layout: { "text-field": ["concat", ["get", "name"], " County"], "text-size": 12 },
        paint: { "text-color": "#566e73", "text-halo-color": "#fff", "text-halo-width": 1 } },
      { id: "cities", type: "symbol", source: "cities",
        layout: { "text-field": ["get", "name"], "text-size": 13, "text-padding": 6, "text-offset": [0, 1.65] },
        paint: { "text-color": "#243e58", "text-halo-color": "#fff", "text-halo-width": 2 } },
    ],
  };
}
