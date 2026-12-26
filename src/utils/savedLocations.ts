import type { SavedLocation } from '../types/radar';

const SAVED_LOCATIONS_KEY = 'baric:saved-locations';
const MAX_SAVED_LOCATIONS = 8;

function sanitizeSaved(item: unknown): SavedLocation | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const r = item as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    typeof r.name !== 'string' ||
    typeof r.lat !== 'number' ||
    typeof r.lon !== 'number'
  ) {
    return null;
  }
  const id = r.id.trim().slice(0, 64);
  const name = r.name.trim().slice(0, 80);
  if (
    !id ||
    !name ||
    !Number.isFinite(r.lat) ||
    Math.abs(r.lat) > 85 ||
    !Number.isFinite(r.lon) ||
    Math.abs(r.lon) > 180
  ) {
    return null;
  }
  const savedAtMs =
    typeof r.savedAtMs === 'number' && Number.isFinite(r.savedAtMs) && r.savedAtMs > 0
      ? r.savedAtMs
      : Date.now();
  return { id, name, lat: r.lat, lon: r.lon, savedAtMs };
}

export function loadSavedLocations(): SavedLocation[] {
  try {
    const raw = localStorage.getItem(SAVED_LOCATIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SavedLocation[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const clean = sanitizeSaved(item);
      if (!clean || seen.has(clean.id)) continue;
      seen.add(clean.id);
      out.push(clean);
      if (out.length >= MAX_SAVED_LOCATIONS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function persistSavedLocations(list: SavedLocation[]): void {
  try {
    localStorage.setItem(
      SAVED_LOCATIONS_KEY,
      JSON.stringify(list.slice(0, MAX_SAVED_LOCATIONS)),
    );
  } catch {
    // Ignore restricted/quota storage contexts
  }
}

export function findMatchingSavedLocation(
  list: SavedLocation[],
  lat: number,
  lon: number,
): SavedLocation | undefined {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  return list.find(
    (s) => Math.abs(s.lat - lat) < 0.045 && Math.abs(s.lon - lon) < 0.045,
  );
}

export function toggleSavedLocationInList(
  list: SavedLocation[],
  candidate: { name: string; lat: number; lon: number },
): { next: SavedLocation[]; saved: boolean } {
  if (
    !Number.isFinite(candidate.lat) ||
    !Number.isFinite(candidate.lon) ||
    Math.abs(candidate.lat) > 85 ||
    Math.abs(candidate.lon) > 180
  ) {
    return { next: list, saved: false };
  }
  const existing = findMatchingSavedLocation(list, candidate.lat, candidate.lon);
  if (existing) {
    const next = list.filter((s) => s.id !== existing.id);
    persistSavedLocations(next);
    return { next, saved: false };
  }
  const cleanName =
    (candidate.name.trim() || `${candidate.lat.toFixed(2)}, ${candidate.lon.toFixed(2)}`).slice(
      0,
      80,
    );
  const entry: SavedLocation = {
    id: `${candidate.lat.toFixed(3)},${candidate.lon.toFixed(3)}`,
    name: cleanName,
    lat: candidate.lat,
    lon: candidate.lon,
    savedAtMs: Date.now(),
  };
  const next = [entry, ...list.filter((s) => s.id !== entry.id)].slice(0, MAX_SAVED_LOCATIONS);
  persistSavedLocations(next);
  return { next, saved: true };
}

export function removeSavedLocationFromList(
  list: SavedLocation[],
  id: string,
): SavedLocation[] {
  const next = list.filter((s) => s.id !== id);
  persistSavedLocations(next);
  return next;
}
