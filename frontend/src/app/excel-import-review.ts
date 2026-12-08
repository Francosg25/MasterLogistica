type CsvCell = string | number | null;

export function readWorkbookBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("No se pudo leer el archivo."));
    reader.readAsDataURL(file);
  });
}

export function importSearchKey(value: string): string {
  return value.normalize("NFKC").replace(/\s/g, "").toUpperCase();
}

function csvCell(cell: CsvCell): string {
  const text = String(cell ?? "");
  // Text from a workbook can start with a formula marker. Keep it as text in Excel.
  const formula = typeof cell === "string" && (
    /^[\t\r\n]/.test(text) || /^[=+\-@]/.test(text.normalize("NFKC").trimStart())
  );
  const value = formula ? "'" + text : text;
  return '"' + value.replaceAll('"', '""') + '"';
}

export function downloadReviewCsv(filename: string, rows: readonly (readonly CsvCell[])[]): void {
  const csv = "\uFEFF" + rows.map(row => row.map(csvCell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
