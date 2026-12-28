"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Map as MLMap, GeoJSONSource, MapLayerMouseEvent } from "maplibre-gl";
import {
  STATUS_KEY,
  bestSiteStatus,
  displayAvailability,
  type AvailabilityStatus,
  type Freshness,
} from "@/lib/domain";
import { StatusPill } from "./status-icons";
import { regionalStyle, regionalZoom } from "./regional-map";
import { useLocationRequest } from "./use-location";
import { MapLegend } from "./MapLegend";
import { SiteDetail } from "./SiteDetail";
import { BasicResourceMap, STATE_BOUNDARIES_URL, type MapBounds } from "./BasicResourceMap";
import { BRAND_NAVY, CHARCOAL, RESTRICTED, fmtTime, statusMatch } from "./map-shared";
import type { MapResult, PlaceHit } from "@/server/modules/map";
import type { ServiceType } from "@/server/modules/directory";

type Category = { code: string; label: string };

const STYLE_URL = process.env.NEXT_PUBLIC_MAP_STYLE_URL || "https://tiles.openfreemap.org/styles/liberty";
const CUSTOM_VIEW = process.env.NEXT_PUBLIC_DEFAULT_VIEW;
const [DEF_LNG, DEF_LAT, DEF_ZOOM] = (CUSTOM_VIEW || "-80.35,34.85,6").split(",").map(Number);
const MAX_SPAN = 12;
const REGION = { w: -85.35, s: 32, e: -75.35, n: 37.7 };

function boundsAround(lng: number, lat: number, d = 0.4): MapBounds {
  return { w: Math.max(-180, lng - d), s: Math.max(-90, lat - d), e: Math.min(180, lng + d), n: Math.min(90, lat + d) };
}

const KM_TO_MI = 0.621371;

function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const r = Math.PI / 180;
  const x = (bLng - aLng) * r * Math.cos(((aLat + bLat) / 2) * r);
  const y = (bLat - aLat) * r;
  return Math.sqrt(x * x + y * y) * 6371;
}

export default function ResourceMap({ categories, signedIn, serviceTypes, initialSite = null }: {
  categories: Category[]; signedIn: boolean; serviceTypes: ServiceType[];
  /** Open the map on this public site (from /?site=<id>, e.g. a project's "See it on the map" link). */
  initialSite?: { id: string; lat: number; lng: number } | null;
}) {
  const locationRequest = useLocationRequest();
  const listRef = useRef<HTMLElement>(null);
  const mapEl = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const pendingCamera = useRef<{ center: [number, number]; zoom: number } | null>(null);
  const [mapFailed, setMapFailed] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [basicMap, setBasicMap] = useState(false);
  const [bbox, setBbox] = useState<MapBounds>(() => initialSite
    ? boundsAround(initialSite.lng, initialSite.lat)
    : CUSTOM_VIEW ? boundsAround(DEF_LNG, DEF_LAT) : REGION);
  const [center, setCenter] = useState(initialSite ? { lat: initialSite.lat, lng: initialSite.lng } : { lat: DEF_LAT, lng: DEF_LNG });
  const [selectedCats, setSelectedCats] = useState<string[]>([]);
  const [selectedServices, setSelectedServices] = useState<string[]>([]);
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [data, setData] = useState<MapResult | null>(null);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(initialSite?.id ?? null);
  // The map is created once; read the starting site from a ref so later prop changes do not rebuild it.
  const initialSiteRef = useRef(initialSite);
  const [view, setView] = useState<"map" | "list">("map");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PlaceHit[] | null>(null);
  const [searchNote, setSearchNote] = useState<string | null>(null);
  const [geoMsg, setGeoMsg] = useState<string | null>(null);

  const tooWide = bbox.e - bbox.w > MAX_SPAN || bbox.n - bbox.s > MAX_SPAN;

  // ---- data loading -------------------------------------------------------
  const load = useCallback(async () => {
    abortRef.current?.abort();
    if (tooWide) {
      setError(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const p = new URLSearchParams({
      w: bbox.w.toFixed(5), s: bbox.s.toFixed(5), e: bbox.e.toFixed(5), n: bbox.n.toFixed(5),
      confirmedOnly: String(confirmedOnly),
    });
    if (selectedCats.length) p.set("categories", selectedCats.join(","));
    if (selectedServices.length) p.set("services", selectedServices.join(","));
    setLoading(true);
    try {
      const res = await fetch(`/api/map/resources?${p}`, { signal: ctrl.signal, credentials: "same-origin" });
      const body = await res.json();
      if (ctrl.signal.aborted) return;
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      setData(body as MapResult);
      setLastSync(body.asOf);
      setError(null);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setError(navigator.onLine === false ? "You appear to be offline." : (err as Error).message || "Could not refresh.");
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  }, [bbox, confirmedOnly, selectedCats, selectedServices, tooWide]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => {
      clearTimeout(t);
      abortRef.current?.abort();
    };
  }, [load]);

  useEffect(() => () => searchAbortRef.current?.abort(), []);

  // Refresh periodically so urgent availability changes appear without user action.
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === "visible" && load(), 60_000);
    const online = () => load();
    window.addEventListener("online", online);
    return () => {
      clearInterval(t);
      window.removeEventListener("online", online);
    };
  }, [load]);

  // ---- map setup -----------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let startupTimer: ReturnType<typeof setTimeout>;
    const showCanvasMap = () => {
      cancelled = true;
      clearTimeout(startupTimer);
      setMapFailed(true);
      setMapReady(false);
    };
    startupTimer = setTimeout(showCanvasMap, 15_000);
    (async () => {
      try {
        const maplibregl = await import("maplibre-gl");
        // v6 ships the worker as a separate ES module; serve it from our origin (scripts/copy-vendor.mjs).
        maplibregl.setWorkerUrl(`/vendor/maplibre/maplibre-gl-worker.mjs?v=${maplibregl.getVersion()}`);
        if (cancelled || !mapEl.current) return;
        const map = new maplibregl.Map({
          container: mapEl.current,
          style: STYLE_URL,
          center: initialSiteRef.current ? [initialSiteRef.current.lng, initialSiteRef.current.lat] : [DEF_LNG, DEF_LAT],
          zoom: initialSiteRef.current ? 14 : CUSTOM_VIEW ? DEF_ZOOM : regionalZoom(mapEl.current.clientWidth, mapEl.current.clientHeight),
          renderWorldCopies: false,
          attributionControl: { compact: true },
        });
        mapRef.current = map;
        if (process.env.NODE_ENV !== "production") (window as unknown as { __icsMap?: MLMap }).__icsMap = map; // dev debugging only
        map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-left");
        map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
        const sync = () => {
          if (cancelled) return;
          const b = map.getBounds();
          setBbox({ w: Math.max(-180, b.getWest()), s: Math.max(-90, b.getSouth()), e: Math.min(180, b.getEast()), n: Math.min(90, b.getNorth()) });
          const c = map.getCenter();
          setCenter({ lat: c.lat, lng: c.lng });
        };
        let ready = false;
        let usingBasicMap = false;
        map.on("webglcontextlost", showCanvasMap);
        const switchToBasicMap = () => {
          if (cancelled || ready || usingBasicMap) return;
          usingBasicMap = true;
          clearTimeout(startupTimer);
          startupTimer = setTimeout(showCanvasMap, 10_000);
          setBasicMap(true);
          try {
            map.setStyle(regionalStyle(STATE_BOUNDARIES_URL), { diff: false });
          } catch {
            showCanvasMap();
          }
        };
        clearTimeout(startupTimer);
        startupTimer = setTimeout(switchToBasicMap, 5_000);
        map.on("error", (event) => {
          // A single missing tile or font should not discard the street map.
          if (!ready && !usingBasicMap && !("sourceId" in event) && !("tile" in event)) switchToBasicMap();
        });
        map.on("load", () => {
          if (cancelled) return;
          try {
            ready = true;
            clearTimeout(startupTimer);
            map.addSource("sites", { type: "geojson", data: { type: "FeatureCollection", features: [] }, cluster: true, clusterRadius: 45, clusterMaxZoom: 13 });
            map.addLayer({ id: "clusters", type: "circle", source: "sites", filter: ["has", "point_count"],
              paint: { "circle-color": BRAND_NAVY, "circle-opacity": 0.9, "circle-radius": ["step", ["get", "point_count"], 16, 10, 22, 50, 28], "circle-stroke-width": 2, "circle-stroke-color": "#fff" } });
            map.addLayer({ id: "cluster-count", type: "symbol", source: "sites", filter: ["has", "point_count"],
              layout: { "text-field": ["get", "point_count_abbreviated"], "text-size": 13, "text-font": ["Noto Sans Regular"] }, paint: { "text-color": "#fff" } });
            map.addLayer({ id: "selected-site", type: "circle", source: "sites", filter: ["==", ["get", "id"], ""],
              paint: { "circle-radius": 21, "circle-color": "#ffffff", "circle-stroke-color": BRAND_NAVY, "circle-stroke-width": 3 } });
            map.addLayer({ id: "points", type: "circle", source: "sites", filter: ["!", ["has", "point_count"]],
              paint: {
                "circle-radius": 14,
                // Fill + code = organization type. Crimson outline = restricted (signed-in only). See map key.
                "circle-color": ["get", "color"],
                "circle-stroke-width": ["case", ["get", "restricted"], 4, 2],
                "circle-stroke-color": ["case", ["get", "restricted"], RESTRICTED, "#ffffff"],
              } });
            map.addLayer({ id: "point-labels", type: "symbol", source: "sites", filter: ["!", ["has", "point_count"]],
              layout: { "text-field": ["get", "short"], "text-size": 10, "text-font": ["Noto Sans Bold"], "text-allow-overlap": true, "text-ignore-placement": true },
              paint: { "text-color": "#ffffff" } });
            // Availability badge (top-right of each marker): semantic color + letter, explained in the map key.
            map.addLayer({ id: "status-badges", type: "circle", source: "sites", filter: ["!", ["has", "point_count"]],
              paint: { "circle-radius": 7.5, "circle-translate": [12, -12], "circle-color": statusMatch("fill"),
                "circle-stroke-width": 1.5, "circle-stroke-color": CHARCOAL } });
            map.addLayer({ id: "status-letters", type: "symbol", source: "sites", filter: ["!", ["has", "point_count"]],
              layout: { "text-field": ["get", "letter"], "text-size": 10, "text-font": ["Noto Sans Bold"], "text-allow-overlap": true, "text-ignore-placement": true },
              paint: { "text-color": statusMatch("text"), "text-translate": [12, -12] } });
            map.on("click", "clusters", async (e) => {
              const f = map.queryRenderedFeatures(e.point, { layers: ["clusters"] })[0];
              if (!f) return;
              const src = map.getSource("sites") as GeoJSONSource;
              const zoom = await src.getClusterExpansionZoom(f.properties.cluster_id as number);
              map.easeTo({ center: (f.geometry as GeoJSON.Point).coordinates as [number, number], zoom });
            });
            map.on("click", "points", selectPin);
            map.on("click", "status-badges", selectPin);
            function selectPin(e: MapLayerMouseEvent) {
              const id = e.features?.[0]?.properties?.id;
              if (id) {
                setSelectedId(id);
                setView("list");
                requestAnimationFrame(() => listRef.current?.scrollTo(0, 0));
              }
            }
            for (const l of ["clusters", "points", "point-labels", "status-badges"]) {
              map.on("mouseenter", l, () => (map.getCanvas().style.cursor = "pointer"));
              map.on("mouseleave", l, () => (map.getCanvas().style.cursor = ""));
            }
            if (pendingCamera.current) {
              map.jumpTo(pendingCamera.current);
              pendingCamera.current = null;
            }
            sync();
            setMapReady(true);
          } catch {
            showCanvasMap();
          }
        });
        map.on("movestart", (event) => { if (event.originalEvent) setGeoMsg(null); });
        map.on("moveend", sync);
      } catch {
        if (!cancelled) showCanvasMap();
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(startupTimer);
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!mapFailed) return;
    mapRef.current?.remove();
    mapRef.current = null;
    pendingCamera.current = null;
  }, [mapFailed]);

  useEffect(() => {
    if (mapReady) mapRef.current?.setFilter("selected-site", ["==", ["get", "id"], selectedId ?? ""]);
  }, [mapReady, selectedId]);

  // Push data into the map source.
  useEffect(() => {
    const map = mapRef.current;
    const src = map?.getSource("sites") as GeoJSONSource | undefined;
    if (!src) return;
    src.setData({
      type: "FeatureCollection",
      features: (tooWide ? [] : data?.sites ?? []).map((s) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [s.lng, s.lat] },
        properties: (() => {
          const status = bestSiteStatus(s.resources);
          return {
            id: s.id,
            color: s.serviceColor ?? "#263238",
            short: s.serviceShort ?? "?",
            status,
            letter: STATUS_KEY.find((k) => k.kind === status)?.letter ?? "?",
            restricted: s.visibility !== "PUBLIC",
          };
        })(),
      })),
    });
  }, [data, mapReady, tooWide]);

  // ---- derived -----------------------------------------------------------
  const sites = useMemo(
    () => tooWide ? [] : [...(data?.sites ?? [])].sort((a, b) => distanceKm(center.lat, center.lng, a.lat, a.lng) - distanceKm(center.lat, center.lng, b.lat, b.lng)),
    [data, center, tooWide],
  );
  const selected = sites.find((s) => s.id === selectedId) ?? null;
  const stale = Boolean(error && data);

  function flyTo(lng: number, lat: number, zoom = 13) {
    setCenter({ lat, lng });
    const camera = { center: [lng, lat] as [number, number], zoom };
    if (mapRef.current && mapReady) mapRef.current.flyTo({ ...camera, duration: 650 });
    else {
      if (!mapFailed) pendingCamera.current = camera;
      setBbox(boundsAround(lng, lat, 0.1));
    }
  }

  function fitLocations(points: { lat: number; lng: number }[]) {
    const map = mapRef.current;
    if (!map || !mapReady || !points.length) return;
    const lngs = points.map(s => s.lng);
    const lats = points.map(s => s.lat);
    setView("map");
    setGeoMsg(null);
    map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]],
      { padding: 54, maxZoom: 14, duration: 600 });
  }

  function resetArea() {
    locationRequest.cancel();
    searchAbortRef.current?.abort();
    pendingCamera.current = null;
    setSelectedId(null);
    setSearchNote(null);
    setGeoMsg(null);
    setHits(null);
    setQuery("");
    setView("map");
    const map = mapRef.current;
    if (map && mapReady) {
      map.easeTo({ center: [DEF_LNG, DEF_LAT], zoom: CUSTOM_VIEW ? DEF_ZOOM : regionalZoom(map.getContainer().clientWidth, map.getContainer().clientHeight) });
    } else {
      setBbox(CUSTOM_VIEW ? boundsAround(DEF_LNG, DEF_LAT) : REGION);
      setCenter({ lng: DEF_LNG, lat: DEF_LAT });
    }
  }

  async function runSearch(e: React.FormEvent) {
    e.preventDefault();
    if (query.trim().length < 2) return;
    locationRequest.cancel();
    setGeoMsg(null);
    const term = query.trim();
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    try {
      const res = await fetch(`/api/map/search?q=${encodeURIComponent(term)}`, { signal: controller.signal });
      const body = await res.json();
      if (controller.signal.aborted) return;
      if (!res.ok) throw new Error("Search failed");
      const found: PlaceHit[] = body.hits;
      setGeoMsg(null);
      setSelectedId(null);
      const zip = found.find((h) => h.kind === "zip");
      if (zip) {
        // A ZIP is a place: go there and let the viewport query list what's nearby.
        setView("map");
        flyTo(zip.lng, zip.lat, 11);
        setSearchNote(`Showing the area around ZIP ${term}${zip.approximate ? " (approximate location)" : ""}.`);
        setHits(found.filter((h) => h.kind === "site").length ? found.filter((h) => h.kind === "site") : null);
      } else {
        setSearchNote(/^[0-9]{5}$/.test(term) ? `We couldn't locate ZIP ${term}. Try a nearby city or move the map.` : null);
        if (found.length) fitLocations(found);
        setHits(found);
      }
    } catch {
      if (controller.signal.aborted) return;
      setSearchNote("Search is temporarily unavailable. Try again or use Find Help Near Me.");
      setHits(null);
    }
  }

  function nearMe() {
    searchAbortRef.current?.abort();
    setHits(null);
    setSearchNote(null);
    setSelectedId(null);
    setGeoMsg("Finding your location to search the surrounding map area…");
    locationRequest.locate(
      (p) => {
        setGeoMsg(`Centered on your location (±${Math.round(p.coords.accuracy)} m). Closest sites first.`);
        flyTo(p.coords.longitude, p.coords.latitude, 11);
        setView("list"); // on phones, the nearest-first list is the fastest way to help
      },
      message => setGeoMsg(`${message} Search by city, county or ZIP instead.`),
      { timeout: 10_000, maximumAge: 60_000 },
    );
  }

  const toggleService = (code: string) =>
    setSelectedServices((c) => (c.includes(code) ? c.filter((x) => x !== code) : [...c, code]));
  const toggleCat = (code: string) => setSelectedCats((c) => (c.includes(code) ? c.filter((x) => x !== code) : [...c, code]));

  // ---- render ------------------------------------------------------------
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mist-tools">
        <div className="mist-feature">
          <h1 className="text-2xl font-semibold leading-tight sm:text-3xl">Find help near you</h1>
          <p className="text-sm text-muted">
            Food, water, shelter and recovery services from verified organizations. Free, and no account needed.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <form onSubmit={runSearch} role="search" className="flex min-w-0 basis-full gap-2 sm:basis-auto sm:min-w-[16rem] sm:flex-1">
            <label htmlFor="q" className="sr-only">Search by city, county, ZIP or address</label>
            <input id="q" className="input" placeholder="City, county, ZIP or address" value={query} onChange={(e) => {
              searchAbortRef.current?.abort();
              setHits(null);
              setSearchNote(null);
              setQuery(e.target.value);
            }} />
            <button className="btn btn-primary" type="submit">Search</button>
          </form>
          <button type="button" className="btn btn-attention w-full whitespace-nowrap sm:w-auto" onClick={nearMe}>
            <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden><path d="M8 1.5c-2.6 0-4.5 2-4.5 4.4 0 3.3 4.5 8.6 4.5 8.6s4.5-5.3 4.5-8.6C12.5 3.5 10.6 1.5 8 1.5z" fill="currentColor" /><circle cx="8" cy="6" r="1.7" fill="var(--cc-accent)" /></svg>
            Find Help Near Me
          </button>
        </div>
        {geoMsg && <p role="status" className="mt-1 text-sm text-muted">{geoMsg}</p>}
        {searchNote && <p role="status" className="mt-1 text-sm text-muted">{searchNote}</p>}
        {hits && (
          <div className="mt-2">
            {hits.length === 0 ? (
              <p className="text-sm text-muted">No listed sites match “{query}”. Try a nearby city or ZIP, or move the map.</p>
            ) : (
              <ul className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:flex-wrap sm:px-0" aria-label="Search results">
                {hits.map((h) => (
                  <li key={h.id} className="flex-none">
                    <button className="btn btn-secondary whitespace-nowrap text-sm" onClick={() => { setView("list"); setHits(null); setSelectedId(h.id); flyTo(h.lng, h.lat); }}>
                      {h.name} <span className="text-muted">{h.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-start gap-2">
          <button className="map-action" type="button" onClick={resetArea}>{CUSTOM_VIEW ? "Home view" : "Carolinas"}</button>
          {mapReady && (
            <button className="map-action disabled:opacity-50" type="button" disabled={!sites.length || loading} onClick={() => fitLocations(sites)}>Fit sites</button>
          )}
          <details className="min-w-0 open:basis-full">
            <summary className="map-action flex items-center justify-center gap-1">
              Filters <span aria-hidden="true">▾</span>{selectedCats.length ? ` (${selectedCats.length})` : ""}{confirmedOnly ? " · confirmed only" : ""}
            </summary>
            <div className="mt-2 flex gap-2 overflow-x-auto pb-1 sm:flex-wrap" role="group" aria-label="Resource categories">
              {categories.map((c) => (
                <button key={c.code} type="button" aria-pressed={selectedCats.includes(c.code)} onClick={() => toggleCat(c.code)}
                  className={`badge min-h-11 flex-none cursor-pointer whitespace-nowrap border px-3 text-sm sm:min-h-9 ${selectedCats.includes(c.code) ? "border-brand bg-brand text-brand-ink" : "border-line bg-surface"}`}>
                  {c.label}
                </button>
              ))}
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={confirmedOnly} onChange={(e) => setConfirmedOnly(e.target.checked)} />
              Only show confirmed availability (excludes unconfirmed and expired listings)
            </label>
          </details>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" aria-live="polite">
          {loading && <span className="text-muted">Loading…</span>}
          {!tooWide && lastSync && !stale && <span className="text-muted">Data as of {fmtTime(lastSync)}</span>}
          {!tooWide && data?.scope === "authenticated" && <span className="badge tone-warn">Signed in: includes restricted listings you are authorized to see</span>}
          {!tooWide && data?.truncated && <span className="badge tone-warn">Showing the {data.sites.length} most recently updated sites — zoom in for all</span>}
          {tooWide && <span className="badge tone-muted">Zoom in or search to find local resources</span>}
          {basicMap && !mapFailed && <span className="text-muted">Regional map · Street detail unavailable</span>}
          <span className="ml-auto flex gap-1 md:hidden" role="group" aria-label="View">
            <button className={`btn px-3 ${view === "map" ? "btn-primary" : "btn-secondary"}`} onClick={() => setView("map")} aria-pressed={view === "map"}>Map</button>
            <button className={`btn px-3 ${view === "list" ? "btn-primary" : "btn-secondary"}`} onClick={() => setView("list")} aria-pressed={view === "list"}>List</button>
          </span>
        </div>
        {error && (
          <p role="alert" className="mt-2 rounded-md bg-warn-bg p-2 text-sm text-warn">
            Couldn&apos;t refresh: {error}{" "}
            {data ? <>Showing data from {fmtTime(lastSync)} — availability may have changed.</> : null}{" "}
            <button className="underline" onClick={load}>Retry</button>
          </p>
        )}
      </div>

      {/* Fixed height on larger screens so the map key and list scroll inside the map area. */}
      <div className="relative flex min-h-0 flex-1 md:h-[78vh] md:min-h-[30rem] md:flex-none">
        {/* Preserve camera dimensions when switching to the phone list. */}
        <div className={`flex flex-1 max-md:h-[55vh] ${view === "map" ? "relative" : "absolute inset-x-0 invisible md:relative md:visible"}`}>
          <MapLegend serviceTypes={serviceTypes} selected={selectedServices} onToggle={toggleService} onReset={() => setSelectedServices([])} />
          <div className="relative min-w-0 flex-1">
            {!mapReady && <BasicResourceMap bounds={bbox} sites={sites} selectedId={selectedId} />}
            {!mapFailed && (
              // Inline position wins over .maplibregl-map { position: relative } from MapLibre's stylesheet.
              <div ref={mapEl} tabIndex={-1} style={{ position: "absolute", inset: 0, visibility: mapReady ? "inherit" : "hidden" }} role="region" aria-label="Resource map" />
            )}
          </div>
        </div>
        <aside
          ref={listRef}
          aria-label="Resource list"
          className={`${view === "list" ? "block" : "hidden"} relative w-full overflow-y-auto border-l border-line bg-bg md:block md:w-[22rem] md:flex-none xl:w-[26rem] ${stale ? "opacity-70" : ""}`}
        >
          {selected && <SiteDetail site={selected} stale={stale} onClose={() => setSelectedId(null)} />}
          <h2 className="px-2 pt-2 text-sm font-semibold text-muted">
            {tooWide ? "Zoom in to see sites" : loading && !data ? "Loading sites…" :
              <>{sites.length} site{sites.length === 1 ? "" : "s"} in this area{signedIn ? "" : " (public listings)"}</>}
          </h2>
          <ul className="grid gap-1.5 p-2">
            {sites.map((s) => (
              <li key={s.id}>
                <button
                  className={`card w-full p-2.5 text-left ${s.id === selectedId ? "ring-2 ring-brand" : ""}`}
                  onClick={() => { listRef.current?.scrollTo(0, 0); setGeoMsg(null); setSelectedId(s.id); if (!mapFailed) flyTo(s.lng, s.lat, Math.max(14, mapRef.current?.getZoom() ?? 14)); }}
                >
                  <div className="flex items-start gap-2">
                  {s.imageId && (
                    // eslint-disable-next-line @next/next/no-img-element -- authorized image route
                    <img src={`/api/sites/${s.id}/image?v=${s.imageId}`} alt="" loading="lazy" className="h-14 w-14 flex-none rounded-md object-cover" />
                  )}
                  <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1">
                    {s.serviceShort && (
                      <span aria-hidden className="inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[10px] font-bold text-white" style={{ background: s.serviceColor ?? "#616161" }}>{s.serviceShort}</span>
                    )}
                    <span className="font-semibold">{s.name}</span>
                    {s.isSynthetic && <span className="badge tone-warn">SYNTHETIC DEMO</span>}
                    {s.visibility !== "PUBLIC" && <span className="badge tone-bad">Restricted</span>}
                    {s.projects.length > 0 && <span className="badge tone-brand">Volunteers needed</span>}
                  </div>
                  <div className="text-sm text-muted">{s.serviceLabel ? <span className="sr-only">{s.serviceLabel}. </span> : null}{s.orgName} · {[s.city, s.state].filter(Boolean).join(", ")} · {(distanceKm(center.lat, center.lng, s.lat, s.lng) * KM_TO_MI).toFixed(1)} mi from map center</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {s.resources.slice(0, 4).map((r) => {
                      const d = displayAvailability(r.reportedStatus as AvailabilityStatus, r.freshness as Freshness);
                      return <StatusPill key={r.id} kind={d.kind} label={`${r.categoryLabel}: ${d.label}`} />;
                    })}
                    {s.resources.length > 4 && <span className="badge tone-muted">+{s.resources.length - 4} more</span>}
                  </div>
                  </div>
                  </div>
                </button>
              </li>
            ))}
            {!loading && sites.length === 0 && !tooWide && (
              <li className="text-sm text-muted">No listed resources in this area{selectedCats.length || selectedServices.length || confirmedOnly ? " match your filters" : ""}. Try zooming out or another location. If you need emergency help, call 911; for other help, dial 211.</li>
            )}
          </ul>
        </aside>
      </div>
    </div>
  );
}
