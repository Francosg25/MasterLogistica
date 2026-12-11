// Only XML, small layouts and PDF names leave the browser. The shared folder is read-only.
export interface WeekFile { path: string; content?: string }

export async function readPaidWeek(files: File[]): Promise<WeekFile[]> {
  const { unzipSync } = await import("fflate");
  const records: WeekFile[] = [];
  const paths = new Set<string>();
  let bytes = 0, entries = 0, expanded = 0;
  const mb = 1024 * 1024;
  function inspect(path: string, size: number, depth: number): boolean {
    const parts = path.split("/");
    if (parts.includes("..") || path.startsWith("/") || path.includes("\\") || path.length > 1000)
      throw new Error("La semana contiene una ruta de archivo inválida.");
    if (++entries > 12000) throw new Error("Selecciona una sola semana, con hasta 12,000 archivos.");
    if (/\.pdf$/i.test(path)) {
      if (!paths.has(path)) { paths.add(path); records.push({path}); }
      return false;
    }
    if (/\.zip$/i.test(path)) {
      if (depth > 2 || size > 160 * mb) throw new Error("El paquete supera el límite de lectura por semana.");
    } else if (/\.(xml|xlsx)$/i.test(path)) {
      if (size > 10 * mb) throw new Error("Un XML o layout supera 10 MB. Revisa el archivo de la semana.");
      bytes += size;
      if (bytes > 10 * mb) throw new Error("El lote supera 10 MB de XML y layouts. Selecciona las carpetas por empresa.");
    } else return false;
    expanded += size;
    if (expanded > 400 * mb) throw new Error("El contenido de los paquetes supera 400 MB.");
    return true;
  }
  function add(path: string, data: Uint8Array, depth: number) {
    if (/\.zip$/i.test(path)) {
      const kept = unzipSync(data, {filter: entry => inspect(path + "/" + entry.name, entry.originalSize, depth + 1)});
      for (const [name, content] of Object.entries(kept)) add(path + "/" + name, content, depth + 1);
      return;
    }
    if (paths.has(path)) return;
    paths.add(path);
    let binary = "";
    for (let i = 0; i < data.length; i += 32768) binary += String.fromCharCode(...data.subarray(i, i + 32768));
    records.push({path, content: btoa(binary)});
  }
  for (const file of files) {
    const path = file.webkitRelativePath || file.name;
    if (inspect(path, file.size, 0)) add(path, new Uint8Array(await file.arrayBuffer()), 0);
  }
  if (!records.some(file => /\.(pdf|xml)$/i.test(file.path))) throw new Error("La semana debe contener facturas XML o PDF.");
  return records;
}
