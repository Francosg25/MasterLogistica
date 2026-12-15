const integers = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 0 });

// Monetary values in the ledger have four decimal places.
export function amountUnits(value = "0"): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(4, "0").slice(0, 4));
}

export function formatUnits(units: bigint) {
  const value = units < 0n ? -units : units;
  const fraction = String(value % 10000n).padStart(4, "0").replace(/0+$/, "").padEnd(2, "0");
  return (units < 0n ? "-" : "") + integers.format(value / 10000n) + "." + fraction;
}

export function money(value: unknown) {
  const text = String(value ?? "0");
  return /^-?[0-9]+(?:\.[0-9]+)?$/.test(text) ? formatUnits(amountUnits(text)) : "—";
}

export function dateTime(value: string) {
  return new Date(value).toLocaleString("es-MX", { timeZone: "America/Mexico_City" });
}

export function calendarDate(value?: string) {
  return value ? value.slice(0, 10).split("-").reverse().join("/") : "—";
}
