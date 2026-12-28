/**
 * El servidor de Render trabaja en UTC: desde las 7 p. m. en Perú,
 * `toISOString()` ya devuelve el día siguiente. Las fechas de operación del
 * almacén deben salir siempre de aquí.
 */
export function todayPeru(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** True si el texto es una fecha real con formato YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
