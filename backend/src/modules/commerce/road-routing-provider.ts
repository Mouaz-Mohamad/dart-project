// DART CODE GUIDE | backend/src/modules/commerce/road-routing-provider.ts
// الغرض: عزل مزود الطرق الحقيقي عن الواجهة؛ الخريطة تطلب Road Geometry من Backend فقط.

export interface RoadRoutePoint {
  latitude: number;
  longitude: number;
}

export interface RoadRouteSegment {
  fromIndex: number;
  toIndex: number;
  geometry: Array<[number, number]>;
}

export interface RoadRouteResult {
  provider: "osrm";
  geometry: Array<[number, number]>;
  segments: RoadRouteSegment[];
}

const MAX_PROVIDER_WAYPOINTS = 20;
const PROVIDER_TIMEOUT_MS = 8_000;

function providerBaseUrl(): string {
  return String(process.env.DART_ROUTING_PROVIDER_URL || "https://router.project-osrm.org")
    .trim()
    .replace(/\/+$/, "");
}

function appendGeometry(
  target: Array<[number, number]>,
  coordinates: unknown,
): void {
  if (!Array.isArray(coordinates)) return;
  for (const point of coordinates) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const longitude = Number(point[0]);
    const latitude = Number(point[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    const normalized: [number, number] = [latitude, longitude];
    const last = target[target.length - 1];
    if (last && last[0] === normalized[0] && last[1] === normalized[1]) continue;
    target.push(normalized);
  }
}

function legGeometry(leg: unknown): Array<[number, number]> {
  if (!leg || typeof leg !== "object") return [];
  const steps = (leg as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const geometry: Array<[number, number]> = [];
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const stepGeometry = (step as { geometry?: { coordinates?: unknown } }).geometry;
    appendGeometry(geometry, stepGeometry?.coordinates);
  }
  return geometry;
}

async function fetchChunk(
  points: RoadRoutePoint[],
  offset: number,
): Promise<RoadRouteSegment[]> {
  const coordinates = points
    .map((point) => `${point.longitude},${point.latitude}`)
    .join(";");
  const url = new URL(`${providerBaseUrl()}/route/v1/driving/${coordinates}`);
  url.searchParams.set("overview", "false");
  url.searchParams.set("geometries", "geojson");
  url.searchParams.set("steps", "true");
  url.searchParams.set("continue_straight", "true");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error("Route Provider Unavailable");
    const payload = await response.json() as { routes?: Array<{ legs?: unknown[] }> };
    const legs = payload.routes?.[0]?.legs;
    if (!Array.isArray(legs) || legs.length !== points.length - 1) {
      throw new Error("Route Provider Unavailable");
    }
    return legs.map((leg, index) => {
      const geometry = legGeometry(leg);
      if (geometry.length < 2) throw new Error("Route Provider Unavailable");
      return {
        fromIndex: offset + index,
        toIndex: offset + index + 1,
        geometry,
      };
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function calculateRoadRoute(points: RoadRoutePoint[]): Promise<RoadRouteResult> {
  if (points.length < 2 || points.length > 100) {
    throw new Error("Road route requires between 2 and 100 points");
  }
  for (const point of points) {
    if (
      !Number.isFinite(point.latitude) ||
      !Number.isFinite(point.longitude) ||
      point.latitude < -90 ||
      point.latitude > 90 ||
      point.longitude < -180 ||
      point.longitude > 180
    ) {
      throw new Error("Road route contains invalid coordinates");
    }
  }

  const segments: RoadRouteSegment[] = [];
  for (let start = 0; start < points.length - 1; start += MAX_PROVIDER_WAYPOINTS - 1) {
    const chunk = points.slice(start, Math.min(start + MAX_PROVIDER_WAYPOINTS, points.length));
    if (chunk.length < 2) break;
    segments.push(...await fetchChunk(chunk, start));
  }
  if (segments.length !== points.length - 1) {
    throw new Error("Route Provider Unavailable");
  }

  const geometry: Array<[number, number]> = [];
  for (const segment of segments) {
    for (const point of segment.geometry) {
      const last = geometry[geometry.length - 1];
      if (last && last[0] === point[0] && last[1] === point[1]) continue;
      geometry.push(point);
    }
  }
  if (geometry.length < 2) throw new Error("Route Provider Unavailable");
  return { provider: "osrm", geometry, segments };
}

// Per-instance, bounded read-through cache. It is a geometry optimization, never
// an authorization cache: callers must validate trip ownership before entering.
const roadCache = new Map<string, { origin: RoadRoutePoint; until: number; value: Promise<RoadRouteResult>; geometry?: Array<[number, number]> }>();

export function distanceToRoadMeters(point: RoadRoutePoint, geometry: Array<[number, number]>): number {
  const scaleY = 111320, scaleX = scaleY * Math.cos(point.latitude * Math.PI / 180);
  let minimum = Infinity;
  for (let i = 1; i < geometry.length; i++) {
    const a = geometry[i - 1]!, b = geometry[i]!;
    const ax = (a[1] - point.longitude) * scaleX, ay = (a[0] - point.latitude) * scaleY;
    const bx = (b[1] - point.longitude) * scaleX, by = (b[0] - point.latitude) * scaleY;
    const dx = bx - ax, dy = by - ay, length = dx * dx + dy * dy;
    const t = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
    minimum = Math.min(minimum, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return minimum;
}

export async function fetchRoadRoute(points: RoadRoutePoint[], cacheScope = "provided-coordinates"): Promise<RoadRouteResult> {
  if (points.length < 2 || points.length > 100 || points.some(point =>
    !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) ||
    Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180)) throw new Error("Road route contains invalid coordinates");
  const key = JSON.stringify([providerBaseUrl(), cacheScope, points.slice(1)]), origin = points[0]!;
  const cached = roadCache.get(key);
  const near = cached?.geometry ? distanceToRoadMeters(origin, cached.geometry) <= 120 : cached &&
    Math.hypot(origin.latitude - cached.origin.latitude, origin.longitude - cached.origin.longitude) * 111320 <= 120;
  if (cached && near && cached.until > Date.now()) return cached.value;
  for (const [oldKey, entry] of roadCache) if (entry.until <= Date.now()) roadCache.delete(oldKey);
  if (roadCache.size >= 32) roadCache.delete(roadCache.keys().next().value!);
  const entry: { origin: RoadRoutePoint; until: number; value: Promise<RoadRouteResult>; geometry?: Array<[number, number]> } = {
    origin, until: Date.now() + 60000, value: calculateRoadRoute(points),
  };
  roadCache.set(key, entry);
  try {
    const result = await entry.value;
    entry.geometry = result.geometry;
    entry.until = Date.now() + 60000;
    if (result.geometry.length > 10000 && roadCache.get(key) === entry) roadCache.delete(key);
    return result;
  } catch (error) {
    if (roadCache.get(key) === entry) roadCache.delete(key);
    throw error;
  }
}
