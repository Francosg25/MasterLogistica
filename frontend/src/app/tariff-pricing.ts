import { amountUnits } from "./finance-format";

export type Currency = "USD" | "MXN";
export interface Route {
  company: string;
  supplier: string;
  concept: string;
  operation: string;
  origin: string;
  destination: string;
}
export interface Rate extends Route {
  start: string;
  end: string;
  currency: Currency;
  price: string;
  unit: "SERVICIO" | "KG";
  source: string;
}
export interface Offer extends Omit<Rate,"company"|"concept"|"start"|"end"|"currency"> {
  detail: string;
  validity: string;
  currency: Currency | "";
}
export interface Catalog { revision: number; rates: Rate[]; offers: Offer[] }
export interface Group extends Route { count: number; priced: number; current?: string }
export interface Applied {
  catalog?: Catalog;
  temporary?: Rate[];
  message: string;
}
export const labels: Record<string,string> = {
  FREIGHT:"Flete", BROKER:"Agencia aduanal", STORAGE:"Almacenaje",
};
export const monthPattern = /^(?:19\d\d|[2-9]\d{3})-(?:0[1-9]|1[0-2])$/;
export const positive = (s?:string): s is string =>
  !!s && /^\d{1,14}(?:\.\d{1,4})?$/.test(s) && amountUnits(s)>0n;
export const textKey = (s:string) => s.trim().replace(/\s+/g," ").toUpperCase();
export const fields = (r:Route) => [r.company,r.supplier,r.concept,r.operation,r.origin,r.destination];
export const key = (r:Route) => JSON.stringify(fields(r).map(textKey));
const safe = (v:string) => (/^\s*[=+@-]/.test(v) ? "'" : "") + v.replace(/[\t\r\n]/g," ");
export const tsv = (rows:string[][]) => rows.map(row=>row.map(safe).join("\t")).join("\n");

export function parsePaste(value:string) {
  const rates:Rate[] = [];
  const errors:number[] = [];
  let skipped = 0;
  value.split(/\r?\n/).forEach((line,i)=>{
    if(!line.trim()) return;
    const cols = line.split("\t").map(s=>s.trim());
    if(textKey(cols[0])==="EMPRESA" && textKey(cols[1]??"")==="PROVEEDOR") return;
    const [company,supplier,concept,operation,origin,destination,start,end,currency,unit,price] = cols;
    if(cols.length>=10 && !currency && !price) { skipped++; return; }
    if(cols.length!==11 || !["MXG","MXT"].includes(company) || !supplier ||
       !Object.hasOwn(labels,concept) || !operation || !origin || !destination ||
       !monthPattern.test(start) || !monthPattern.test(end) || start>end || !positive(price) ||
       (unit!=="SERVICIO" && unit!=="KG") || (currency!=="USD" && currency!=="MXN")){
      errors.push(i+1);
      return;
    }
    rates.push({company,supplier,concept,operation,origin,destination,start,end,currency,unit,price,source:"Excel"});
  });
  return {rates, errors, skipped};
}
