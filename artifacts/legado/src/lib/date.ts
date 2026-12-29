/** Fecha de hoy en Perú (YYYY-MM-DD). `toISOString()` usa UTC y desde las 7 p. m. ya devuelve mañana. */
export function todayPeru(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Lima", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

const DAY = 86_400_000;
/** "2026-12-28" → "28/12", con el año si no es el actual. */
function shortDate(date: string): string {
  const [year, month, day] = date.split("-");
  return year === todayPeru().slice(0, 4) ? `${day}/${month}` : `${day}/${month}/${year}`;
}

/**
 * Momento de un conteo: "Hoy 10:15 am", "Ayer 5:40 pm", "26/12 9:05 am".
 * Si la fecha del conteo se puso a mano y es otro día, manda esa fecha, sin hora.
 */
export function momentLabel(iso: string | null | undefined, date?: string | null): string {
  const moment = new Date(iso ?? "");
  if (Number.isNaN(moment.getTime())) return date ? shortDate(date) : "Sin fecha";
  const day = todayPeru(moment);
  if (date && date !== day) return shortDate(date);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: "America/Lima", hour: "numeric", minute: "2-digit" }).format(moment).replace(/\s/g, " ").toLowerCase();
  if (day === todayPeru()) return `Hoy ${time}`;
  if (day === todayPeru(new Date(Date.now() - DAY))) return `Ayer ${time}`;
  return `${shortDate(day)} ${time}`;
}
