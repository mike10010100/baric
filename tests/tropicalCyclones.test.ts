import { describe, expect, it } from 'vitest';
import {
  classifyTropicalWindKt,
  inferCycloneBasin,
  parseGdacsCycloneGeometry,
  parseGdacsEventList,
  parseNhcOutlooks,
  parseNhcStormSlot,
} from '../src/providers/tropicalCyclones';

describe('tropicalCyclones provider', () => {
  it('classifies Saffir-Simpson wind knot thresholds accurately', () => {
    expect(classifyTropicalWindKt(25).category).toBe('TD');
    expect(classifyTropicalWindKt(50).category).toBe('TS');
    expect(classifyTropicalWindKt(70).category).toBe('C1');
    expect(classifyTropicalWindKt(90).category).toBe('C2');
    expect(classifyTropicalWindKt(105).category).toBe('C3');
    expect(classifyTropicalWindKt(125).category).toBe('C4');
    expect(classifyTropicalWindKt(145).category).toBe('C5');
  });

  it('infers tropical cyclone basins worldwide', () => {
    expect(inferCycloneBasin(24, -75)).toBe('Atlantic');
    expect(inferCycloneBasin(16, -115)).toBe('East Pacific');
    expect(inferCycloneBasin(22, 130)).toBe('Western Pacific');
    expect(inferCycloneBasin(-15.3, -148.9)).toBe('South Pacific');
    expect(inferCycloneBasin(-18, 65)).toBe('South Indian');
  });

  it('parses NHC official slot points, forecast track, 5-day cone, and watch/warning lines', () => {
    const pts: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-82.4, 24.8] },
          properties: {
            stormname: 'Milton',
            stormtype: 'Hurricane',
            basin: 'AL',
            maxwind: 130,
            gust: 155,
            mslp: 928,
            datelbl: '5:00 PM Tue',
            advisnum: '14',
          },
        },
      ],
    };
    const cone: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-83, 24],
                [-81, 24],
                [-81, 27],
                [-83, 27],
                [-83, 24],
              ],
            ],
          },
          properties: { stormname: 'Milton' },
        },
      ],
    };
    const track: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-82.4, 24.8],
              [-81.2, 27.5],
            ],
          },
          properties: { stormname: 'Milton' },
        },
      ],
    };
    const watches: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-82.7, 27.5],
              [-82.2, 26.5],
            ],
          },
          properties: { tcww: 'HWR' },
        },
      ],
    };

    const res = parseNhcStormSlot('Atlantic', 'AT1', pts, track, cone, watches);
    expect(res.storm?.name).toBe('Milton');
    expect(res.storm?.category).toBe('C4');
    expect(res.storm?.pressureHpa).toBe(928);
    expect(res.cones).toHaveLength(1);
    expect(res.tracks).toHaveLength(1);
    expect(res.watches[0]?.properties?.color).toBe('#ef4444');
  });

  it('parses GDACS active cyclones and separates forecast cones, track lines, and wind swaths', () => {
    const list: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-148.9, -15.3] },
          properties: {
            eventid: 1001357,
            eventname: 'ZITA-26',
            iscurrent: 'true',
            severitydata: { severity: 120.4, severitytext: 'Tropical Storm (120 km/h)' },
            htmldescription: 'Tropical Cyclone ZITA-26 in French Polynesia.',
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-165, -10] },
          properties: { eventid: 1001356, eventname: 'OLD-26', iscurrent: 'false' },
        },
      ],
    };
    const storms = parseGdacsEventList(list);
    expect(storms).toHaveLength(1);
    expect(storms[0].name).toBe('ZITA-26');
    expect(storms[0].category).toBe('C1'); // 120.4 km/h ≈ 65 kt

    const geom: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-149, -15],
                [-147, -15],
                [-147, -17],
                [-149, -15],
              ],
            ],
          },
          properties: { Class: 'Poly_Cones' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [-148.9, -15.3],
              [-147.5, -16.8],
            ],
          },
          properties: { Class: 'Line_Line_0' },
        },
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-149, -15],
                [-148, -15],
                [-148, -16],
                [-149, -15],
              ],
            ],
          },
          properties: { Class: 'Poly_Red' },
        },
      ],
    };
    const parsedGeom = parseGdacsCycloneGeometry(storms[0], geom);
    expect(parsedGeom.cones).toHaveLength(1);
    expect(parsedGeom.tracks).toHaveLength(1);
    expect(parsedGeom.windRadii).toHaveLength(1);
  });

  it('parses NHC 7-day tropical weather outlooks', () => {
    const raw: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [-60, 12],
                [-50, 12],
                [-50, 18],
                [-60, 12],
              ],
            ],
          },
          properties: { basin: 'Atlantic', prob7day: '80%', risk7day: 'High' },
        },
      ],
    };
    const out = parseNhcOutlooks(raw);
    expect(out).toHaveLength(1);
    expect(out[0]?.properties?.color).toBe('#ef4444');
  });
});
