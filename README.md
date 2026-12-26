# Baric

**Free, ad-free, open multi-agency weather radar & 3D atmospheric observatory.**

**Live App:** [baric.app](https://baric.app) · **GitHub Pages mirror:** [mike10010100.github.io/baric](https://mike10010100.github.io/baric/)

Named after the baric pressure systems and isobars that drive wind and storms, Baric streams live radar, satellite, wind, terrain, alert, and raw NEXRAD Level II feeds directly from public government and academic sources into your browser—no weather-company middlemen, no ads, no API keys, and no paywalls.

---

## Core Features

### Multi-Agency Global Radar & 60 FPS GPU Liquid Flow
- **Unified Global Engine:** Harmonizes **NOAA / NWS OpenGeo** 1 km 2-minute QC reflectivity and precipitation type (CONUS, Alaska, Hawaii, Puerto Rico/Caribbean), **ECCC MSC GeoMet** 1 km Rain & Dual-Pol Surface Precip Type (Canada, loaded on a non-blocking companion layer), **Iowa Environmental Mesonet (IEM)** NEXRAD N0Q, **DWD** (Germany / Central Europe), **KNMI** (Netherlands / Benelux), **FMI** (Finland / Northern Europe), **JMA** 250 m 5-minute High-Resolution Precipitation Nowcast (Japan / East Asia), and **NOAA CPC CMORPH2** 8 km global satellite-merged precipitation (`60°S–60°N`) wherever ground radar is unavailable.
- **Parallel Off-Thread Harmonization:** A 2–4 Web Worker `OffscreenCanvas` pool (`tileWorker.ts`) decodes every agency's native colormap into a compact 1-byte-per-pixel intensity + 4-class precipitation field (Rain, Snow, Wintry Mix, Freezing Rain), rendered across four unified palettes: **Atmospheric**, **NWS Classic**, **Storm Pro**, and **Colorblind Safe**.
- **WebGL2 Composite Shader:** Renders 60 FPS optical-flow advection morphing (**Liquid Flow**), Smooth vs. Crisp Raw Gate filtering, a Pro GPU Core Filter (`0–50 dBZ`), and Dark-mode **Severe-Core Bloom** (`≥ 45 dBZ`).
- **Future Radar (`+6h`):** Combines steering-guided optical-flow nowcasting (`+15m`) with a smooth Lagrangian blend into **NOAA HRRR 3 km** physics-model simulated reflectivity and winter precipitation type (`+30m` 80/20 → `+45m` 50/50 → `+1h` 20/80 → pure HRRR at `+2h`, `+3h`, `+4h`, `+6h`).

### Cross-Layer Data Fusion (v3)
- **Shared Storm-Steering Engine:** Computes physically valid storm motion vectors in `< 0.01 ms` using a strict meteorological hierarchy—live inverse-distance-weighted IEM NEXRAD storm-cell tracks → cached Open-Meteo `700–500 hPa` mean steering layer (60%/40%) → point `700 hPa` wind fallback (never surface friction wind).
- **5-Minute Upwind Radar Precip ETA:** Marches a 1D upwind ray (`0–60 min` in 5-minute steps with cross-track spread) through already-cached live radar tiles along the steering vector, fusing optical-flow/HRRR tiles and Open-Meteo 15-minute forecasts into Dark Sky–style arrival/ending countdowns and 2-hour sparkbars with zero extra radar requests.
- **Steering-Guided Cross-Tile Optical Flow:** Seeds block matching on a world-aligned `11×11` padded vertex ring (`-1..9`, bit-for-bit identical across tile seams) with the physical steering prior for faster, non-stalling motion across low-texture stratiform shields.
- **Flow → HRRR Blend & Echo-Top Persistence:** Modulates Lagrangian nowcast intensity retention per pixel using cached NOAA 1 km Echo Tops (deep convective cores `≥ 32 kft` retain `~98%`/15 min vs. shallow stratiform `≤ 15 kft` at `~88%`/15 min) and applies `~150 km` cubic edge feathering along CONUS HRRR domain borders.
- **Wind-Advected 60 FPS Satellite Clouds:** Packs the cached `6×6` `500/700 hPa` wind grid into a 144-byte GPU RGBA texture to smoothly advect satellite cloud imagery between 5–15 minute geostationary scans.
- **Smart Measure ETA & Bunkers Right-Mover Pro SRV:** The two-point geodesic ruler (`M`) auto-seeds storm speed and heading from live steering flow (and flags when a storm is moving away `> 110°`). Pro WSR-88D Storm-Relative Velocity (`SRV`) auto-seeds from nearby NEXRAD storm cells or **Bunkers et al. (2000) Right-Moving Supercell** motion (`10 m` + `500 hPa` shear, hemisphere-aware).

### Full 3D Observatory
- **3D Globe, Terrain & City Skylines:** Built on MapLibre GL JS v6 Globe projection with atmospheric sky/horizon fog, lazily loaded global **Mapterhorn** Terrarium RGB 3D terrain (`1.0×` / `1.35×` / `2.2×` relief exaggeration) + subtle hillshade beneath weather layers, and translucent 3D city buildings (`z ≥ 12.5`) reusing OpenFreeMap vector tiles with zero extra requests.
- **WebGL2 `TEXTURE_3D` Volumetric NEXRAD Raymarcher:** Packs multi-tilt WSR-88D Level II volumes into hardware trilinear-filtered `192×192×48` `R8` 3D textures (`±210 km`, `0–18.5 km MSL`, up to 8 cached loop scans) with interleaved gradient noise, directional sun shading, live 3D SRV subtraction, and tunable dBZ cutoff, vertical exaggeration, and optical density.
- **US 3D Echo-Top Storm Relief:** Sculpts continuous 3D storm canopies across CONUS, Alaska, Hawaii, and Puerto Rico from **NOAA OpenGeo 1 km Enhanced Echo Tops** (`*_neet_v18`), paired with a smooth sub-18 dBZ stratiform deck for winter snow/rain, hysteresis-stabilized multi-zoom LOD (`stormReliefLod.ts`), and an optional reflectivity-estimated 3D relief toggle outside US coverage and on HRRR forecast frames.
- **3D Wind Shear & Severe Storm Columns:** Renders 2,400 single-draw-call tapered GPU wind ribbons at Surface (`10 m`), Low-Level Jet (`850 hPa`), Jet Stream (`250 hPa`), or **Stacked 3D Shear** (`10 m` + `250 hPa` simultaneously with live vector shear readouts), alongside 3D severe storm pillars (TVS, Mesocyclone, Hail) and elevated GOES GLM in-cloud lightning orbs and filaments.
- **Live Baric Isobars:** Computes `41×41` bicubic-upsampled marching-squares MSL pressure contours (`2`/`4 hPa`) and `H`/`L` pressure centers in a Web Worker directly from the cached Open-Meteo wind grid (zero extra API calls).

### Pro Single-Site NEXRAD Level II & TDWR Workstation
- **~205 US Radar Domes:** Live station metadata from `api.weather.gov/radar/stations` (155+ **WSR-88D NEXRAD** + ~45 **FAA TDWR**) backed by an instant 48-station fallback catalog.
- **Browser-Native NEXRAD Level II Engine:** Streams raw binary Archive2 volumes directly from NOAA's public AWS S3 bucket (`unidata-nexrad-level2`), decompresses BZip2 and parses **Message Type 31** radials in a dedicated Web Worker (`level2Worker.ts`), progressively buffering 6–8 scans for 60 FPS animated polar loops.
- **Moments, Tilt & Beam Telemetry:** Renders `REF`, `VEL`, `SRV`, `RHO` (CC), `ZDR`, `SW`, and `PHI` across elevation tilts with 4/3 Earth-radius cursor beam-height telemetry, plus single-site FAA TDWR (`bref1` / `bvel`) via NOAA OpenGeo WMS.
- **Dual-Pane Split View & Terrain-Aware RHI:** Synchronized side-by-side panes for comparing two moments (e.g. `REF` | `VEL` or `SRV` | `CC`), plus interactive **Range-Height Indicator (RHI)** vertical cross-sections with one-click Auto-Slice Core and live Mapterhorn DEM mountain-ridge / beam-blockage profiles.
- **Severe Weather Overlays:** Live IEM **NEXRAD Storm Tracks** (`+15m/+30m/+45m` motion cones, hail size, VIL, Mesocyclone, TVS/ETVS), **GOES-19/18 GLM Lightning** density, **SPC Day 1 Convective Outlooks**, and 24-hour **Local Storm Reports**.

### Global Satellite & Photographic Basemaps
- **Timeline-Synced 60 FPS GPU Satellite:** Multi-constellation routing across **NOAA GOES-19 (East)**, **GOES-18 (West)**, **JMA Himawari-9**, **EUMETSAT Meteosat-11**, and Global composites via UW-Madison SSEC RealEarth. Includes 5 standard bands (**Clouds IR**, **Enhanced IR**, **Global GeoColor**, **Visible**, **Water Vapor 6.2 µm**) and 4 Pro RGBs (**Night Microphysics/Fog**, **Day Convection**, **Fire & Hotspots**, **Air Mass**).
- **4 Basemaps Beneath Labels:** **Vector (Auto)** (calibrated OpenFreeMap Dark / Positron), **Hybrid Satellite** (EOX Sentinel-2 Cloudless 2024 + USGS National Map high-res US aerials with automatic border-cutout stripping), **Earth at Night** (NASA VIIRS Black Marble city lights), and **Live Daily Earth** (NASA GIBS VIIRS NOAA-20 daily true-color snowpack, smoke, dust, and sea ice). All weather renders underneath coastlines, highways, borders, and city labels.

### Dark Sky Hyperlocal Alerts & Optional Closed-App Push
- **Multi-Agency Official Polygons:** Live warning geometries and full readable bulletins from **US NWS**, **Canada ECCC**, and **MET Norway (MetAlerts)** with point-in-polygon click inspection.
- **My Alerts Watchdog (`A`):** Monitors Current Location and saved places with one-tap presets (**Essential**, **Storm Chaser**, **Severe Only**) or custom rules for precipitation onset/intensity, warning tiers, GOES GLM lightning proximity, high wind gusts, freeze alerts, per-place mute, and quiet hours (with extreme-emergency bypass).
- **Optional Closed-App Web Push (`baric-api`):** In addition to instant in-app/OS notifications and Chromium Periodic Background Sync, users can opt into end-to-end encrypted Web Push (RFC 8291 `aes128gcm` + RFC 8292 VAPID `ES256`) for iOS 16.4+ Home Screen PWAs, Android PWAs, and Desktop browsers. See [`worker/README.md`](./worker/README.md) for backend architecture, endpoints, and local failover details.

### PWA, Privacy & Good-Neighbor Design
- **Installable PWA:** `public/sw.js` caches only the same-origin app shell and Vite bundles—never intercepting or delaying live cross-origin meteorological feeds.
- **Privacy-First:** No ads, no tracking cookies, and no user accounts. Preferences, saved locations, and alert rules stay in browser `localStorage`. Opt-outable anonymous error/outage beacons (`baric-api /v1/telemetry`) strip query strings and coordinate decimals and are capped at 8 per session. Closed-app push is strictly opt-in.
- **Good-Neighbor API Usage:** Zero passive requests on idle load for Open-Meteo wind grids, 3D terrain DEMs, HRRR forecasts, SPC/LSR overlays, or historical radar loops—each warms lazily on user interaction, refreshes on visibility-aware jittered timers, and degrades gracefully per agency.

---

## Architecture & Directory Map

```text
baric/
├── index.html                  # App shell, metadata, early theme-color sync
├── vite.config.ts              # Vite 8 + Rolldown chunking (base: './')
├── public/
│   ├── manifest.webmanifest    # PWA manifest, shortcuts & install screenshots
│   └── sw.js                   # App-shell cache, Web Push receiver & Periodic Sync
├── src/
│   ├── App.tsx                 # Top-level state, shortcuts, URL hash sync, worker orchestration
│   ├── components/             # UI chrome & panels
│   │   ├── TopBar.tsx          # Search, region/basemap/3D/layer controls, Settings & feed health
│   │   ├── TimelineDock.tsx    # Past/Future & Level II loop playback controls
│   │   ├── ProDock.tsx         # Composite selector, single-site dome/moment/tilt/3D Vol controls
│   │   ├── SplitRadarPane.tsx  # Synced secondary MapLibre pane for dual-moment comparison
│   │   ├── CrossSectionPanel.tsx # Terrain-aware vertical RHI canvas + hover sync
│   │   ├── LocationDrawer.tsx  # Point weather, 5-min Precip ETA sparkbar, NWS summary & pin save
│   │   ├── AlertCenterPanel.tsx# Dark Sky Watchdog rules, presets, watched places & push toggle
│   │   ├── DarkSkyBanner.tsx   # Top headline alert banner
│   │   ├── AlertDialog.tsx     # Official warning bulletin modal
│   │   ├── StormCellCard.tsx   # NEXRAD storm cell inspector (TVS, Meso, Hail, VIL, motion)
│   │   ├── MeasureBar.tsx      # Geodesic distance, bearing & steering-aware storm ETA bar
│   │   ├── TelemetryBar.tsx    # Live cursor dBZ, beam height, Echo Top, wind & pressure readout
│   │   └── InstallBanner.tsx   # PWA install prompt helper
│   ├── data/
│   │   ├── palettes.ts         # 4 unified precip palettes + polar moment LUTs & agency decoders
│   │   ├── regions.ts          # Quick camera presets (N. America, US, CA, AK, HI, PR, EU, JP, Global)
│   │   └── stations.ts         # 48-station instant fallback + live NWS ~205 radar station loader
│   ├── map/
│   │   ├── RadarMap.tsx        # Primary MapLibre GL JS v6 map & custom WebGL2 layer coordinator
│   │   ├── basemap.ts          # OpenFreeMap styling + EOX / USGS / NASA hybrid basemaps
│   │   ├── terrain3d.ts        # 3D Globe projection, Mapterhorn DEM terrain, sky & 3D buildings
│   │   ├── projectionUniforms.ts # Shared MapLibre v6 globe/Mercator WebGL2 vertex projection helpers
│   │   ├── GpuRadarLayer.ts    # 60 FPS WebGL2 composite radar & optical-flow advection layer
│   │   ├── GpuSatelliteLayer.ts# 60 FPS WebGL2 timeline-synced & wind-advected satellite layer
│   │   ├── StormReliefLayer.ts # WebGL2 3D Echo-Top & stratiform storm canopy relief mesh
│   │   ├── stormReliefLod.ts   # Pitch/zoom hysteresis LOD tile selector for 3D storm relief
│   │   ├── StormColumns3DLayer.ts # WebGL2 3D severe storm pillars & elevated GLM lightning orbs
│   │   └── WindParticleLayer.ts# WebGL2 2,400-ribbon multi-altitude & Stacked 3D wind layer
│   ├── nexrad/
│   │   ├── s3Client.ts         # Browser-direct AWS S3 XML listing for unidata-nexrad-level2
│   │   ├── bzip2.ts            # Pure-TS BZip2 block decompressor for Archive2 chunks
│   │   ├── level2Parser.ts     # NOAA ICD 2620010 Archive2 & Message Type 31 parser
│   │   ├── level2Worker.ts     # Dedicated progressive multi-scan Level II loop Web Worker
│   │   ├── polarMath.ts        # 4/3 Earth-radius beam height & polar coordinate math
│   │   ├── PolarRadarLayer.ts  # WebGL2 native polar sweep & live GPU SRV renderer
│   │   ├── VolumetricRadarLayer.ts # WebGL2 TEXTURE_3D volumetric storm raymarcher
│   │   ├── crossSection.ts     # Multi-tilt RHI vertical cross-section sampler + Auto-Slice Core
│   │   └── terrainProfile.ts   # Mapterhorn Terrarium RGB DEM sampler for RHI terrain blockage
│   ├── providers/
│   │   ├── registry.ts         # Multi-agency radar routing, NOAA/JMA/HRRR timeline builders
│   │   ├── tileHarmonizer.ts   # LRU field/flow cache, baric-tile:// protocol & worker pool
│   │   ├── tileWorker.ts       # Parallel OffscreenCanvas tile harmonizer, flow & Echo-Top decoder
│   │   ├── opticalFlow.ts      # World-aligned 11×11 padded optical flow, advection & HRRR blend
│   │   ├── steeringFlow.ts     # Shared storm-steering vector engine & Bunkers RM estimator
│   │   ├── precipEta.ts        # 5-min upwind radar raycast + 15-min forecast Precip ETA fusion
│   │   ├── echoTops.ts         # NOAA 1 km *_neet_v18 Echo Tops fetcher, LRU cache & sampler
│   │   ├── echoTopsDecoder.ts  # NOAA Echo Tops colormap decoder & smoothing kernel
│   │   ├── satellite.ts        # RealEarth scan catalog, multi-constellation routing & RGB styling
│   │   ├── satelliteWind.ts    # 6×6 wind grid -> 144-byte GPU cloud-advection texture packer
│   │   ├── lightning.ts        # GOES-19/18 GLM Flash Extent Density protocol & 3D peak extractor
│   │   ├── stormTracks.ts      # IEM NEXRAD storm attributes, motion cones & severity classifier
│   │   ├── wind.ts             # Coarse 6×6 Open-Meteo multi-altitude wind & MSLP grid cache
│   │   ├── isobars.ts          # Bicubic marching-squares isobars & H/L pressure center detector
│   │   ├── isobarWorker.ts     # Off-thread Web Worker wrapper for isobar generation
│   │   ├── alerts.ts           # US NWS, Canada ECCC, MET Norway alerts, SPC Day 1 & LSRs
│   │   ├── alertWatchdog.ts    # Hyperlocal rule evaluator, presets, cooldowns & push sync
│   │   ├── weather.ts          # Open-Meteo geocoding/point forecasts + NWS US point summaries
│   │   └── telemetry.ts        # Opt-outable zero-PII error beacons & baric-api health fetcher
│   ├── styles/app.css          # Theme tokens & responsive desktop/mobile glass UI
│   ├── types/radar.ts          # Shared TypeScript domain interfaces
│   └── utils/
│       ├── fetchWithTimeout.ts # Main-thread & worker-safe timeout/AbortSignal fetch & JSON helpers
│       ├── urlState.ts         # Shareable URL hash parser/serializer & clipboard copy helper
│       ├── geoMeasure.ts       # Haversine distance, geodesic line, bearing & storm ETA helpers
│       └── savedLocations.ts   # localStorage persistence for pinned places
└── worker/                     # Optional Cloudflare Worker (`baric-api`) + local Node failover
    ├── README.md               # Worker architecture, endpoints, secrets & failover runbook
    ├── cloudflare.config.ts    # Worker D1, cron (`*/5 * * * *`), domain & Observability config
    ├── schema.sql              # D1 / Node SQLite schema (push, dedupe, health, error aggregates)
    ├── local-server.mjs        # Node.js 22+ `node:sqlite` drop-in Cloudflare Tunnel failover
    └── src/
        ├── index.ts            # HTTP API, 5-min push cron & 15-min synthetic health probes
        └── webpush.ts          # Zero-dependency Web Crypto RFC 8291 + RFC 8292 sender
```

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / pause radar loop (composite or active WSR-88D Level II loop) |
| `←` / `→` | Step backward / forward one frame |
| `/` | Focus location & radar dome search |
| `3` | Toggle 3D mode (terrain, buildings & 3D storm heights) |
| `B` | Cycle basemap (`Vector` → `Satellite` → `Night` → `Live Earth`) |
| `P` | Toggle Pro Mode / open Pro controls |
| `F` | Toggle Future Radar (`+6h` Optical Flow → NOAA HRRR) |
| `W` | Toggle animated Wind Streamlines |
| `C` | Toggle Cloud & Satellite overlay |
| `I` | Toggle Baric Isobars & `H`/`L` pressure centers |
| `T` | Toggle NEXRAD Storm Tracks |
| `L` | Toggle GOES GLM Lightning density |
| `M` | Toggle Distance & Storm ETA ruler |
| `A` | Toggle My Alerts Watchdog panel |
| `V` | Toggle Volumetric 3D NEXRAD raymarcher *(when a WSR-88D dome is selected)* |
| `S` | Toggle Dual-Pane Split View *(when a WSR-88D dome is selected)* |
| `X` | Toggle RHI Vertical Cross-Section tool *(when a WSR-88D dome is selected)* |
| `Esc` | Cancel RHI/Measure tool, dismiss search/panels, or clear pin/cell selection |

---

## URL Hash Deep-Link Parameters

Baric syncs non-default view state to the URL hash (and copies full share links from the top bar) using `src/utils/urlState.ts`:

```text
https://baric.app/#map=6.70/35.333/-97.278&3d=1&p=52&pro=1&dome=KTLX&m=SRV&split=1&m2=REF&vol=1
```

| Parameter | Values | Description |
| --- | --- | --- |
| `map` | `<z>/<lat>/<lon>` | Camera zoom (`2..14`), latitude (`-85..85`), longitude (`-180..180`) |
| `p`, `b` | `0..75`, `-180..180` | Camera pitch (auto-enables 3D when `≥ 5`) and bearing |
| `base` | `vector` \| `satellite` \| `night` \| `earth` | Basemap style |
| `3d`, `exag`, `bldg` | `1\|0`, `0.5..3`, `1\|0` | 3D mode, terrain exaggeration, translucent 3D city buildings |
| `relief`, `est3d` | `1\|0` | US measured 3D Echo-Top relief; estimated 3D relief outside US / on HRRR |
| `pro` | `1\|0` | Pro Mode workstation |
| `mode` | `unified` \| `us-noaa` \| `us-ptype` \| `us-iem` \| `canada-eccc` \| `na-eccc` \| `europe-beta` \| `japan-jma` | Composite radar feed mode |
| `pal` | `atmospheric` \| `nws` \| `radarscope` \| `colorblind` | Unified radar color palette |
| `winter`, `flow`, `bloom`, `f` | `1\|0` | Winter precip types, 60 FPS Liquid Flow, Severe-Core Bloom, Future Radar (`+6h`) |
| `dbz` | `0..50` (steps of `5`) | Pro minimum-dBZ Core Filter threshold |
| `wind`, `iso` | `0\|1\|10m\|850hPa\|250hPa\|stacked`, `1\|0` | Wind streamline layer/altitude (`stacked` enables `3d=1`) and Baric Isobars |
| `sat` | `off` \| `clouds` \| `ir` \| `geocolor` \| `vis` \| `wv` \| `night-fog` \| `convection` \| `fire` \| `airmass` | Satellite band / Pro RGB composite |
| `alerts`, `tracks`, `ltg`, `spc`, `lsr`, `domes`, `rings` | `1\|0` | Warning polygons, storm tracks, GLM lightning, SPC Day 1*, LSRs*, radar domes, range rings (*auto-enables `pro=1`) |
| `dome` | 3–5 char ICAO (e.g. `KLOT`, `TORD`) | Selects single-site US radar dome (auto-enables `pro=1`) |
| `m`, `t` | `REF\|VEL\|SRV\|RHO\|ZDR\|SW\|PHI`, `0.1..25` | Single-site WSR-88D moment and elevation tilt (°) |
| `split`, `m2` | `1\|0`, `<moment>` | Dual-pane split view (auto-enables `pro=1`) and secondary moment |
| `vol`, `vdbz`, `vexag`, `vdens` | `1\|0`, `5..45`, `1..4`, `0.4..1.6` | Volumetric 3D NEXRAD raymarcher (auto-enables `pro=1` & `3d=1`), dBZ cutoff, vertical exaggeration, density |
| `tm` | `bref1` \| `bvel` | FAA TDWR product (reflectivity / velocity) |
| `pin` | `<lat>,<lon>` | Opens location weather & Precip ETA drawer at coordinates |

---

## Local Development, Typechecking & Build

Requires **Node.js 22+** and npm.

```bash
npm install

# Run Vite development server
npm run dev

# Frontend TypeScript check
npm run typecheck

# Production build (tsc -b && vite build -> dist/)
npm run build

# Preview production bundle locally
npm run preview
```

Deploy `dist/` to GitHub Pages, Cloudflare Pages, Netlify, or any static host—`vite.config.ts` sets `base: './'` so it works identically from root domains and subpaths.

### Optional Cloudflare Worker (`baric-api`)
```bash
npm run typecheck:worker
npm run build:worker
```
See [`worker/README.md`](./worker/README.md) for Cloudflare D1 setup, VAPID secrets, API endpoints, Observability, and local Node.js 22+ Cloudflare Tunnel failover.

---

## Public Data Sources & Attributions

All meteorological and cartographic feeds below are verified directly against `src/` and fetched straight from public endpoints:

| Provider | Feeds Used | Endpoint(s) |
| --- | --- | --- |
| **NOAA / NWS OpenGeo** | US 1 km QC Reflectivity (`*_bref_qcd`), Precip Type (`*_pcpn_typ`), 1 km Enhanced Echo Tops (`*_neet_v18`) for CONUS/AK/HI/PR; single-site FAA TDWR WMS (`bref1`/`bvel`) | `opengeo.ncep.noaa.gov` |
| **NOAA / NSF Unidata Open Data (AWS S3)** | Raw WSR-88D NEXRAD Level II Archive2 binary volumes | `unidata-nexrad-level2.s3.amazonaws.com` |
| **Environment and Climate Change Canada (ECCC)** | MSC GeoMet 1 km Rain (`RADAR_1KM_RRAI`) & Dual-Pol Surface Precip Type (`Radar_1km_SfcPrecipType`) WMS; Canada OGC weather warnings & watches | `geo.weather.gc.ca`, `api.weather.gc.ca` |
| **Iowa Environmental Mesonet (IEM)** | NOAA HRRR 3 km reflectivity/precip-type tiles (`REFP`/`REFD`) & model init metadata, NEXRAD N0Q tiles, live NEXRAD storm attributes (`nexrad_attr.geojson`), 24h Local Storm Reports (`lsr.geojson`) | `mesonet.agron.iastate.edu` |
| **National Weather Service & NOAA MapServer** | Active US warning polygons, radar station catalog, US point forecasts, SPC Day 1 Convective Outlooks | `api.weather.gov`, `mapservices.weather.noaa.gov` |
| **UW-Madison SSEC RealEarth** | Multi-constellation satellite tiles & scan catalog (NOAA GOES-19/18 ABI, JMA Himawari-9, EUMETSAT Meteosat-11, Global IR/WV/Vis), GOES-19/18 GLM Flash Extent Density, NOAA CPC CMORPH2 8 km global precip fallback | `realearth.ssec.wisc.edu` |
| **Deutscher Wetterdienst (DWD)** | Germany / Central Europe WN-Produkt WMS radar (`dwd:WN-Produkt`) | `maps.dwd.de` |
| **KNMI (Royal Netherlands Met. Institute)** | Netherlands / Benelux ADAGUC WMS radar (`RAD_NL25_PCP_CM`) | `geoservices.knmi.nl` |
| **Finnish Meteorological Institute (FMI)** | Finland / Northern Europe WMS radar (`Radar:suomi_rr_eureffin`) | `openwms.fmi.fi` |
| **Japan Meteorological Agency (JMA)** | 250 m 5-min High-Resolution Precipitation Nowcast tiles & target-time manifest | `www.jma.go.jp` |
| **MET Norway (MetAlerts)** | Norway & Nordic marine English CAP weather warnings | `api.met.no` |
| **Open-Meteo** | Global geocoding, point & 15-min forecasts, multi-altitude wind grids (`10 m`, `850`/`700`/`500`/`250 hPa`), and MSL pressure *(free for non-commercial open projects)* | `api.open-meteo.com`, `geocoding-api.open-meteo.com` |
| **OpenFreeMap** | Free OpenMapTiles vector styles (`dark`, `positron`) & 3D building footprints | `tiles.openfreemap.org` |
| **Mapterhorn** | Global Terrarium RGB WebP elevation DEM tiles (3D terrain, hillshade & RHI elevation profiles) | `tiles.mapterhorn.com` |
| **EOX IT Services GmbH** | Sentinel-2 Cloudless 2024 global imagery (Copernicus Sentinel data) | `tiles.maps.eox.at` |
| **USGS National Map** | High-resolution public-domain US aerial imagery (`USGSImageryOnly`) | `basemap.nationalmap.gov` |
| **NASA GIBS / Earth Observatory** | VIIRS Black Marble (`Earth at Night`) & daily VIIRS NOAA-20 Corrected Reflectance (`Live Daily Earth`) | `gibs.earthdata.nasa.gov` |
