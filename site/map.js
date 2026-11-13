/* Toronto parcel map.
 *
 * MapLibre GL JS reading two PMTiles archives over HTTP range requests, so the browser only
 * ever downloads the tiles on screen. The parcels are ~413k polygons and the footprints ~428k;
 * as GeoJSON that is hundreds of megabytes, which is why this is tiled.
 *
 * Unlike to-multiplex-map, which deliberately avoids WebGL, this needs it -- nothing else will
 * draw this many polygons interactively. WebGL support was verified on the target machine
 * before this was built.
 */
(function () {
  "use strict";

  const TORONTO = [-79.3832, 43.6532];
  const PARCEL_MINZOOM = 11;

  // Categorical, for zone. Chosen to stay distinguishable for the most common
  // red-green colour blindness rather than to look like a planning map.
  const ZONE_COLOURS = {
    RD: "#4e79a7",   // detached
    R:  "#59a14f",   // residential (old City of Toronto)
    RM: "#b07aa1",   // multiple
    RS: "#f28e2b",   // semi-detached
    RT: "#edc948",   // townhouse
  };
  const PATH_COLOURS = {
    "conversion": "#4e79a7",   // keep the building that is there
    "new build":  "#e15759",   // tear down and rebuild on the envelope
    "neither":    "#8c8c8c",   // no path yields a unit
  };
  const NO_DATA = "#d9d9d9";
  const MAJOR_STREET_COLOUR = "#d4317a";   // clear of every zone and ramp colour

  // Sequential ramp, matching the one used across the other maps on the site.
  const RAMP = ["#cde2fb", "#9ec5f4", "#5598e7", "#2a78d6", "#1c5cab", "#0d366b"];

  // Breaks are explicit rather than computed: they should stay put as the data is rebuilt,
  // so two people comparing screenshots are looking at the same thing.
  const SCALES = {
    area_m2:           { label: "Lot area",          unit: "m²", breaks: [200, 300, 400, 550, 800] },
    frontage_m:        { label: "Frontage",          unit: "m",  breaks: [6, 9, 12, 15, 18] },
    buildable_width_m: { label: "Buildable width",   unit: "m",  breaks: [4, 6, 8, 11, 14] },
    max_coverage_pct:  { label: "Max lot coverage",  unit: "%",  breaks: [30, 33, 35, 40, 45] },
    ground_floor_sqft: { label: "Floor plate", unit: "sq ft",
                         breaks: [400, 700, 950, 1200, 1399] },
    n_units:           { label: "Units",             unit: "",   breaks: [1, 4, 5] },
    garden_suite_storeys:
                       { label: "Garden suite storeys", unit: "", breaks: [1, 2] },
  };
  const CATEGORICAL = {
    zone: { field: "zone", colours: ZONE_COLOURS, label: "Zone" },
    build_path: { field: "build_path", colours: PATH_COLOURS, label: "Build path" },
  };

  // Numeric attributes travel as integers to keep the tiles small, and these ones were
  // multiplied by 10 on the way in: 18.6 m arrives as 186. export/build_tiles.py has the
  // matching list. Everything reading an attribute goes through scaled() or unscale().
  const TENTHS = new Set([
    "frontage_m", "depth_m", "front_setback_m", "side_setback_m", "rear_setback_m",
    "buildable_width_m", "depth_available_m", "building_depth_m", "rear_remaining_m",
    "max_coverage_pct",
  ]);
  const scaled = (field, v) => (TENTHS.has(field) ? v * 10 : v);      // real -> stored
  const unscale = (field, v) => (TENTHS.has(field) ? v / 10 : v);     // stored -> real

  // Four panel fields are rebuilt here instead of riding in the tiles, which keeps the
  // parcel file under GitHub's 100 MiB. Each is an exact reconstruction, computed from the
  // same rounded inputs scripts/toronto_capacity.py uses, so the panel still matches the
  // spreadsheet. MIN_VIABLE_SQFT and the 60 m2 cap mirror that file.
  const MIN_VIABLE_SQFT = 325;
  const DERIVED = {
    total_gfa_sqft: p => {
      const g = num(p.ground_floor_sqft);
      if (g === null) return null;
      // a major-street apartment is six storeys of its floor plate; a multiplex four levels
      if (num(p.units_major_street_apt)) return 6 * g;
      return g >= MIN_VIABLE_SQFT ? 4 * g : 0;   // every level is the ground floor for now
    },
  };
  function num(v) {
    return v === undefined || v === null || v === "" ? null : Number(v);
  }

  let map, columns = {}, selectedId = null;

  // ---------------------------------------------------------------- styling expressions

  function matchExpression(field) {
    const m = ["match", ["get", field]];
    for (const [k, c] of Object.entries(CATEGORICAL[field].colours)) m.push(k, c);
    m.push(NO_DATA);
    return m;
  }

  function stepExpression(field) {
    const s = SCALES[field];
    // The step's own default is the lightest ramp colour -- anything below the first break
    // but still a real number. A missing attribute has to be told apart from a low value,
    // which "step" alone cannot do, so the null test is outside it: on max_coverage_pct
    // absence means the by-law applies no coverage limit, which is a finding, not a gap.
    const step = ["step", ["to-number", ["get", field]], RAMP[0]];
    s.breaks.forEach((b, i) => step.push(scaled(field, b),
                                         RAMP[i + 1] || RAMP[RAMP.length - 1]));
    return ["case", ["has", field], step, NO_DATA];
  }

  function colourFor(field) {
    return CATEGORICAL[field] ? matchExpression(field) : stepExpression(field);
  }

  // ---------------------------------------------------------------- legend

  function renderLegend(field) {
    const el = document.getElementById("legend");
    el.innerHTML = "";
    const row = (colour, text) => {
      const d = document.createElement("div");
      d.className = "legend-row";
      d.innerHTML = `<span class="sw" style="background:${colour}"></span><span>${text}</span>`;
      el.appendChild(d);
    };
    if (field === "zone") {
      const names = { RD: "RD detached", R: "R residential", RM: "RM multiple",
                      RS: "RS semi-detached", RT: "RT townhouse" };
      for (const [z, c] of Object.entries(ZONE_COLOURS)) row(c, names[z]);
      row(NO_DATA, "No zone");
      return;
    }
    if (field === "build_path") {
      row(PATH_COLOURS["conversion"], "Conversion of the existing building");
      row(PATH_COLOURS["new build"], "New build on the setback envelope");
      row(PATH_COLOURS["neither"], "Neither yields a unit");
      return;
    }
    if (field === "garden_suite_storeys") {
      row(RAMP[0], "None — under 9 m of rear space");
      row(RAMP[1], "One storey — 9 m or more");
      row(RAMP[2], "Two storeys — 12.5 m or more");
      return;
    }
    const s = SCALES[field];
    const b = s.breaks;
    row(RAMP[0], `under ${b[0]} ${s.unit}`);
    for (let i = 0; i < b.length - 1; i++) {
      row(RAMP[i + 1], `${b[i]}–${b[i + 1]} ${s.unit}`);
    }
    row(RAMP[b.length] || RAMP[RAMP.length - 1], `${b[b.length - 1]} ${s.unit} and over`);
    // max_coverage_pct is null on roughly half of all parcels -- the by-law says no coverage
    // limit applies there, which is a real finding and must not read as missing data
    row(NO_DATA, field === "max_coverage_pct" ? "No coverage limit applies" : "No data");
  }

  // ---------------------------------------------------------------- detail panel

  const YESNO = v => (Number(v) ? "Yes" : "No");
  const FMT = {
    corner_lot: YESNO,
    lane_access: YESNO,
    on_major_street: YESNO,
    attached: YESNO,
    sixplex_eligible: YESNO,
  };
  const PANEL_FIELDS = [
    ["zone", "Zone"],
    ["frontage_m", "Frontage (m)"],
    ["depth_m", "Depth (m)"],
    ["area_m2", "Lot area (m²)"],
    ["front_setback_m", "Front setback (m)"],
    ["side_setback_m", "Side setback (m)"],
    ["attached", "Attached / party wall"],
    ["rear_setback_m", "Rear setback (m)"],
    ["buildable_width_m", "Buildable width (m)"],
    ["depth_available_m", "Depth available (m)"],
    ["max_coverage_pct", "Max coverage (%)"],
    ["coverage_cap_m2", "Coverage cap (m²)"],
    // build_path and new_build_viable still drive the model but are out of the panel and
    // out of the tiles for now, to go back in later
    ["building_depth_m", "Building depth (m)"],
    ["ground_floor_sqft", "Floor plate (sq ft)"],
    ["total_gfa_sqft", "Total floor area (sq ft)"],
    ["sixplex_eligible", "Five/six units permitted"],
    ["unit_type", "Average unit type"],
    ["rear_remaining_m", "Rear space to lot line (m)"],
    ["garden_suite_storeys", "Garden suite storeys"],
    ["garden_suite_sqft", "Garden suite GFA (sq ft)"],
    ["units_major_street_apt", "Major-street apartment units"],
    ["n_units", "Units"],
    ["corner_lot", "Corner lot"],
    ["lane_access", "Lane access"],
    ["on_major_street", "Abuts a major street"],
  ];

  function showPanel(props) {
    document.getElementById("panel-title").textContent = props.address || "(no address)";
    document.getElementById("panel-sub").textContent = "Parcel " + props.parcel_id;
    const dl = document.getElementById("panel-body");
    dl.innerHTML = "";
    for (const [key, label] of PANEL_FIELDS) {
      const raw = DERIVED[key] ? DERIVED[key](props) : props[key];
      let v;
      if (raw === undefined || raw === null || raw === "") {
        v = key === "max_coverage_pct" || key === "coverage_cap_m2" ? "no limit" : "—";
      } else {
        v = FMT[key] ? FMT[key](raw)
          : TENTHS.has(key) ? unscale(key, Number(raw)).toFixed(1)
          : raw;
      }
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = v;
      if (v === "—" || v === "no limit") dd.className = "muted";
      const desc = columns[key] && columns[key].desc;
      if (desc) dt.title = desc;
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    document.getElementById("panel").hidden = false;
  }

  function clearSelection() {
    if (selectedId !== null) {
      map.setFeatureState({ source: "parcels", sourceLayer: "parcels", id: selectedId },
                          { selected: false });
      selectedId = null;
    }
    document.getElementById("panel").hidden = true;
  }

  // ---------------------------------------------------------------- basemap

  function basemapStyle() {
    // CARTO retired its keyless endpoint, so use the key when CI has written config.js and
    // fall back to plain OSM raster rather than CARTO's "API KEY REQUIRED" watermark.
    const key = window.CARTO_API_KEY;
    const tiles = key
      ? [`https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png?api_key=${key}`]
      : ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"];
    const attribution = key
      ? '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors © <a href="https://carto.com/attributions">CARTO</a>'
      : '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
    return {
      version: 8,
      sources: { basemap: { type: "raster", tiles, tileSize: 256, attribution } },
      layers: [{ id: "basemap", type: "raster", source: "basemap",
                 paint: { "raster-opacity": 0.55 } }],
    };
  }

  // ---------------------------------------------------------------- init

  // Citywide units by what builds them, from totals.json (written with the tiles).
  async function renderTally() {
    let t;
    try { t = await (await fetch("data/totals.json")).json(); } catch (e) { return; }
    const n = v => (v || 0).toLocaleString();
    const rows = [["Multiplex", t.multiplex], ["Garden suites", t.garden_suites],
                  ["Major-street apts", t.major_street_apts]];
    document.querySelector("#tally tbody").innerHTML =
      rows.map(([l, v]) => "<tr><td>" + l + "</td><td class='n'>" + n(v) + "</td></tr>").join("") +
      "<tr class='tot'><td>Total</td><td class='n'>" + n(t.units) + "</td></tr>";
    document.getElementById("tally-block").hidden = false;
  }

  async function init() {
    try {
      columns = await (await fetch("data/columns.json")).json();
    } catch (e) { /* labels fall back to the hardcoded ones */ }
    renderTally();

    const protocol = new pmtiles.Protocol();
    maplibregl.addProtocol("pmtiles", protocol.tile);

    const base = location.href.replace(/[^/]*$/, "");
    map = new maplibregl.Map({
      container: "map",
      style: basemapStyle(),
      center: TORONTO,
      zoom: 11,
      maxZoom: 18,
      hash: true,
    });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-left");
    map.addControl(new maplibregl.ScaleControl({ unit: "metric" }));

    map.on("load", () => {
      map.addSource("parcels", {
        type: "vector",
        url: "pmtiles://" + base + "data/parcels.pmtiles",
        promoteId: "parcel_id",
      });
      map.addSource("footprints", {
        type: "vector",
        url: "pmtiles://" + base + "data/footprints.pmtiles",
      });

      map.addLayer({
        id: "parcels-fill",
        type: "fill",
        source: "parcels",
        "source-layer": "parcels",
        minzoom: PARCEL_MINZOOM,
        paint: {
          "fill-color": colourFor("zone"),
          "fill-opacity": ["case", ["boolean", ["feature-state", "selected"], false], 0.95, 0.6],
        },
      });
      map.addLayer({
        id: "parcels-line",
        type: "line",
        source: "parcels",
        "source-layer": "parcels",
        minzoom: 15,
        paint: { "line-color": "#5c5c5c", "line-width": 0.4, "line-opacity": 0.6 },
      });
      map.addLayer({
        id: "parcels-selected",
        type: "line",
        source: "parcels",
        "source-layer": "parcels",
        minzoom: PARCEL_MINZOOM,
        paint: { "line-color": "#111", "line-width": 2 },
        filter: ["==", ["get", "parcel_id"], ""],
      });
      map.addLayer({
        id: "footprints-fill",
        type: "fill",
        source: "footprints",
        "source-layer": "footprints",
        minzoom: 13,
        paint: { "fill-color": "#3a3a3a", "fill-opacity": 0.45 },
      });

      // Major Streets where a small apartment building is permitted (By-law 608-2024),
      // expressways out -- the same lines the model's abutting test uses. Drawn on top so
      // they read over the parcel fills; plain GeoJSON, since it is only a few MB.
      map.addSource("major-streets", { type: "geojson", data: base + "data/major_streets.geojson" });
      map.addLayer({
        id: "major-streets",
        type: "line",
        source: "major-streets",
        // off until the checkbox is ticked
        layout: { "line-cap": "round", "line-join": "round", visibility: "none" },
        paint: {
          "line-color": MAJOR_STREET_COLOUR,
          "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.2, 14, 3, 17, 6],
          "line-opacity": 0.85,
        },
      });

      renderLegend("zone");
      updateZoomNote();
    });

    map.on("zoomend", updateZoomNote);

    function select(f) {
      clearSelection();
      selectedId = f.id;
      if (selectedId !== undefined && selectedId !== null) {
        map.setFeatureState({ source: "parcels", sourceLayer: "parcels", id: selectedId },
                            { selected: true });
      }
      map.setFilter("parcels-selected", ["==", ["get", "parcel_id"], f.properties.parcel_id]);
      showPanel(f.properties);
    }

    map.on("click", "parcels-fill", (e) => {
      const f = e.features && e.features[0];
      if (f) select(f);
    });
    map.on("mouseenter", "parcels-fill", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "parcels-fill", () => { map.getCanvas().style.cursor = ""; });

    // Address search. A geocoded point is only a point, so once the map has settled
    // there, pick the parcel under it and open its panel -- which is what someone
    // searching an address actually wants to see.
    if (window.MapSearch) {
      MapSearch.mount({
        container: "#search",
        inputId: "ms-address",
        placeholder: "e.g. 17 Spring Garden Rd",
        onSelect: (r) => {
          map.once("moveend", () => {
            const pt = map.project([r.lon, r.lat]);
            const hits = map.queryRenderedFeatures(pt, { layers: ["parcels-fill"] });
            if (hits.length) select(hits[0]);
          });
          map.flyTo({ center: [r.lon, r.lat], zoom: Math.max(map.getZoom(), 18) });
        }
      });
    }

    document.getElementById("colour-by").addEventListener("change", (e) => {
      const field = e.target.value;
      map.setPaintProperty("parcels-fill", "fill-color", colourFor(field));
      renderLegend(field);
    });
    document.getElementById("show-footprints").addEventListener("change", (e) => {
      map.setLayoutProperty("footprints-fill", "visibility",
                            e.target.checked ? "visible" : "none");
    });
    document.getElementById("show-major-streets").addEventListener("change", (e) => {
      map.setLayoutProperty("major-streets", "visibility",
                            e.target.checked ? "visible" : "none");
    });
    document.getElementById("panel-close").addEventListener("click", () => {
      clearSelection();
      map.setFilter("parcels-selected", ["==", ["get", "parcel_id"], ""]);
    });
  }

  function updateZoomNote() {
    const note = document.getElementById("zoom-note");
    note.hidden = map.getZoom() >= PARCEL_MINZOOM;
  }

  init();
})();
