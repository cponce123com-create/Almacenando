/**
 * Los enlaces de Drive (/file/d/ID/view) abren una página, no una imagen.
 * Devuelve una dirección que sí se puede usar en <img>.
 */
export function photoSrc(url: string, width = 1200): string {
  const id = url.match(/drive\.google\.com\/(?:file\/)?d\/([\w-]+)/)?.[1];
  return id ? `https://drive.google.com/thumbnail?id=${id}&sz=w${width}` : url;
}
