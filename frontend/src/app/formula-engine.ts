// Workbook expressions run in a bounded subset of Excel. Data is supplied only
// by the current master. Never let a formula open another file or fetch a URL.
export type Address = {row: number; col: number};
type Scalar = string | number | boolean | null;
type CellReader = (ref: Address) => Scalar;
type Parser = {parse: (expression: string, position: Address & {sheet: string}) => unknown};
type Engine = new (options: {
  onCell: CellReader;
  onRange: (range: {from: Address; to: Address}) => Scalar[][];
}) => Parser;
let parser: Parser | undefined;
let loading: Promise<void> | undefined;
let currentReader: CellReader = () => null;

export function loadEngine() {
  // The distribution is CommonJS without a declaration file. Keep its adapter local.
  // @ts-expect-error fast-formula-parser has no bundled TypeScript definitions.
  return loading ??= import("fast-formula-parser").then(({default: EngineClass}: {default: Engine}) => {
    parser = new EngineClass({
      onCell: address => currentReader(address),
      onRange: ({from, to}) => {
        checkArea(from, to);
        return Array.from({length:to.row-from.row+1}, (_,r) =>
          Array.from({length:to.col-from.col+1}, (_,c) => currentReader({row:from.row+r, col:from.col+c})));
      },
    });
  }).catch(() => {
    loading = undefined;
    throw Error("No se pudo cargar el motor de fórmulas. Recarga la página.");
  });
}

// The autocomplete and parser share this catalog, so the menu cannot advertise
// functions that the calculation engine would reject.
export interface FormulaFunction { name: string; english: string; arguments: string; description: string }
export const formulaFunctions: readonly FormulaFunction[] = [
  ["SUMA","SUM","número1; número2; …","Suma números y rangos de celdas."],
  ["PROMEDIO","AVERAGE","número1; número2; …","Calcula el promedio de los valores."],
  ["SI","IF","condición; valor_si_verdadero; valor_si_falso","Devuelve un resultado según una condición."],
  ["REDONDEAR","ROUND","número; decimales","Redondea un número a los decimales indicados."],
  ["MAX","MAX","número1; número2; …","Devuelve el valor mayor."],
  ["MIN","MIN","número1; número2; …","Devuelve el valor menor."],
  ["CONTAR","COUNT","valor1; valor2; …","Cuenta las celdas con números."],
  ["CONTARA","COUNTA","valor1; valor2; …","Cuenta las celdas que contienen datos."],
  ["SUMAR.SI","SUMIF","rango; criterio; rango_suma","Suma los valores que cumplen un criterio."],
  ["CONTAR.SI","COUNTIF","rango; criterio","Cuenta los valores que cumplen un criterio."],
  ["SI.ERROR","IFERROR","valor; valor_si_error","Devuelve un valor alternativo si hay un error."],
  ["Y","AND","condición1; condición2; …","Comprueba que todas las condiciones se cumplan."],
  ["O","OR","condición1; condición2; …","Comprueba que al menos una condición se cumpla."],
  ["NO","NOT","condición","Invierte el resultado lógico."],
  ["ABS","ABS","número","Devuelve el valor absoluto."],
  ["ENTERO","INT","número","Redondea hacia abajo al entero más cercano."],
  ["RESIDUO","MOD","número; divisor","Devuelve el resto de una división."],
  ["RAIZ","SQRT","número","Calcula la raíz cuadrada."],
  ["POTENCIA","POWER","número; potencia","Eleva un número a una potencia."],
  ["MEDIANA","MEDIAN","número1; número2; …","Devuelve la mediana."],
  ["PRODUCTO","PRODUCT","número1; número2; …","Multiplica los números indicados."],
  ["CONCATENAR","CONCATENATE","texto1; texto2; …","Une textos."],
  ["IZQUIERDA","LEFT","texto; caracteres","Extrae caracteres desde el principio."],
  ["DERECHA","RIGHT","texto; caracteres","Extrae caracteres desde el final."],
  ["EXTRAE","MID","texto; posición_inicial; caracteres","Extrae una parte del texto."],
  ["LARGO","LEN","texto","Cuenta los caracteres de un texto."],
  ["MAYUSC","UPPER","texto","Convierte a mayúsculas."],
  ["MINUSC","LOWER","texto","Convierte a minúsculas."],
  ["ESPACIOS","TRIM","texto","Quita espacios adicionales."],
  ["FECHA","DATE","año; mes; día","Construye una fecha."],
  ["AÑO","YEAR","fecha","Devuelve el año de una fecha."],
  ["MES","MONTH","fecha","Devuelve el mes de una fecha."],
  ["DIA","DAY","fecha","Devuelve el día de una fecha."],
].map(([name,english,args,description]) => ({name,english,arguments:args,description}));
const names: Record<string,string> = Object.fromEntries(formulaFunctions.map(f=>[f.name,f.english]));
const allowed = new Set(formulaFunctions.map(f=>f.english));
export interface FormulaSuggestion extends FormulaFunction { insertName: string }
export function suggestFunctions(expression:string, caret:number) {
  if (!expression.startsWith("=")) return null;
  const before = expression.slice(0,caret);
  // Quoted text (including escaped double quotes) is not a function name.
  if ((before.match(/"/g)?.length ?? 0) % 2) return null;
  const match = /(?:^|[=+*/^&%,;(<>=-])\s*([A-ZÑ.]*)$/i.exec(before);
  if (!match || (!match[1] && before.trim() !== "=")) return null;
  const prefix = match[1].toUpperCase();
  const suffix = expression.slice(caret);
  const rest = /^[A-ZÑ.]*/i.exec(suffix)?.[0] ?? "";
  // If the caret is inside a cell reference, leave the address alone.
  if (/^\$?\d/.test(suffix.slice(rest.length))) return null;
  const items: FormulaSuggestion[] = formulaFunctions.flatMap(f => {
    if (f.name.startsWith(prefix)) return [{...f,insertName:f.name}];
    if (f.english.startsWith(prefix)) return [{...f,insertName:f.english}];
    return [];
  });
  return items.length ? {start:caret-match[1].length,end:caret+rest.length,prefix,items} : null;
}
const token = /"(?:[^"]|"")*"|\$?[A-Za-z]{1,3}\$?\d+|[A-Za-zÑñ.]+(?=\s*\()|\d+(?:\.\d+)?|\.\d+|\s+|./g;
const refPattern = /^(\$?)([A-Z]{1,3})(\$?)(\d+)$/i;
export function columnNumber(letter: string) {
  return Array.from(letter.toUpperCase()).reduce((n, c) => n*26 + c.charCodeAt(0)-64,0);
}
export function columnName(n: number): string {
  if (n < 1 || n > 16384) throw Error("La referencia queda fuera de la hoja.");
  let name = "";
  for (; n > 0; n = Math.floor((n-1)/26)) name = String.fromCharCode(65+(n-1)%26)+name;
  return name;
}
export function translate(expression: string, rows: number, columns: number) {
  return expression.replace(token, text => {
    const m = refPattern.exec(text);
    if (!m) return text;
    const row = Number(m[4]) + (m[3] ? 0 : rows);
    if (row < 1) throw Error("La fórmula apunta fuera del master.");
    return m[1]+columnName(columnNumber(m[2])+(m[1] ? 0 : columns))+m[3]+row;
  });
}
function checkArea(a: Address, b: Address) {
  if (a.row < 1 || a.col < 1 || b.row < a.row || b.col < a.col ||
      (b.row-a.row+1)*(b.col-a.col+1)>20000) throw Error("Selecciona un rango válido de hasta 20,000 celdas.");
}
export interface Area { from: Address; to: Address }
export interface Compiled { source: string; areas: Area[] }
function address(value: string): Address {
  const m = refPattern.exec(value);
  if (!m) throw Error("Usa los extremos del rango, por ejemplo O1:O10.");
  return {row:Number(m[4]), col:columnNumber(m[2])};
}
export function compile(expression: string): Compiled {
  if (!expression.startsWith("=") || expression.length > 256 || /[\x00-\x1f]/.test(expression))
    throw Error("Usa una fórmula de hasta 256 caracteres.");
  const tokens = expression.slice(1).match(token)?.filter(t => t.trim()) ?? [];
  const areas: Area[] = [];
  let total = 0, depth = 0;
  const source = tokens.map((value,i) => {
    const previous = tokens[i-1] ?? "";
    if (/[\d")%]$/.test(previous) && /^[\d."$A-ZÑ]/i.test(value))
      throw Error("Falta un operador entre dos valores.");
    if (value === ":" && tokens[i-2] === ":") throw Error("Usa solo dos extremos por rango.");
    if (value.length >= 2 && value.startsWith('"')) return value;
    if (refPattern.test(value)) {
      if (tokens[i-1] !== ":") {
        const from = address(value), to = tokens[i+1] === ":" ? address(tokens[i+2]) : from;
        checkArea(from,to);
        total += (to.row-from.row+1)*(to.col-from.col+1);
        if (total > 40000) throw Error("Reduce los rangos de la fórmula.");
        areas.push({from,to});
      }
      return value.toUpperCase();
    }
    if (/^[a-zñ]/i.test(value)) {
      const name = value.toUpperCase();
      const alias = names[name] ?? name;
      if (tokens[i+1] !== "(" || !allowed.has(alias))
        throw Error("Función no admitida. Prueba SUMA, PROMEDIO o SI.");
      return alias;
    }
    if (value === "(" && ++depth > 24) throw Error("Demasiados paréntesis anidados.");
    if (value === ")") depth--;
    if (value === ":" && (!refPattern.test(tokens[i-1]) || !refPattern.test(tokens[i+1])))
      throw Error("Indica el inicio y fin del rango.");
    if (value === ";") return ",";
    if (!/^(?:[+*/^%,&=<>():-]|\d*\.?\d+)$/.test(value)) throw Error("Revisa los símbolos de la fórmula.");
    return value;
  }).join("");
  if (!source || depth) throw Error("Revisa la fórmula y sus paréntesis.");
  return {source,areas};
}
export function evaluate(formula: Compiled, position: Address, read: (a:Address)=>string, date = false): string {
  if (!parser) throw Error("El motor de fórmulas se está cargando. Vuelve a pulsar Enter.");
  currentReader = a => {
    const text = read(a);
    if (!text) return null;
    if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text) && text.length <= 16) return Number(text);
    if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) return Number(text.replaceAll(",",""));
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return Date.parse(text)/86400000 + 25569;
    return text;
  };
  let result: unknown;
  try { result = parser.parse(formula.source, {...position, sheet:"Master"}); }
  catch { throw Error("Revisa la sintaxis de la fórmula."); }
  finally { currentReader = () => null; }
  if (result == null) return "";
  if (typeof result === "number" && Number.isFinite(result)) {
    if (date) {
      if (result < 1 || result > 2958465) throw Error("El resultado no es una fecha válida.");
      return new Date((Math.floor(result)-25569)*86400000).toISOString().slice(0,10);
    }
    return String(Number(result.toPrecision(15)));
  }
  if (typeof result === "boolean") return result ? "VERDADERO" : "FALSO";
  if (typeof result === "string") return result;
  throw Error(String(result) === "#DIV/0!" ? "No se puede dividir entre cero." : "Revisa los valores de la fórmula.");
}
