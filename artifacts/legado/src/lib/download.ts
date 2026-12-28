import { getAuthHeaders } from "@/hooks/use-auth";

/** Descarga un archivo de la API con la sesión del usuario. Lanza un Error con el mensaje del servidor. */
export async function downloadFile(url: string, filename: string, init: RequestInit = {}): Promise<void> {
  const res = await fetch(url, { ...init, headers: { ...getAuthHeaders(), ...(init.headers as Record<string, string> | undefined) } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "No se pudo descargar el archivo");
  const objectUrl = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}
