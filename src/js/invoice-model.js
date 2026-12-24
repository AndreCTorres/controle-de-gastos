import { cents,clone,newId } from './finance.js';
export function invoiceSummary(sections,invoice){
 const items=sections.flatMap(s=>s.items??[]).filter(i=>i.invoiceId===invoice.id);
 const transactions=items.filter(i=>i.invoicePosition!=null);
 const allocations=items.filter(i=>i.invoiceSplitOf!=null);
 const sourceById=new Map(transactions.map(i=>[i.id,i]));
 const totalCents=items.reduce((s,i)=>s+cents(i.val),0);
 const sourceAmount=i=>i.originalAmountCents==null?cents(i.val):Number(i.originalAmountCents);
 const chargesCents=transactions.filter(i=>sourceAmount(i)>0).reduce((s,i)=>s+sourceAmount(i),0);
 const creditsCents=transactions.filter(i=>sourceAmount(i)<0).reduce((s,i)=>s+sourceAmount(i),0);
 const review=transactions.filter(i=>i.needsReview&&!i.categoryConfirmed);
 const allocationsValid=allocations.every(i=>i.invoicePosition==null&&i.invoiceKind==='allocation'&&i.source==='nubank-allocation'&&cents(i.val)>0&&sourceById.has(i.invoiceSplitOf))
  &&new Set(allocations.map(i=>i.invoiceSplitOf)).size===allocations.length
  &&transactions.every(i=>sourceAmount(i)===cents(i.val)+allocations.filter(a=>a.invoiceSplitOf===i.id).reduce((s,a)=>s+cents(a.val),0));
 return {items,transactions,allocations,totalCents,chargesCents,creditsCents,review,
  reconciled:allocationsValid&&totalCents===Number(invoice.total_cents)&&transactions.length===invoice.entry_count};
}

function sourceForSplit(data,invoiceId,itemId){
 const matches=data.sections.flatMap(section=>section.items.filter(item=>item.id===itemId&&item.invoiceId===invoiceId&&item.invoicePosition!=null).map(item=>({section,item})));
 if(matches.length!==1||!Number.isSafeInteger(Number(matches[0].item.originalAmountCents))||Number(matches[0].item.originalAmountCents)<=1)
  throw Error('Escolha uma compra positiva da fatura para dividir.');
 return matches[0];
}
export function splitInvoiceItem(data,invoiceId,itemId,targetSectionId,partValue){
 const next=clone(data),{section:sourceSection,item:source}=sourceForSplit(next,invoiceId,itemId);
 const target=next.sections.find(section=>section.id===targetSectionId&&section.id!=='nbcat_carryover');
 if(!target||target===sourceSection)throw Error('Escolha outra categoria para a segunda parte.');
 const original=Number(source.originalAmountCents),part=cents(partValue);
 if(part<=0||part>=original)throw Error('Informe um valor maior que zero e menor que o total da compra.');
 const existing=next.sections.flatMap(section=>section.items.filter(item=>item.invoiceSplitOf===itemId).map(item=>({section,item})));
 if(existing.length>1||existing.some(({item})=>item.invoiceId!==invoiceId||item.invoicePosition!=null||item.invoiceKind!=='allocation'||item.source!=='nubank-allocation')||
    cents(source.val)+(existing[0]?cents(existing[0].item.val):0)!==original)
  throw Error('A divisão existente não confere com o valor original. Recarregue o mês.');
 source.val=((original-part)/100).toFixed(2);
 if(existing.length){
  const {section,item}=existing[0];section.items.splice(section.items.indexOf(item),1);
  item.val=(part/100).toFixed(2);target.items.push(item);
 }else target.items.push({
  id:newId(),label:'Parte de '+source.label.slice(0,110),val:(part/100).toFixed(2),
  source:'nubank-allocation',invoiceId,invoiceKind:'allocation',invoiceSplitOf:itemId,
  sourceCardLast4:source.sourceCardLast4,
 });
 return next;
}
export function removeInvoiceSplit(data,invoiceId,itemId){
 const next=clone(data),{item:source}=sourceForSplit(next,invoiceId,itemId);
 const existing=next.sections.flatMap(section=>section.items.filter(item=>item.invoiceSplitOf===itemId).map(item=>({section,item})));
 if(existing.length!==1||existing[0].item.invoiceId!==invoiceId||existing[0].item.invoiceKind!=='allocation'||existing[0].item.source!=='nubank-allocation'||
    cents(source.val)+cents(existing[0].item.val)!==Number(source.originalAmountCents))
  throw Error('Não foi possível remover a divisão. Recarregue o mês.');
 existing[0].section.items.splice(existing[0].section.items.indexOf(existing[0].item),1);
 source.val=(Number(source.originalAmountCents)/100).toFixed(2);
 return next;
}
export function applyInvoiceCategories(data,invoiceId,choices){
 const next=clone(data),seen=new Set();
 for(const choice of choices){
  if(seen.has(choice.itemId))throw Error('Lançamento repetido na revisão.');seen.add(choice.itemId);
  const from=next.sections.find(s=>s.items.some(i=>i.id===choice.itemId&&i.invoiceId===invoiceId));
  const dest=next.sections.find(s=>s.id===choice.sectionId);
  if(!from||!dest)throw Error('Categoria ou lançamento indisponível. Abra a revisão novamente.');
  const index=from.items.findIndex(i=>i.id===choice.itemId),item=from.items[index];
  item.needsReview=false;item.categoryConfirmed=true;item.categoryOrigin='manual';
  if(from!==dest){from.items.splice(index,1);dest.items.push(item);}
 }
 return next;
}
