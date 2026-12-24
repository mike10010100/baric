import type { SavedLocation } from '../types/radar';

const SAVED_LOCATIONS_KEY = 'baric:saved-locations';
const MAX_SAVED_LOCATIONS = 8;

function isValidSaved(item: unknown): item is SavedLocation {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    r.name.trim().length > 0 &&
    typeof r.lat === 'number' &&
    Number.isFinite(r.lat) &&
    Math.abs(r.lat) <= 85 &&
    typeof r.lon === 'number' &&
    Number.isFinite(r.lon) &&
    Math.abs(r.lon) <= 180
  );
}

export function loadSavedLocations(): SavedLocation[] {
  try {
    const raw = localStorage.getItem(SAVED_LOCATIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidSaved).slice(0, MAX_SAVED_LOCATIONS);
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
  return list.find(
    (s) => Math.abs(s.lat - lat) < 0.045 && Math.abs(s.lon - lon) < 0.045,
  );
}

export function toggleSavedLocationInList(
  list: SavedLocation[],
  candidate: { name: string; lat: number; lon: number },
): { next: SavedLocation[]; saved: boolean } {
  const existing = findMatchingSavedLocation(list, candidate.lat, candidate.lon);
  if (existing) {
    const next = list.filter((s) => s.id !== existing.id);
    persistSavedLocations(next);
    return { next, saved: false };
  }
  const cleanName = candidate.name.trim() || `${candidate.lat.toFixed(2)}, ${candidate.lon.toFixed(2)}`;
  const entry: SavedLocation = {
    id: `${candidate.lat.toFixed(3)},${candidate.lon.toFixed(3)}`,
    name: cleanName,
    lat: candidate.lat,
    lon: candidate.lon,
    savedAtMs: Date.now(),
  };
  const next = [entry, ...list].slice(0, MAX_SAVED_LOCATIONS);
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
