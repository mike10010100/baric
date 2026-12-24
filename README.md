# Baric

**Open, zero-backend, multi-agency weather radar for North America and beyond.**

**Home:** https://baric.app · **GitHub Pages mirror:** https://mike10010100.github.io/baric/

Named after the baric pressure systems and isobars that drive wind and storms, Baric pulls directly from free public government & academic meteorological feeds right inside your browser—no proprietary weather company middlemen, no ads, no API keys, and \$0 static hosting.

## Highlights

- **Unified North America + Global Engine:** Combines NOAA OpenGeo QC reflectivity & precipitation type (CONUS, Alaska, Hawaii, Caribbean), ECCC MSC GeoMet 1 km Rain & Snow composites (Canada), Iowa Environmental Mesonet N0Q loops, and Europe Beta (DWD Germany + FMI Finland) through a 4-worker parallel `OffscreenCanvas` color harmonizer so every agency renders in one cohesive palette.
- **60 FPS GPU Liquid Flow & Future Radar (+6h):** Custom WebGL composite shader with world-aligned optical-flow advection morphing, seamless cross-tile browser nowcasts (`+15m / +30m / +45m`), real NOAA HRRR 3 km physics-model simulated reflectivity (`+1h..+6h`), Pro GPU Core Filter (`0–50 dBZ`), and Dark-mode Severe-Core Bloom.
- **60 FPS Multi-Altitude Wind Streamlines:** Single-draw-call WebGL tapered particle ribbons driven by live Open-Meteo wind grids (`10m` Surface, `850 hPa` Low-Level Jet, `250 hPa` Jet Stream) with live cursor speed/direction telemetry.
- **Radar Beneath Labels:** Built on MapLibre GL JS + OpenFreeMap vector tiles, inserting all weather layers beneath coastlines, highways, borders, and city labels.
- **Gorgeous Default + Pro Mode Toggle:**
  - *Default:* Full-bleed dark/light observatory map, smooth animated past + future timeline, click-anywhere local forecast + hourly precipitation chart, and live NWS active warnings.
  - *Pro Mode:* Click any of ~200 US radar domes (**WSR-88D NEXRAD** & **FAA TDWR**). For WSR-88D stations, Baric streams raw binary **NEXRAD Level II** volumes straight from NOAA’s public AWS S3 bucket (`unidata-nexrad-level2`), decompresses BZip2 & parses **Message Type 31** in a Web Worker, and renders native 250 m polar sweeps (`REF`, `VEL`, `RHO/CC`, `ZDR`, `SW`, `PHI`) across elevation tilts directly in WebGL—complete with 4/3 Earth-radius cursor beam-height telemetry.
- **Additional Live Overlays:** GOES-19 Satellite (IR / Visible / Water Vapor), NWS Warning Polygons with full readable bulletins, SPC Day 1 Convective Outlooks, and 24-hour Local Storm Reports.

## Local Development

```bash
npm install
npm run dev
```

## Build & Free Static Deployment

```bash
npm run build
```

Deploy `dist/` directly to GitHub Pages (`baric.app`), Cloudflare Pages, Netlify, or any static host—`vite.config.ts` uses `base: './'` so it works cleanly from both root domains and subpath URLs.

## Public Data Sources

- **NOAA / NSF Unidata Open Data (AWS S3):** `unidata-nexrad-level2` (WSR-88D Level II binary volumes)
- **NOAA / NWS OpenGeo:** Regional QC reflectivity, precipitation type, and single-site FAA TDWR WMS
- **Environment and Climate Change Canada (ECCC):** MSC GeoMet 1 km North America Rain (`RADAR_1KM_RRAI`) & Snow (`RADAR_1KM_RSNO`) WMS
- **Iowa Environmental Mesonet (IEM):** NOAA HRRR 3 km reflectivity forecast tiles, NEXRAD N0Q tiles, GOES satellite tiles, and Local Storm Reports
- **National Weather Service API (`api.weather.gov`):** Live alert polygons, station metadata, and US point forecasts
- **Deutscher Wetterdienst (DWD) & Finnish Meteorological Institute (FMI):** European WMS radar feeds (Beta)
- **OpenFreeMap:** Free OpenMapTiles vector basemaps
- **Open-Meteo:** Global geocoding, point weather forecasts, and multi-altitude wind grids (free for non-commercial open projects)
