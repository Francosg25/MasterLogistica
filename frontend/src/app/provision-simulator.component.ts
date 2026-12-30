import { ChangeDetectorRef, Component, ElementRef, EventEmitter, Input, Output, ViewChild, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { amountUnits, calendarDate, formatUnits, money } from "./finance-format";
import { IconComponent } from "./icon.component";
import { OPERATIONS, Supplier } from "./types";

import { SimulationRatesComponent } from "./simulation-rates.component";
import { Applied, Catalog, Currency, Group, Rate, Route, fields, key, labels, monthPattern, positive, textKey, tsv } from "./tariff-pricing";

interface Charge {
  supplier: string; supplier_id: string; concept: string; matches: number;
  invoices: string[]; later: string[];
  registered: {amount:string|null; currency:string|null; draft:boolean}[];
  amount?: string; currency?: Currency; included?: boolean; source?: string; manual?: boolean; priced?: boolean; current?:string;
}
interface Entry {
  id:string; reference:string; owner:string; company:string; operation:string;
  carrier:string; origin:string; destination:string; date:string; weight:string|null;
  issue:string; sample:number; route_match:boolean; charges:Charge[];
  missed:{supplier:string; concept:string; invoices:string[]}[];
}
interface Preview {month:string; history_from:string; items:Entry[]; catalog?:Catalog}
const open = (c:Charge) => !c.invoices.length && !c.registered.length;
function route(r:Entry,c:Charge):Route {
  return {company:r.company,supplier:c.supplier,concept:c.concept,
    operation:r.operation,origin:r.origin,destination:r.destination};
}

@Component({
  selector:"provision-simulator",standalone:true,imports:[FormsModule,IconComponent,SimulationRatesComponent],
  templateUrl:"./provision-simulator.component.html",styleUrl:"./provision-simulator.component.css",
})
export class ProvisionSimulatorComponent {
  @Input({required:true}) initialMonth="";
  @Input() canSaveRates=false;
  @ViewChild(SimulationRatesComponent) editor?:SimulationRatesComponent;
  @Input() suppliers:Supplier[]=[];
  @Output() closed=new EventEmitter<void>();
  @ViewChild("panel",{static:true}) panel!:ElementRef<HTMLDialogElement>;
  private api=inject(ApiService);
  private cd=inject(ChangeDetectorRef);
  private controller=new AbortController();
  catalog:Catalog={revision:0,rates:[],offers:[]};
  groups:Group[]=[];
  busyRates=false;
  focusKey="";
  private temporary:Rate[]=[];
  private rates=new Map<string,Rate[]>();
  ready:Charge[]=[];
  unpriced=0;
  readonly labels=labels;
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
  withInvoice=0; withSuggestions=0; needsReview=0;
  showRates=false; rateNote=""; compare=false;
  addSupplier=""; addConcept="FREIGHT"; addError="";
  ngOnInit(){this.month=this.initialMonth; void this.run();}
  ngAfterViewInit(){this.panel.nativeElement.showModal();}
  ngOnDestroy(){this.controller.abort();}
  close(){
    if(this.busyRates)return;
    if((this.selectedCount || this.temporary.length || this.editor?.dirty || this.hasManualEntries()) && !confirm("¿Salir y descartar el escenario y las tarifas sin guardar? Puedes exportar tu selección antes."))return;
    this.panel.nativeElement.close();this.closed.emit();
  }
  private hasManualEntries(){return this.preview?.items.some(r=>r.charges.some(c=>c.manual||c.source==="Importe manual"));}
  async run(){
    if(this.loading||this.busyRates)return;
    if(!monthPattern.test(this.month)){this.error="Elige un mes válido.";return;}
    if((this.selectedCount || this.hasManualEntries() || this.editor?.dirty) && !confirm("Una nueva simulación reemplazará el escenario actual. ¿Continuar?"))return;
    this.loading=true;this.error="";this.preview=undefined;this.selected=undefined;this.list=[];
    this.query=this.owner=this.company=this.addError=this.rateNote="";this.tab="all";
    this.compare=this.showRates=false;this.resetTotals();
    try{
      const data=await this.api.request<Preview>("/finance/provisions/simulation?month="+this.month+"-01","GET",undefined,this.controller.signal);
      this.preview=data;
      this.catalog=data.catalog??{revision:0,rates:[],offers:[]};
      this.indexPrices();
      this.owners=[...new Set(data.items.map(x=>x.owner))].sort();
      this.companies=[...new Set(data.items.map(x=>x.company).filter(Boolean))].sort();
      for(const row of data.items){
        if(row.charges.some(c=>c.invoices.length))this.withInvoice++;
        if(row.charges.some(open))this.withSuggestions++;
        if(row.issue||!row.charges.length)this.needsReview++;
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
  private resetTotals(){this.usdCount=this.mxnCount=this.suggested=this.checked=this.missing=this.compared=this.withInvoice=this.withSuggestions=this.needsReview=0;this.usd=this.mxn=0n;}
  pending(r:Entry){return r.charges.filter(open);}
  private order(r:Entry){return this.pending(r).length?0:r.issue||!r.charges.length?1:2;}
  state(r:Entry){
    if(r.issue)return "Revisar";
    const pending=this.pending(r);
    if(pending.some(c=>!c.included&&this.conflict(r,c)))return "Revisar proveedor";
    if(pending.length&&pending.every(c=>!this.available(c)))return pending.length===1?pending[0].source||"Sin precio":"Sin precio";
    if(pending.length&&pending.every(c=>c.included))return "Incluido";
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
       this.tab==="review"&&(r.issue||!r.charges.length||this.pending(r).some(c=>!c.included&&(!this.available(c)||this.conflict(r,c))))||
       this.tab==="existing"&&r.charges.some(c=>!open(c))||
       this.tab==="selected"&&r.charges.some(c=>c.included)||
       this.tab==="missed"&&r.missed.length>0));
    this.turn(0);this.countPending();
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
    this.countPending();
    if(refresh&&(this.tab==="selected"||this.tab==="review")){
      const old=this.selected;this.filter();
      if(old&&this.list.includes(old)){this.page=Math.floor(this.list.indexOf(old)/this.pageSize);this.selected=old;}
    }
  }
  manual(c:Charge){c.priced=false;c.current=undefined;c.source="Importe manual";c.included=false;this.changed(false);}
  available(c:Charge){return positive(c.amount)&&!!c.currency;}
  add(r:Entry){
    const supplier=this.suppliers.find(x=>x.id===this.addSupplier&&x.is_active);
    if(!supplier||r.issue)return;
    if(r.charges.some(c=>c.concept===this.addConcept&&(c.supplier_id===supplier.id||textKey(c.supplier)===textKey(supplier.legal_name)))){
      this.addError="Este proveedor y concepto ya están en la referencia.";return;
    }
    const c:Charge={supplier:supplier.legal_name,supplier_id:supplier.id,concept:this.addConcept,
      matches:0,invoices:[],later:[],registered:[],manual:true};
    this.price(r,c);r.charges.push(c);this.addError=this.addSupplier="";this.countPending();
  }
  resetManual(r:Entry,c:Charge){
    this.price(r,c);
    this.changed(false);
  }
  private countPending(){
    this.ready=[];this.unpriced=0;
    for(const r of this.list){
      if(r.issue)continue;
      for(const c of this.pending(r)){
        if(!this.available(c)){this.unpriced++;continue;}
        if(!c.included&&c.priced&&!c.manual&&!this.conflict(r,c))this.ready.push(c);
      }
    }
  }
  conflict(r:Entry,c:Charge){
    return r.charges.some(x=>x!==c&&x.concept===c.concept);
  }
  includeReady(){
    this.ready.forEach(c=>c.included=true);
    this.changed();
  }
  clearFiltered(){
    for(const r of this.list)for(const c of r.charges)c.included=false;
    this.changed();
  }
  openRates(row?:Entry,charge?:Charge){
    if(this.busyRates)return;
    if(this.showRates){
      if(this.editor?.dirty&&!confirm("¿Volver sin guardar las tarifas pendientes?"))return;
      this.showRates=false;return;
    }
    const groups=new Map<string,Group>();
    for(const r of this.preview?.items??[]){
      if(r.issue)continue;
      for(const c of this.pending(r)){
        if(c.source==="Importe manual")continue;
        const spec=route(r,c);
        if(!fields(spec).every(v=>v?.trim())||!["MXG","MXT"].includes(spec.company))continue;
        const id=key(spec);
        const g=groups.get(id)??{...spec,count:0,priced:0};
        g.count++;if(c.priced)g.priced++;
        if(c.current)g.current=c.current;
        groups.set(id,g);
      }
    }
    this.groups=[...groups.values()];
    this.focusKey=row&&charge?key(route(row,charge)):"";
    this.showRates=true;
  }
  private indexPrices(){
    this.rates.clear();
    for(const t of [...this.catalog.rates,...this.temporary]){
      const id=key(t);
      const list=this.rates.get(id)??[];
      list.push(t);
      this.rates.set(id,list);
    }
  }
  applied(change:Applied){
    if(change.catalog){
      const before=new Set(this.catalog.rates.map(t=>JSON.stringify(t)));
      this.catalog=change.catalog;
      const added=this.catalog.rates.filter(t=>!before.has(JSON.stringify(t)));
      this.temporary=this.temporary.filter(t=>!added.some(r=>key(r)===key(t)&&t.start<=r.end&&t.end>=r.start));
    }
    if(change.temporary){
      const batch=change.temporary;
      this.temporary=this.temporary.filter(t=>!batch.some(r=>key(t)===key(r)&&t.start<=r.end&&t.end>=r.start)).concat(batch);
    }
    this.indexPrices();
    let priced=0,cleared=0;
    for(const row of this.preview?.items??[])for(const c of this.pending(row)){
      if(c.source==="Importe manual")continue;
      const {amount,currency,included}=c;
      this.price(row,c);
      if(c.priced)priced++;
      if(included){
        c.included=c.priced&&amount===c.amount&&currency===c.currency;
        if(!c.included)cleared++;
      }
    }
    this.rateNote=change.message+" · Cargos con precio en el mes · "+priced+
      (cleared?" · Selecciones por revisar tras el cambio · "+cleared:"");
    this.showRates=false;
    this.changed(false);this.filter();
  }
  private price(r:Entry,c:Charge){
    c.priced=false;c.current=undefined;c.amount="";c.currency=undefined;c.included=false;c.source="Sin tarifa";
    const m=r.date.slice(0,7);
    const arr=this.rates.get(key(route(r,c)))??[];
    const forMonth=(period:string)=>{
      const all=arr.filter(t=>t.start<=period&&t.end>=period);
      const temporary=all.filter(t=>this.temporary.includes(t));
      return temporary.length?temporary:all;
    };
    let eligible=forMonth(m);
    let prior=false;
    if(!eligible.length&&m==="2027-01"){
      eligible=forMonth("2026-12");prior=true;
    }
    if(eligible.length>1){c.source="Varias tarifas · revisar";return;}
    const t=eligible[0];if(!t)return;
    c.current=t.price+" "+t.currency+" / "+(t.unit==="KG"?"kg":"servicio");
    if(t.unit==="KG"&&!positive(r.weight??"")){c.source="Falta peso en kg";return;}
    const units=t.unit==="KG"?(amountUnits(t.price)*amountUnits(r.weight!)+5000n)/10000n:amountUnits(t.price);
    if(units<=0n||units>=10n**18n){c.source="Importe fuera de rango";return;}
    c.priced=true;c.currency=t.currency;c.amount=formatUnits(units).replaceAll(",","");
    c.source=(prior?"Provisional dic. 2026":"Tarifa vigente")+(t.unit==="KG"?" · "+r.weight+" kg × "+t.price:"")+
      (this.temporary.includes(t)?" · Solo escenario":" · Catálogo")+(t.source?" · "+t.source:"");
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
