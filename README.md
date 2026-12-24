# Radome

**Open, zero-backend, multi-agency weather radar for North America and beyond.**

**Live app (GitHub Pages):** https://mike10010100.github.io/radome/

Radome pulls directly from free public meteorological feeds in your browser—no proprietary weather company middlemen, no ads, no API keys, and \$0 static hosting.

## Highlights

- **Unified North America + Global Engine:** Combines ECCC MSC GeoMet 1 km Rain & Snow composites (Canada + US + Northern Mexico), NOAA OpenGeo QC reflectivity & precipitation type (CONUS, Alaska, Hawaii, Caribbean), Iowa Environmental Mesonet N0Q loops, and Europe Beta (DWD Germany + FMI Finland) through an in-browser color harmonizer so every agency renders in one cohesive palette.
- **Radar Beneath Labels:** Built on MapLibre GL JS + OpenFreeMap vector tiles, inserting all weather layers beneath highways, borders, and city labels.
- **Gorgeous Default + Pro Mode Toggle:**
  - *Default:* Full-bleed dark/light observatory map, smooth 1-hour animated timeline, click-anywhere local forecast + hourly precipitation chart, and live NWS active warnings.
  - *Pro Mode:* Click any of ~200 US radar domes (**WSR-88D NEXRAD** & **FAA TDWR**). For WSR-88D stations, Radome streams raw binary **NEXRAD Level II** volumes straight from NOAA’s public AWS S3 bucket (`unidata-nexrad-level2`), decompresses BZip2 & parses **Message Type 31** in a Web Worker, and renders native 250 m polar sweeps (`REF`, `VEL`, `RHO/CC`, `ZDR`, `SW`, `PHI`) across elevation tilts directly in WebGL—complete with 4/3 Earth-radius cursor beam-height telemetry.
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

Deploy `dist/` directly to GitHub Pages, Cloudflare Pages, Netlify, or any static host—`vite.config.ts` uses `base: './'` so it works cleanly from root or subpath URLs.

## Public Data Sources

- **NOAA / NSF Unidata Open Data (AWS S3):** `unidata-nexrad-level2` (WSR-88D Level II binary volumes)
- **Environment and Climate Change Canada (ECCC):** MSC GeoMet 1 km North America Rain (`RADAR_1KM_RRAI`) & Snow (`RADAR_1KM_RSNO`) WMS
- **NOAA / NWS OpenGeo:** Regional QC reflectivity, precipitation type, and single-site FAA TDWR WMS
- **National Weather Service API (`api.weather.gov`):** Live alert polygons, station metadata, and US point forecasts
- **Iowa Environmental Mesonet (IEM):** NEXRAD N0Q tiles, GOES satellite tiles, and Local Storm Reports
- **Deutscher Wetterdienst (DWD) & Finnish Meteorological Institute (FMI):** European WMS radar feeds (Beta)
- **OpenFreeMap:** Free OpenMapTiles vector basemaps
- **Open-Meteo:** Global geocoding and point weather forecasts (free for non-commercial open projects)
