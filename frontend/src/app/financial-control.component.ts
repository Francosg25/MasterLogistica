import { Component, computed, input, output, signal } from "@angular/core";
import { IconComponent } from "./icon.component";
import { ControlCurrency, ControlRank, ControlSummary, QueueKey, ControlItem, FinanceSearch, queueDefinitions } from "./financial-control.types";
import { amountUnits, money, calendarDate } from "./finance-format";
import { HomeQueue } from "./finance.types";
import { FinancialReviewComponent } from "./financial-review.component";
import { InvoiceSelection } from "./analytics.types";

@Component({
  selector:"financial-control",
  standalone:true,
  imports:[IconComponent,FinancialReviewComponent],
  templateUrl:"./financial-control.component.html",
  styleUrl:"./financial-control.component.css",
})
export class FinancialControlComponent {
  readonly summary = input.required<ControlSummary>();
  readonly currency = input.required<ControlCurrency>();
  readonly demoQueues = input<Partial<Record<QueueKey,ControlItem[]>> | null>(null);
  readonly loading = input(false);
  readonly currencyChanged = output<ControlCurrency>();
  readonly reportOpened = output<string>();
  readonly queueOpened = output<HomeQueue>();
  readonly searchOpened = output<FinanceSearch>();
  readonly referenceOpened = output<{id:string;reference:string}>();
  readonly invoiceSelectionOpened = output<InvoiceSelection>();
  readonly group = computed(()=>this.summary().currencies.find(c=>c.currency===this.currency())!);
  readonly queueDefinitions = queueDefinitions;
  readonly review = signal<{key:QueueKey;owner:string} | null>(null);
  readonly ranking = signal<"accounts"|"business_units">("accounts");
  readonly expandedRank = signal(false);
  readonly money = money;
  readonly calendarDate = calendarDate;
  readonly rows = computed(()=>this.group().queues);
  readonly rankingRows = computed(()=>this.group()[this.ranking()].slice(0,this.expandedRank()?undefined:5));
  readonly progress = computed(()=>{
    const g=this.group(), total=amountUnits(g.invoiced), applied=amountUnits(g.applied);
    if(total<=0n) return null;
    return Number(applied*1000n/total)/10;
  });
  readonly periodLabel = computed(()=>({OPEN:"Abierto",CLOSING:"En cierre",CLOSED:"Cerrado"} as Record<string,string>)[this.summary().period_status||""]||"Sin periodo registrado");
  readonly visibleQueues = computed(()=>queueDefinitions.filter(q=>q.key!=="pending"&&q.key!=="live"&&this.rows()[q.key]!==undefined));
  rankPercent(row:ControlRank) {
    const total=amountUnits(this.group().invoiced);
    if(total<=0n) return 0;
    return Math.min(100,Number(amountUnits(row.amount)*1000n/total)/10);
  }
  rankLabel(key:string){return key==="__unassigned__"?this.ranking()==="accounts"?"Sin cuenta asignada":"Sin BU asignada":key;}
  openRank(row:ControlRank) {
    const month=this.summary().month.slice(0,7);
    this.invoiceSelectionOpened.emit({query:{from_month:month,to_month:month,currency:this.currency(),
      business_unit:[],operation_code:[],company:"",reference:""},
      category:{dimension:this.ranking()==="accounts"?"account":"business_unit",key:row.key},returnTo:"home"});
  }
  openQueue(key:QueueKey,owner=""){if(!this.loading()) this.review.set({key,owner});}
}
