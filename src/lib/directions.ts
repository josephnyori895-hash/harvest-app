// Google Maps directions links. A route ("dir") is what a visitor needs when
// they ask for directions, not a pin dropped on the church compound, so every
// caller gets turn-by-turn guidance from wherever they are.
//
// Coordinates are preferred when the office saved them, because a name alone
// can land on the wrong side of town; a written address is the fallback, and a
// target with neither must not produce a link that opens an empty map.

export type DirectionTarget = {
  lat?: number | string | null
  lng?: number | string | null
  address?: string | null
  /** Extra context appended to a bare place name, e.g. "Nyeri, Kenya". */
  context?: string
}

const coordsOf = (target: DirectionTarget): [number, number] | null => {
  const lat = Number(target.lat)
  const lng = Number(target.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  // 0,0 means "no coordinate was ever saved" — never send anyone to the Gulf of Guinea.
  if (lat === 0 && lng === 0) return null
  return [lat, lng]
}

export function directionsHref(target: DirectionTarget): string {
  const coords = coordsOf(target)
  if (coords) return `https://www.google.com/maps/dir/?api=1&destination=${coords[0]},${coords[1]}`
  const place = String(target.address || '').trim()
  if (!place) return ''
  const query = target.context ? `${place}, ${target.context}` : place
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(query)}`
}
