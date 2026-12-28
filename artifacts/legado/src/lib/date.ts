/** Fecha de hoy en Perú (YYYY-MM-DD). `toISOString()` usa UTC y desde las 7 p. m. ya devuelve mañana. */
export function todayPeru(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}
