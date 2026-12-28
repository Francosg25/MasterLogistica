import { ChangeDetectorRef, Component, EventEmitter, Input, Output, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { ApiService } from "./api.service";
import { IconComponent } from "./icon.component";
import { Applied, Catalog, Currency, Group, Offer, Rate, fields, key, labels, monthPattern, parsePaste, positive, textKey, tsv } from "./tariff-pricing";

interface Draft extends Group {
  currency: Currency | "";
  unit: Rate["unit"];
  price: string;
  offer?: Offer;
  options: Offer[];
}
interface Scan {
  books: number;
  rates: Rate[];
  offers: Offer[];
  skipped: string[];
  invalid: number;
  ignored: number;
  examples: string[];
}
const endpoint = "/finance/provisions/tariffs";
const searchText = (values:string[]) => textKey(values.join(" "));

@Component({
  selector:"simulation-rates", standalone:true, imports:[FormsModule,IconComponent],
  templateUrl:"./simulation-rates.component.html", styleUrl:"./simulation-rates.component.css",
})
export class SimulationRatesComponent {
  @Input({required:true}) catalog!: Catalog;
  @Input({required:true}) month="";
  @Input({required:true}) groups:Group[]=[];
  @Input() canSave=false;
  @Input() focusKey="";
  @Output() applied=new EventEmitter<Applied>();
  @Output() busyChange=new EventEmitter<boolean>();
  private api=inject(ApiService);
  private cd=inject(ChangeDetectorRef);
  private controller=new AbortController();
  labels=labels;
  rows:Draft[]=[];
  visible:Draft[]=[];
  offers:Offer[]=[];
  saved:Rate[]=[];
  scan?:Scan;
  selected?:Draft;
  view="routes";
  start=""; end=""; query=""; paste=""; error="";
  busy=false; replace=false; onlyMissing=false;
  page=0;
  readonly size=30;
  get limit(){
    const total=this.view==="offers"?this.offers.length:this.view==="catalog"?this.saved.length:this.visible.length;
    return Math.max(1,Math.ceil(total/this.size));
  }
  get offset(){return this.page*this.size;}
  get edited(){return this.rows.filter(r=>r.price.trim()||r.currency||r.offer);}
  get coverage(){return this.edited.reduce((n,r)=>n+r.count,0);}
  copies(r:Draft){
    if(!r.currency||!positive(r.price)||r.offer)return [];
    return this.visible.filter(other=>other!==r && !other.price && !other.currency && !other.offer &&
      !other.current&&other.supplier===r.supplier&&other.concept===r.concept&&
      other.company===r.company&&other.operation===r.operation);
  }
  repeat(r:Draft){
    const matching=this.copies(r);
    if(!matching.length)return;
    const names=matching.map(m=>m.origin+" → "+m.destination).join(", ");
    const prompt="¿Usar "+r.price+" "+r.currency+" por "+r.unit+" también en "+matching.length+
      " rutas sin precio de "+r.supplier+" ("+r.company+" · "+r.concept+" · "+r.operation+")? "+names;
    if(confirm(prompt))for(const other of matching){
      other.currency=r.currency;other.unit=r.unit;other.price=r.price;
    }
  }
  get dirty(){return !!(this.edited.length || this.paste.trim() || this.scan);}
  ngOnInit(){
    this.start=this.end=this.month;
    this.rows=this.groups.map(g=>({...g,price:"",currency:"" as const,unit:"SERVICIO" as const,options:this.candidates(g)}))
      .sort((a,b)=>Number(key(b)===this.focusKey)-Number(key(a)===this.focusKey) ||
        Number(a.priced===a.count)-Number(b.priced===b.count) || b.count-a.count);
    this.filter();
  }
  ngOnDestroy(){this.controller.abort();}
  private candidates(g:Group){
    if(g.concept!=="FREIGHT")return [];
    // Short names are hints only. Only exact, confirmed routes enter the price index.
    const first=(s:string)=>textKey(s).split(" ")[0];
    return this.catalog.offers.filter(o=>o.operation===g.operation &&
      textKey(o.origin)===textKey(g.origin)&&textKey(o.destination)===textKey(g.destination)&&
      first(o.supplier)===first(g.supplier));
  }
  go(view:string,row?:Draft){
    if(view==="paste"&&this.edited.length){
      if(!confirm("¿Descartar los precios que escribiste por ruta?"))return;
      this.rows.forEach(r=>this.clear(r));
    }
    if(view==="routes"&&this.paste.trim()){
      if(!confirm("¿Descartar el texto pegado desde Excel?"))return;
      this.paste="";
    }
    this.view=view;this.selected=row;this.error="";this.query="";this.filter();
  }
  filter(){
    this.page=0;
    const q=textKey(this.query);
    this.visible=this.rows.filter(r=>(!this.onlyMissing||r.priced<r.count)&&searchText(fields(r)).includes(q));
    this.saved=this.catalog.rates.filter(r=>searchText([...fields(r),r.start,r.end,r.source]).includes(q));
    this.offers=(this.scan?.offers??this.catalog.offers).filter(o=>
      (!this.selected||o.operation===this.selected.operation) &&
      searchText([o.supplier,o.operation,o.origin,o.destination,o.detail,o.source,o.validity]).includes(q));
    if(this.selected){
      const candidates = new Set(this.selected.options);
      this.offers.sort((a,b)=>Number(candidates.has(b))-Number(candidates.has(a)));
    }
  }
  pick(row:Draft,o:Offer){
    if((textKey(row.supplier)!==textKey(o.supplier)||!row.options.includes(o)) && !confirm("El proveedor o la ruta no coinciden exactamente. ¿Confirmas la equivalencia para este grupo?"))return;
    row.price=o.price;row.currency=o.currency;row.unit=o.unit;row.offer=o;
    this.go("routes");this.onlyMissing=false;this.filter();
    this.page=Math.floor(this.visible.indexOf(row)/this.size);
  }
  clear(r:Draft){r.offer=undefined;r.price="";r.currency="";r.unit="SERVICIO";}
  year(){this.start=this.month.slice(0,4)+"-01";this.end=this.month.slice(0,4)+"-12";}
  template(){
    if(this.paste.trim()&&!confirm("¿Sustituir el texto actual por la plantilla del mes?"))return;
    this.paste=tsv([["Empresa","Proveedor","Concepto","Operacion","Origen","Destino","Desde","Hasta","Moneda","Unidad","Tarifa"],
      ...this.rows.map(r=>[...fields(r),this.start,this.end,"","SERVICIO",""])]);
  }
  private loading(value:boolean){
    this.busy=value;this.busyChange.emit(value);this.cd.markForCheck();
  }
  async upload(input:HTMLInputElement){
    const file=input.files?.[0];input.value="";
    if(!file||this.busy||!this.canSave)return;
    if(file.size>64*1024*1024){this.error="El archivo supera 64 MB.";return;}
    if(this.dirty&&!confirm("¿Descartar los cambios de tarifas sin guardar y revisar el archivo?"))return;
    this.rows.forEach(r=>this.clear(r));this.paste="";this.scan=undefined;this.replace=false;
    this.go("import");this.loading(true);
    try{
      this.scan=await this.api.request<Scan>(endpoint+"/preview","POST",file,this.controller.signal);
      this.filter();
    }catch(e){this.error=e instanceof Error?e.message:"No se pudo leer el archivo.";}
    finally{this.loading(false);}
  }
  discardScan(){this.scan=undefined;this.go("routes");}
  async apply(persist:boolean){
    this.error="";
    let prices:Rate[]=[];
    let offers:Offer[]=[];
    let note="";
    if(this.view==="paste"){
      const result=parsePaste(this.paste);
      if(result.errors.length){
        this.error="Revisa la fila "+result.errors.slice(0,8).join(", ")+". Verifica las 11 columnas, moneda, vigencia e importe.";
        return;
      }
      prices=result.rates;
      if(result.skipped)note=" · Filas sin precio omitidas · "+result.skipped;
    }else if(this.view==="import"&&this.scan){
      prices=this.scan.rates;offers=this.scan.offers;
    }else{
      if(!monthPattern.test(this.start)||!monthPattern.test(this.end)||this.start>this.end){
        this.error="Verifica las fechas de inicio y fin.";return;
      }
      for(const r of this.edited){
        if(!r.currency||!positive(r.price)){
          this.error="Completa la moneda y el precio de "+r.supplier+" ("+r.origin+" → "+r.destination+").";return;
        }
        prices.push({company:r.company,supplier:r.supplier,concept:r.concept,operation:r.operation,
          origin:r.origin,destination:r.destination,start:this.start,end:this.end,currency:r.currency,
          price:r.price,unit:r.unit,source:r.offer?(r.offer.source+" · "+r.offer.detail).slice(0,350):"Captura por ruta"});
      }
    }
    if(!prices.length&&!offers.length){this.error="Completa al menos una tarifa con moneda e importe. Las filas vacías se omiten.";return;}
    if(this.edited.some(r=>r.offer)&&!persist&&
        !confirm("¿Confirmas que las ofertas elegidas corresponden al equipo, modalidad y vigencia de todos los cargos de sus grupos?"))return;
    if(!persist){
      this.applied.emit({temporary:prices,message:"Tarifas del escenario · "+prices.length+note});
      return;
    }
    if(!this.canSave||this.busy)return;
    const overlapping=prices.some(p=>this.catalog.rates.some(r=>key(p)===key(r)&&p.start<=r.end&&p.end>=r.start));
    if(overlapping&&!this.replace){
      this.error="Ya hay precios guardados para ese periodo. Revisa las fechas y confirma la sustitución si corresponde.";return;
    }
    const confirmation= (offers.length?"Ofertas para consultar · "+offers.length+". ":"")+
      (prices.length?"Tarifas que se aplicarán por ruta · "+prices.length+". ":"")+
      (this.edited.some(r=>r.offer)?"Verifica equipo, vigencia y modalidad. El precio se usará para todo el grupo. ":"")+
      (overlapping?"Se sustituirán los precios que coincidan en ese periodo. ":"")+
      "¿Guardar en el catálogo compartido?";
    if(!confirm(confirmation))return;
    await this.save({rates:prices,offers,replace:this.replace},"Catálogo guardado"+note);
  }
  async remove(r:Rate){
    if(!this.canSave||this.busy||!confirm("¿Retirar la tarifa de "+r.supplier+" de "+r.start+" a "+r.end+" para futuras simulaciones?"))return;
    await this.save({remove:[r]},"Tarifa retirada");
  }
  private async save(change:object,message:string){
    this.loading(true);this.error="";
    try{
      const catalog=await this.api.request<Catalog>(endpoint,"POST",{revision:this.catalog.revision,...change},this.controller.signal);
      this.applied.emit({catalog,message:message+" · "+catalog.rates.length+" tarifas · "+catalog.offers.length+" ofertas"});
    }catch(e){this.error=e instanceof Error?e.message:"No se pudo guardar el catálogo.";}
    finally{this.loading(false);}
  }
}
