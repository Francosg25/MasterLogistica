// Only same-row references and the two named master lookups are supported.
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
const strings = /"(?:[^"]|"")*"/g;
export function formulaAt(expression: string, row: number) {
  return expression.replace(/"(?:[^"]|"")*"|@/g, token => token === "@" ? String(row) : token);
}
export function parseFormula(raw: string, row: number, rule: FormulaRule): string {
  if (raw.length > 256 || /[\r\n]/.test(raw)) throw Error("Usa una fórmula de hasta 256 caracteres.");
  const expression = raw.replace(/"(?:[^"]|"")*"|[A-Za-z]+\d+|@/g, token => {
    if (token.startsWith('"')) return token;
    const match = /^([A-Za-z]+)(\d+)$/.exec(token);
    if (!match || Number(match[2]) !== row) throw Error("Usa celdas de la misma fila, por ejemplo T" + row + ".");
    return match[1].toUpperCase() + "@";
  });
  const compact = expression.toUpperCase().replace(/\s/g,"").replaceAll(",", ";")
    .replace("VLOOKUP(", "BUSCARV(").replace("IF(", "SI(").replace("DATE(", "FECHA(")
    .replace("(BUSCARV(G@;BD!R:S;2;0))", "BUSCARV(G@;BD!R:S;2;0)");
  if (compact === rule.expression.replace(/\s/g,"") || (rule.letter === "I" && compact === "=F@&-G@&-H@")) return "auto";
  return expression;
}
export function precedents(rule: FormulaRule, mode: string) {
  return mode === "auto" ? rule.inputs : Array.from(mode.replace(strings,"").matchAll(/([A-Z]+)@/g), m => m[1]);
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

// Bounded expression grammar, no JavaScript evaluation, external links or dynamic calls.
function arithmetic(expression: string, read: Read): string {
  if (expression.length > 256 || !expression.startsWith("=")) throw Error("Fórmula inválida.");
  const tokens = expression.slice(1).match(/"(?:[^"]|"")*"|[A-Z]+@|\d+(?:\.\d+)?|\.\d+|\S/g) ?? [];
  let index = 0, missing = false;
  function term(): string {
    const token = tokens[index++];
    if (token === "(") {
      const result = parse(0);
      if (tokens[index++] !== ")") throw Error("Falta cerrar el paréntesis.");
      return result;
    }
    if (token === "-" || token === "+") return decimal((token === "-" ? -1 : 1) * numeric(term()));
    if (token?.endsWith("@")) {
      const value = read(token.slice(0,-1));
      if (!value) missing = true;
      return value || "0";
    }
    if (token?.length > 1 && token.startsWith('"')) return token.slice(1,-1).replaceAll('""','"');
    if (token && /^[.\d]/.test(token)) return decimal(numeric(token));
    throw Error("Usa la fórmula del master o celdas de esta fila con +, −, *, / y &.");
  }
  const priority: Record<string, number> = {"&":1, "+":2, "-":2, "*":3, "/":3};
  function parse(min: number): string {
    let left = term();
    while (priority[tokens[index]] > min) {
      const op = tokens[index++], right = parse(priority[op]);
      if (op === "&") left += right;
      else {
        const a = numeric(left), b = numeric(right);
        if (op === "/" && !b && !missing) throw Error("No se puede dividir entre cero.");
        left = decimal(op === "+" ? a+b : op === "-" ? a-b : op === "*" ? a*b : a/(b || 1));
      }
    }
    return left;
  }
  const result = parse(0);
  if (index !== tokens.length) throw Error("Revisa los operadores de la fórmula.");
  return missing ? "" : result;
}
export function calculate(rule: FormulaRule, mode: string, read: Read, catalog: FormulaCatalog): FormulaResult {
  if (mode !== "auto") return {value: arithmetic(mode, read)};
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
