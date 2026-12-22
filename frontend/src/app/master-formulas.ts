import { columnName, columnNumber, compile, evaluate } from "./formula-engine";
// Templates store @ instead of a row number so sorting never changes a precedent.
export interface FormulaCatalog {
  rates?: Record<string, string>;
  security?: Record<string, string>;
}
export interface FormulaRule {
  key: string;
  letter: string;
  inputs: string[];
  expression: string;
  help: string;
}
export interface FormulaResult { value: string; warning?: string }
const rules: FormulaRule[] = [
  {key: "ship_date", letter: "I", inputs: ["F","G","H"], expression: "=FECHA(H@;G@;F@)", help: "Fecha de año, mes y día"},
  {key: "master.usd_standard_cost", letter: "Z", inputs: ["O","P","G"],
    expression: '=SI(P@="MXN";O@/BUSCARV(G@;BD!R:S;2;0);0)', help: "Costo en USD con el tipo de cambio del mes en BD"},
  {key: "master.scs_security_status", letter: "AA", inputs: ["R"],
    expression: "=BUSCARV(R@;'SC SAF S'!B:C;2;0)", help: "Estatus del transportista en SC SAF S"},
  {key: "master.ocean_bl", letter: "AE", inputs: ["T"], expression: "=T@", help: "Copia el BL de T"},
];
export function masterRules(code?: string) {
  const count: Record<string,number> = {ANDREA: 4, DENI: 4, MAG: 3, NAT: 3, ALEXA: 1};
  return rules.slice(0, code && Object.hasOwn(count, code) ? count[code] : 0);
}
export const formulaKey = (rule: FormulaRule) => "master.fx_" + rule.letter.toLowerCase();
export function formulaAt(expression: string, row: number) {
  return expression.replace(/"(?:[^"]|"")*"|@/g, token => token === "@" ? String(row) : token);
}
export function parseFormula(raw: string, row: number, rule: FormulaRule): string {
  if (raw.length > 256 || /[\r\n]/.test(raw)) throw Error("Usa una fórmula de hasta 256 caracteres.");
  const expression = raw.replace(/"(?:[^"]|"")*"|\$?[A-Za-z]+\$?\d+|@/g, token => {
    if (token.startsWith('"')) return token;
    const match = /^(\$?[A-Za-z]+)(\$?)(\d+)$/.exec(token);
    if (!match) throw Error("Referencia de celda inválida.");
    return match[1].toUpperCase() + (!match[2] && Number(match[3]) === row ? "@" : match[2]+match[3]);
  });
  const compact = expression.toUpperCase().replace(/\s/g,"").replaceAll(",", ";")
    .replace("VLOOKUP(", "BUSCARV(").replace("IF(", "SI(").replace("DATE(", "FECHA(")
    .replace("(BUSCARV(G@;BD!R:S;2;0))", "BUSCARV(G@;BD!R:S;2;0)");
  if (compact === rule.expression.replace(/\s/g,"") || (rule.letter === "I" && compact === "=F@&-G@&-H@")) return "auto";
  return expression;
}
type Read = (letter: string) => string;
function numeric(value: string) {
  const text = value.trim().replace(/^\$\s*/, "").replace(/,(?=\d{3}(?:,|\.|$))/g, "");
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text) || !Number.isFinite(Number(text))) throw Error("Se necesita un número válido.");
  return Number(text);
}
function decimal(value: number) {
  if (!Number.isFinite(value)) throw Error("El resultado está fuera de rango.");
  return String(Number(value.toPrecision(15)));
}

export function calculate(rule: FormulaRule, mode: string, read: Read, catalog: FormulaCatalog): FormulaResult {
  if (mode !== "auto") return {value:evaluate(compile(formulaAt(mode,1)), {row:1,col:columnNumber(rule.letter)}, a=>read(columnName(a.col)))};
  const blank = {value: ""};
  switch (rule.letter) {
    case "I": {
      const parts = ["H","G","F"].map(c => read(c).trim().replace(/\.0+$/, ""));
      if (parts.some(v => !v)) return blank;
      const [y,m,d] = parts;
      const iso = [y.length === 2 ? "20"+y : y,m.padStart(2,"0"),d.padStart(2,"0")].join("-");
      const date = new Date(iso+"T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || !Number.isFinite(+date) || date.toISOString().slice(0,10) !== iso)
        return {...blank, warning:"Revisa el día, mes y año de F, G y H."};
      return {value: iso};
    }
    case "Z": {
      const currency = read("P").trim().toUpperCase();
      if (!currency) return blank;
      if (currency === "USD") return {value:"0"};
      if (currency !== "MXN") return {...blank, warning:"Selecciona MXN o USD en P."};
      if (!read("O") || !read("G")) return blank;
      const month = String(Number(read("G")));
      const rate = Number(catalog.rates?.[month]);
      if (!(rate > 0 && Number.isFinite(rate))) return {...blank, warning:"Falta el tipo de cambio del mes en BD (R y S)."};
      try { return {value:decimal(numeric(read("O")) / rate)}; }
      catch { return {...blank, warning:"Revisa el importe de O."}; }
    }
    case "AA": {
      const name = read("R").trim().toUpperCase();
      if (!name) return blank;
      const values = catalog.security ?? {};
      return Object.hasOwn(values,name) ? {value:values[name]} : {...blank, warning:"Sin estatus para este transportista en SC SAF S."};
    }
    default: return {value:read("T")};
  }
}
