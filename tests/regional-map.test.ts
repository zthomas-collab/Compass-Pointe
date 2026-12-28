import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { regionalStyle, regionalZoom } from "../src/components/regional-map";
import { MAX_SPAN_DEG } from "../src/server/modules/map";

describe("regional map", () => {
  it.each([[320, 464], [390, 495], [768, 700], [2160, 900]])("keeps %i × %i inside the search limit", (width, height) => {
    const degreesPerPixel = 360 / (512 * 2 ** regionalZoom(width, height));
    expect(Math.max(width, height) * degreesPerPixel).toBeLessThan(MAX_SPAN_DEG);
  });

  it("uses local fallback data covering both Carolinas", () => {
    const style = regionalStyle("/maps/us-states.geojson");
    expect(JSON.stringify(style)).not.toMatch(/https?:/);
    const { features } = JSON.parse(readFileSync("public/maps/carolinas-counties.geojson", "utf8"));
    const ids = new Set<string>(features.map((county: { id: string }) => county.id));
    expect([...ids].filter(id => id.startsWith("37"))).toHaveLength(100);
    expect([...ids].filter(id => id.startsWith("45"))).toHaveLength(46);
  });
});
