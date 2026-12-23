import { ChangeDetectorRef, Component, ElementRef, EventEmitter, Input, Output, ViewChild, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { amountUnits, calendarDate, formatUnits, money } from "./finance-format";
import { IconComponent } from "./icon.component";
import { OPERATIONS, Supplier } from "./types";

type Currency = "USD" | "MXN";
interface Charge {
  supplier: string; supplier_id: string; concept: string; matches: number;
  invoices: string[]; later: string[];
  registered: {amount:string|null; currency:string|null; draft:boolean}[];
  amount?: string; currency?: Currency; included?: boolean; source?: string; manual?: boolean;
}
interface Entry {
  id:string; reference:string; owner:string; company:string; operation:string;
  carrier:string; origin:string; destination:string; date:string; weight:string|null;
  issue:string; sample:number; route_match:boolean; charges:Charge[];
  missed:{supplier:string; concept:string; invoices:string[]}[];
}
interface Preview {month:string; history_from:string; items:Entry[]}
interface Rate {start:string; end:string; currency:Currency; price:string; unit:string}
const textKey = (s:string) => s.trim().replace(/\s+/g," ").toUpperCase();
const key = (fields:string[]) => JSON.stringify(fields.map(textKey));
const monthPattern = /^(?:19\d\d|[2-9]\d{3})-(?:0[1-9]|1[0-2])$/;
const positive = (s?:string):s is string => !!s && /^\d{1,14}(?:\.\d{1,4})?$/.test(s) && amountUnits(s)>0n;
const rateFields=(r:Entry,c:Charge)=>[r.company,c.supplier,c.concept,r.operation,r.origin,r.destination];
const open = (c:Charge) => !c.invoices.length && !c.registered.length;
const safe = (v:string) => (/^[\s]*[=+@-]/.test(v) ? "'" : "") + v.replace(/[\t\r\n]/g," ");
const tsv = (rows:string[][]) => rows.map(row=>row.map(safe).join("\t")).join("\n");

@Component({
  selector:"provision-simulator",standalone:true,imports:[FormsModule,IconComponent],
  templateUrl:"./provision-simulator.component.html",styleUrl:"./provision-simulator.component.css",
})
export class ProvisionSimulatorComponent {
  @Input({required:true}) initialMonth="";
  @Input() suppliers:Supplier[]=[];
  @Output() closed=new EventEmitter<void>();
  @ViewChild("panel",{static:true}) panel!:ElementRef<HTMLDialogElement>;
  private api=inject(ApiService);
  private cd=inject(ChangeDetectorRef);
  private controller=new AbortController();
  private rates=new Map<string,Rate[]>();
  readonly labels:Record<string,string>={FREIGHT:"Flete",BROKER:"Agencia aduanal",STORAGE:"Almacenaje"};
  readonly concepts=Object.keys(this.labels);
  readonly operations=OPERATIONS;
  readonly money=money;
  readonly format=formatUnits;
  readonly date=calendarDate;
  readonly editable=open;
  preview?:Preview;
  month=""; query=""; owner=""; company=""; tab="all"; loading=false; error="";
  selected?:Entry;
  owners:string[]=[]; companies:string[]=[];
  list:Entry[]=[]; page=0; pageSize=30;
  get last(){return Math.max(0,Math.ceil(this.list.length/this.pageSize)-1);}
  usdCount=0; mxnCount=0;
  get selectedCount(){return this.usdCount+this.mxnCount;}
  usd=0n; mxn=0n; suggested=0; checked=0; missing=0; compared=0;
  showRates=false; ratesText=""; rateError=""; rateNote=""; compare=false;
  addSupplier=""; addConcept="FREIGHT"; addError="";
  ngOnInit(){this.month=this.initialMonth; void this.run();}
  ngAfterViewInit(){this.panel.nativeElement.showModal();}
  ngOnDestroy(){this.controller.abort();}
  close(){
    if((this.selectedCount || this.ratesText.trim() || this.hasManualEntries()) && !confirm("¿Salir y descartar el escenario y las tarifas? Puedes exportar tu selección antes."))return;
    this.panel.nativeElement.close();this.closed.emit();
  }
  private hasManualEntries(){return this.preview?.items.some(r=>r.charges.some(c=>c.manual||c.source==="Importe manual"));}
  async run(){
    if(this.loading)return;
    if(!monthPattern.test(this.month)){this.error="Elige un mes válido.";return;}
    if((this.selectedCount || this.hasManualEntries()) && !confirm("Una nueva simulación reemplazará el escenario actual. ¿Continuar?"))return;
    this.loading=true;this.error="";this.preview=undefined;this.selected=undefined;this.list=[];
    this.query=this.owner=this.company=this.addError=this.rateNote="";this.tab="all";
    this.compare=this.showRates=false;this.resetTotals();
    try{
      const data=await this.api.request<Preview>("/finance/provisions/simulation?month="+this.month+"-01","GET",undefined,this.controller.signal);
      this.preview=data;
      this.owners=[...new Set(data.items.map(x=>x.owner))].sort();
      this.companies=[...new Set(data.items.map(x=>x.company).filter(Boolean))].sort();
      for(const row of data.items){
        this.missing+=row.missed.length;
        for(const c of row.charges){
          if(c.matches && c.registered.some(x=>!x.draft))this.compared++;
          if(open(c)){this.suggested++;if(c.later.length)this.checked++;this.price(row,c);}
        }
      }
      data.items.sort((a,b)=>this.order(a)-this.order(b)||a.reference.localeCompare(b.reference,"es",{numeric:true}));
      this.filter();
    }catch(e){if(!this.controller.signal.aborted)this.error=e instanceof Error?e.message:"No se pudo simular el mes.";}
    finally{this.loading=false;this.cd.markForCheck();}
  }
  private resetTotals(){this.usdCount=this.mxnCount=this.suggested=this.checked=this.missing=this.compared=0;this.usd=this.mxn=0n;}
  pending(r:Entry){return r.charges.filter(open);}
  private order(r:Entry){return this.pending(r).length?0:r.issue||!r.charges.length?1:2;}
  state(r:Entry){
    if(r.issue)return "Revisar";
    const pending=this.pending(r);
    if(pending.length)return pending.filter(c=>c.included).length+" / "+pending.length+" incluidos";
    return r.charges.length?"Con registro":"Sin evidencia";
  }
  choose(r?:Entry){this.selected=r;this.addError=this.addSupplier="";this.addConcept="FREIGHT";}
  filter(){
    const q=textKey(this.query);
    this.list=(this.preview?.items??[]).filter(r=>
      (!this.owner||this.owner===r.owner)&&(!this.company||this.company===r.company)&&
      (!q||textKey([r.reference,r.carrier,r.origin,r.destination,...r.charges.map(c=>c.supplier)].join(" ")).includes(q))&&
      (this.tab==="all"||this.tab==="pending"&&this.pending(r).length>0||
       this.tab==="review"&&(r.issue||!r.charges.length||this.pending(r).some(c=>!this.available(c)))||
       this.tab==="existing"&&r.charges.some(c=>!open(c))||
       this.tab==="selected"&&r.charges.some(c=>c.included)||
       this.tab==="missed"&&r.missed.length>0));
    this.turn(0);
  }
  turn(p:number){this.page=p;this.choose(this.list[p*this.pageSize]);}
  changed(refresh=true){
    this.usd=this.mxn=0n;this.usdCount=this.mxnCount=0;
    for(const r of this.preview?.items??[])for(const item of r.charges){
      if(item.included&&positive(item.amount)&&item.currency&&open(item)&&!r.issue){
        if(item.currency==="USD"){this.usd+=amountUnits(item.amount);this.usdCount++;}
        else {this.mxn+=amountUnits(item.amount);this.mxnCount++;}
      }
    }
    if(refresh&&(this.tab==="selected"||this.tab==="review")){
      const old=this.selected;this.filter();
      if(old&&this.list.includes(old)){this.page=Math.floor(this.list.indexOf(old)/this.pageSize);this.selected=old;}
    }
  }
  manual(c:Charge){c.source="Importe manual";c.included=false;this.changed(false);}
  available(c:Charge){return positive(c.amount)&&!!c.currency;}
  add(r:Entry){
    const supplier=this.suppliers.find(x=>x.id===this.addSupplier&&x.is_active);
    if(!supplier||r.issue)return;
    if(r.charges.some(c=>c.concept===this.addConcept&&(c.supplier_id===supplier.id||textKey(c.supplier)===textKey(supplier.legal_name)))){
      this.addError="Este proveedor y concepto ya están en la referencia.";return;
    }
    const c:Charge={supplier:supplier.legal_name,supplier_id:supplier.id,concept:this.addConcept,
      matches:0,invoices:[],later:[],registered:[],manual:true};
    this.price(r,c);r.charges.push(c);this.addError=this.addSupplier="";
  }
  template(){
    const rows=new Map<string,string[]>();
    for(const r of this.preview?.items??[])for(const c of this.pending(r)){
      const fields=rateFields(r,c);
      if(fields.every(Boolean))rows.set(key(fields),fields);
    }
    const m=this.preview!.month.slice(0,7);
    this.ratesText=tsv([["Empresa","Proveedor","Concepto","Operacion","Origen","Destino","Desde","Hasta","Moneda","Unidad","Tarifa"],
      ...Array.from(rows.values(),f=>[...f,m,m,"","SERVICIO",""])]);
    this.rateError="";
  }
  applyRates(){
    const next=new Map<string,Rate[]>();
    const lines=this.ratesText.split(/\r?\n/);
    let count=0;
    for(let n=0;n<lines.length;n++){
      if(!lines[n].trim())continue;
      const fields=lines[n].split("\t").map(s=>s.trim());
      if(!n&&textKey(fields[0])==="EMPRESA")continue;
      const [company,supplier,concept,op,origin,dest,start,end,currency,unit,price]=fields;
      if(fields.length!==11||!company||!supplier||!op||!origin||!dest||!this.concepts.includes(concept)||
        !monthPattern.test(start)||!monthPattern.test(end)||start>end||!positive(price)||
        !["SERVICIO","KG"].includes(unit)||(currency!=="USD"&&currency!=="MXN")){
        this.rateError="Revisa la fila "+(n+1)+". Usa las 11 columnas de la plantilla, sin filas incompletas.";return;
      }
      const k=key(fields.slice(0,6));const arr=next.get(k)??[];
      arr.push({start,end,currency,price,unit});next.set(k,arr);count++;
    }
    if(!count){this.rateError="Pega al menos una tarifa.";return;}
    if(this.selectedCount&&!confirm("Al aplicar tarifas se quitarán las selecciones de los importes recalculados. ¿Continuar?"))return;
    this.rates=next;let assigned=0;
    for(const r of this.preview?.items??[])for(const c of this.pending(r)){
      if(c.source==="Importe manual")continue;
      this.price(r,c);if(this.available(c))assigned++;
    }
    this.rateNote="Tarifas cargadas · "+count+"  /  Cargos con tarifa · "+assigned;this.rateError="";this.showRates=false;
    this.changed(false);this.filter();
  }
  private price(r:Entry,c:Charge){
    c.amount="";c.currency=undefined;c.included=false;c.source="Sin tarifa";
    const m=r.date.slice(0,7);
    const arr=this.rates.get(key(rateFields(r,c)))??[];
    let eligible=arr.filter(t=>t.start<=m&&t.end>=m);
    let prior=false;
    if(!eligible.length&&m==="2027-01"){
      eligible=arr.filter(t=>t.start<="2026-12"&&t.end>="2026-12");prior=true;
    }
    if(eligible.length>1){c.source="Varias tarifas · revisar";return;}
    const t=eligible[0];if(!t)return;
    if(t.unit==="KG"&&!positive(r.weight??"")){c.source="Falta peso en kg";return;}
    const units=t.unit==="KG"?(amountUnits(t.price)*amountUnits(r.weight!)+5000n)/10000n:amountUnits(t.price);
    if(units<=0n||units>=10n**18n){c.source="Importe fuera de rango";return;}
    c.currency=t.currency;c.amount=formatUnits(units).replaceAll(",","");
    c.source=(prior?"Provisional dic. 2026":"Tarifa vigente")+(t.unit==="KG"?" · "+r.weight+" kg × "+t.price:"");
  }
  export(){
    const rows=[["Escenario","Empresa","Responsable","Referencia","Proveedor","Concepto","Moneda","Importe","Fuente","Fecha"]];
    for(const r of this.preview!.items)for(const c of r.charges){
      if(c.included&&this.available(c)&&open(c)&&!r.issue)
        rows.push(["SIMULACIÓN",r.company,r.owner,r.reference,c.supplier,c.concept,c.currency!,c.amount!,c.source!,r.date]);
    }
    const url=URL.createObjectURL(new Blob(["\ufeff",tsv(rows)],{type:"text/tab-separated-values;charset=utf-8"}));
    const link=document.createElement("a");link.href=url;link.download="Simulacion-"+this.preview!.month.slice(0,7)+".tsv";
    link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
}
