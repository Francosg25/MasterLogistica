import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, EventEmitter, Input, Output, ViewChild, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { IconComponent } from "./icon.component";
import { Supplier } from "./types";
import { calendarDate, money } from "./finance-format";
import type { ProvisionImportResult } from "./provision-import.component";

type State = "ready" | "review" | "covered" | "booked" | "excluded";
type Tab = "all" | "review" | "ready" | "booked" | "groups" | "services";
type Weights = Record<string, Record<string,string>>;
interface Edit {
  account?: string; supplier_id?: string; concept?: string;
  amount?: string; exclude?: boolean; note?: string;
}
interface Line {
  key:string; reference:string; company:string; owner:string; supplier:string; supplier_id:string|null;
  concept:string|null; date:string; carrier:string; operation:string; flow:string; original:string; unit:string;
  amount:string|null; currency:string; account:string; usd:string|null; billed:string; balance:string|null;
  state:State; reason:string; source:string; invoices:string[]; note:string; work_row?:number; extra?:string; master_unit?:string; unlinked?:boolean;
}
interface Group {
  company:string; account:string; flow:string; total:string; count:number; batch?:string;
  units:{unit:string; percent:string; actual:string; target:string; difference:string}[];
}
interface Plan {
  token:string; rows:Line[]; groups:Group[]; ready:number; review:number; locked:boolean;
  added:string; carried:string; total:string; unused:number; missing:number;
}

@Component({
  selector:"monthly-close", standalone:true, imports:[IconComponent,FormsModule],
  templateUrl:"./monthly-close.component.html", styleUrl:"./monthly-close.component.css",
})
export class MonthlyCloseComponent implements AfterViewInit {
  @Input({required:true}) initialMonth="";
  @Input() suppliers:Supplier[]=[];
  @Input() canWrite=false;
  @Output() closed=new EventEmitter<void>();
  @Output() saved=new EventEmitter<ProvisionImportResult>();
  @ViewChild("modal",{static:true}) modal!:ElementRef<HTMLDialogElement>;
  private api=inject(ApiService);
  private cd=inject(ChangeDetectorRef);
  private route="/finance/monthly-close/";
  readonly labels={ready:"Lista",booked:"Registrada",covered:"Cubierta",excluded:"Excluida",review:"Revisar"};
  readonly concepts:Record<string,string>={FREIGHT:"Flete",BROKER:"Agencia aduanal",STORAGE:"Almacenaje"};
  readonly date=calendarDate;
  readonly pct=new Intl.NumberFormat("es-MX",{maximumFractionDigits:3});
  readonly keys=Object.keys;
  readonly size=45;
  month=""; fx=""; busy=false; error=""; notice=""; query=""; onlyShared=false;
  confirming=false; discarding=false; dirty=false; setup=false;
  data:Plan|null=null;
  tab:Tab="all"; page=0; filtered:Line[]=[]; current:Line|null=null;
  weights:Weights={}; working:unknown[]=[]; edits:Record<string,Edit>={};
  draft:Edit={}; bulk=false;
  batches:{sample:Line;lines:Line[];concept:string}[]=[];
  get batched(){return this.batches.reduce((n,b)=>n+(b.concept?b.lines.length:0),0);}
  get batchCount(){return this.batches.reduce((n,b)=>n+b.lines.length,0);}
  buildBatches(){
    const byKey=new Map<string,Line[]>();
    for(const r of this.data?.rows??[]){
      if(r.state!=="review" || r.unlinked || r.concept || !r.supplier_id || !r.account || !r.operation)continue;
      const key=JSON.stringify([r.company,r.supplier_id,r.operation,r.account]);
      const list=byKey.get(key)??[];
      list.push(r);byKey.set(key,list);
    }
    this.batches=Array.from(byKey.values(),lines=>({sample:lines[0],lines,concept:""}))
      .sort((a,b)=>b.lines.length-a.lines.length);
  }
  async completeServices(){
    for(const b of this.batches){
      if(!b.concept)continue;
      for(const r of b.lines)this.edits[r.key]={...this.edits[r.key],concept:b.concept};
    }
    this.tab="ready";this.query="";this.onlyShared=false;
    await this.calculate();
    if(!this.filtered.length)this.select("review");
  }
  format(v:string|null){return v==null?"—":money(v);}
  percent(v:string){return this.pct.format(Number(v));}
  async ngAfterViewInit(){
    this.modal.nativeElement.showModal();
    this.month=this.initialMonth;
    await this.calculate();
  }
  get sourceCount(){
    return this.data?.rows.filter(r=>r.state==="review" && (r.reason.includes("servicio") || r.reason.includes("proveedor activo"))).length;
  }
  get visible(){return this.filtered.slice(this.page*this.size,(this.page+1)*this.size);}
  get last(){return Math.max(1,Math.ceil(this.filtered.length/this.size));}
  get edited(){return this.working.length || this.weights["I"] || Object.keys(this.edits).length || this.batched;}
  get supplierList(){return this.suppliers.filter(s=>s.is_active);}
  get hasUnassigned(){return this.data?.rows.some(r=>r.original==="M00" && r.state==="review") && !this.weights["I"];}
  filter(){
    const q=this.query.toUpperCase().trim();
    this.page=0;
    this.filtered=(this.data?.rows??[]).filter(r=>
      (this.tab==="all" || this.tab===r.state || (this.tab==="review" && r.state==="booked" && r.reason)) &&
      (!this.onlyShared || r.original==="M00") &&
      (!q || [r.reference,r.owner,r.company,r.account,r.carrier,r.supplier,r.operation,r.unit,r.reason,...r.invoices].join(" ").toUpperCase().includes(q)));
  }
  select(tab:Tab){this.tab=tab;this.current=null;this.filter();}
  open(r:Line){
    if(this.busy)return;
    this.current=r;this.bulk=false;this.error="";
    this.draft={account:r.account,supplier_id:r.supplier_id||"",concept:r.concept||"",...this.edits[r.key]};
  }
  peers(line:Line){
    return this.data?.rows.filter(r=>r.state==="review" && !r.unlinked && r.company===line.company && r.operation===line.operation &&
      r.carrier && r.carrier===line.carrier && r.key!==line.key && !this.edits[r.key] &&
      (!r.concept || !this.draft.concept || r.concept===this.draft.concept) &&
      (!r.supplier_id || !this.draft.supplier_id || r.supplier_id===this.draft.supplier_id) &&
      (!r.account || !this.draft.account || r.account===this.draft.account) &&
      ((!r.account && this.draft.account) || (!r.supplier_id && this.draft.supplier_id) || (!r.concept && this.draft.concept)))??[];
  }
  async apply(){
    const r=this.current!;
    if((this.draft.exclude || this.draft.amount) && !this.draft.note?.trim()){
      this.error="Agrega el motivo del ajuste o de la exclusión.";return;
    }
    if(this.draft.amount && !/^\d{1,14}(\.\d{1,4})?$/.test(this.draft.amount)){
      this.error="Usa un importe en USD con punto decimal y hasta cuatro decimales.";return;
    }
    if(this.draft.account && !/^\d+$/.test(this.draft.account)){
      this.error="Usa solo dígitos en el número de cuenta.";return;
    }
    const edit:Edit={...this.draft};
    if(!edit.supplier_id)delete edit.supplier_id;
    if(!edit.amount)delete edit.amount;
    if(!edit.concept)delete edit.concept;
    this.edits[r.key]=edit;
    if(this.bulk && !edit.exclude){
      for(const other of this.peers(r)){
        this.edits[other.key]={...(!other.account && edit.account?{account:edit.account}:{}),
          ...(!other.supplier_id && edit.supplier_id?{supplier_id:edit.supplier_id}:{}),
          ...(!other.concept && edit.concept?{concept:edit.concept}:{})};
      }
    }
    await this.calculate();
  }
  async restore(key:string){delete this.edits[key];await this.calculate();}
  changeMonth(v:string){
    if(!v || v===this.month)return;
    if(this.edited && !window.confirm("Cambiar de mes descarta los ajustes sin registrar y los archivos de esta vista. ¿Continuar?")){
      this.cd.detectChanges();return;
    }
    this.month=v;this.fx="";this.working=[];this.weights={};this.edits={};this.data=null;
    this.query="";this.onlyShared=false;this.tab="all";this.notice="";void this.calculate();
  }
  private body(){return {month:this.month+"-01",fx:this.fx||null,weights:this.weights,working:this.working,edits:this.edits};}
  private async run(fn:()=>Promise<void>){
    if(this.busy)return;
    this.busy=true;this.error="";this.notice="";this.cd.detectChanges();
    try{await fn();}catch(e){this.error=e instanceof Error?e.message:"No se completó la operación.";}
    finally{this.busy=false;this.cd.detectChanges();}
  }
  private async refresh(){
    this.dirty=true;this.confirming=false;
    if(this.fx && (!/^\d+(\.\d{1,10})?$/.test(this.fx) || Number(this.fx)<=0 || Number(this.fx)>100000)){
      throw new Error("Usa un tipo de cambio positivo con punto decimal.");
    }
    this.data=await this.api.request<Plan>(this.route+"preview","POST",this.body());
    this.dirty=false;this.current=null;this.buildBatches();this.filter();
  }
  async calculate(){await this.run(()=>this.refresh());}
  async upload(kind:"weights"|"working",input:HTMLInputElement){
    const file=input.files?.[0];input.value="";if(!file)return;
    await this.run(async()=>{
      if(file.size>10485760 || !file.name.toLowerCase().endsWith(".xlsx"))throw new Error("Elige un archivo .xlsx de hasta 10 MB.");
      const url=this.route+"read?kind="+kind+"&month="+this.month+"-01";
      if(kind==="weights"){
        this.weights=await this.api.request<Weights>(url,"POST",file);
      }else{
        const source=await this.api.request<{items:unknown[];fx:string|null}>(url,"POST",file);
        this.working=source.items;this.fx=source.fx||this.fx;
      }
      await this.refresh();
      this.notice=kind==="weights"?"Porcentajes aplicados a las nuevas líneas M00.":"Se vincularon las coincidencias únicas de HT MASTER.";
    });
  }
  async download(){
    await this.run(async()=>{
      const blob=await this.api.request<Blob>(this.route+"export","POST",{...this.body(),token:this.data!.token},undefined,"blob");
      const url=URL.createObjectURL(blob);const a=document.createElement("a");
      a.href=url;a.download="Provisiones_"+this.month+".xlsx";a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
    });
  }
  async book(){
    await this.run(async()=>{
      const receipt=await this.api.request<ProvisionImportResult>(this.route+"confirm","POST",{...this.body(),token:this.data!.token});
      this.confirming=false;this.dirty=true;this.saved.emit(receipt);this.select("booked");
      this.query="";this.onlyShared=false;
      for(const r of this.data?.rows??[])if(r.state==="ready")delete this.edits[r.key];
      await this.refresh();
      this.notice=receipt.imported+" provisiones registradas. Las demás filas conservan su estado.";
    });
  }
  exit(){
    if(this.busy)return;
    if(this.current){this.current=null;return;}
    if(this.tab==="services"){this.select("review");return;}
    if(this.confirming){this.confirming=false;return;}
    if(this.edited && !this.discarding){this.discarding=true;return;}
    this.modal.nativeElement.close();this.closed.emit();
  }
}
