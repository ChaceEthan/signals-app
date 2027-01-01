'use strict';
/** One lifecycle label everywhere: cards, detail, history, insights.
 * Derived only from stored fields — never invented. TP1/TP2 are
 * milestones: signal stays ACTIVE (trailing) after TP1/TP2 until the
 * stop/timeout closes it, and the banner says so. */
function iso(v){ if(!v) return null; const t=typeof v==='number'?v:Date.parse(v); return Number.isFinite(t)?new Date(t).toISOString():null; }
function lifecycleOf(s,opts={}){
  if(!s) return null;
  const milestones=[];
  if(s.tp1HitAt) milestones.push({code:'TP1_DONE',label:'TP1 DONE ✅',at:iso(s.tp1HitAt)});
  if(s.tp2HitAt) milestones.push({code:'TP2_DONE',label:'TP2 DONE ✅',at:iso(s.tp2HitAt)});
  const finalR=(s.resultR===null||s.resultR===undefined)?null:Number(s.resultR);
  if(s.status==='active'){
    if(opts.marketPaused) return {code:'PAUSED',label:'⏸️ PAUSED — market closed',detail:`Active ${s.direction||''} paused — resumes when the market reopens`.trim(),at:iso(s.createdAt),active:true,paused:true,milestones,finalR:null};
    const ref=Number(opts.referencePrice ?? s.lastQuotePrice);
    const stop=Number(s.trailingStop ?? s.stopLoss);
    const buy=s.direction==='BUY';
    const monitoredAt=opts.lastMonitoredAt||s.lastMonitoredAt||null;
    const nowMs=opts.now?Date.parse(opts.now):Date.now();
    const monMs=monitoredAt?Date.parse(monitoredAt):NaN;
    const stale=Number.isFinite(monMs)&&Number.isFinite(nowMs)&&(nowMs-monMs)>15*60000;
    const staleNote=stale?' · ⚠️ STALE DATA — last monitored over 15 min ago':'';
    if(Number.isFinite(ref)&&Number.isFinite(stop)&&(buy?ref<=stop:ref>=stop))
      return {code:'SL_BREACHED',label:'SL BREACHED ❌',detail:'Latest known price crossed the stop — closing, do not enter'+staleNote,at:iso(opts.referencePriceAt||s.lastQuoteAt)||iso(s.createdAt),active:false,breached:true,stale,milestones,finalR:null};
    const tp2=Number(s.takeProfit2), tp1=Number(s.takeProfit1);
    if(!s.tp2HitAt&&Number.isFinite(ref)&&Number.isFinite(tp2)&&(buy?ref>=tp2:ref<=tp2))
      return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached (latest price) — still ACTIVE, trailing stop protects the rest'+staleNote,at:iso(opts.referencePriceAt||s.lastQuoteAt),active:true,stale,milestones,finalR:null};
    if(!s.tp1HitAt&&Number.isFinite(ref)&&Number.isFinite(tp1)&&(buy?ref>=tp1:ref<=tp1))
      return {code:'TP1_DONE',label:'TP1 DONE ✅',detail:'TP1 reached (latest price) — still ACTIVE toward TP2 / trailing stop'+staleNote,at:iso(opts.referencePriceAt||s.lastQuoteAt),active:true,stale,milestones,finalR:null};
    if(s.tp2HitAt) return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached — still ACTIVE, trailing stop protects the rest'+staleNote,at:iso(s.tp2HitAt),active:true,stale,milestones,finalR:null};
    if(s.tp1HitAt) return {code:'TP1_DONE',label:'TP1 DONE ✅',detail:'TP1 reached — still ACTIVE toward TP2 / trailing stop'+staleNote,at:iso(s.tp1HitAt),active:true,stale,milestones,finalR:null};
    return {code:'ACTIVE',label:`ACTIVE ${s.direction||''}`.trim(),detail:'Still open — TP1/TP2/SL not reached yet'+staleNote,at:iso(s.createdAt),active:true,stale,milestones,finalR:null};
  }
  const at=iso(s.resolvedAt||s.closedAt);
  const outcome=String(s.outcome||s.status||'').toLowerCase();
  if(outcome.includes('timeout')||outcome.includes('expir'))
    return {code:'EXPIRED',label:'EXPIRED ⏱',detail:'Time stop reached',at,active:false,milestones,finalR};
  if(outcome.includes('sl')||outcome.includes('stop')){
    // Trailing stop can close in profit after TP milestones: that is
    // not an SL loss. Initial-stop / negative close = SL HIT.
    const profit=finalR!==null&&finalR>0;
    if(!profit) return {code:'SL_HIT',label:'SL HIT ❌',detail:'Stop loss hit',at,active:false,milestones,finalR};
    return s.tp2HitAt
      ? {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached — trailing stop closed in profit',at,active:false,milestones,finalR}
      : {code:'CLOSED_PROFIT',label:'CLOSED IN PROFIT ✅',detail:'Trailing stop closed in profit',at,active:false,milestones,finalR};
  }
  if(s.tp2HitAt&&(finalR===null||finalR>0)) return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached',at,active:false,milestones,finalR};
  return {code:'RESOLVED',label:finalR!==null&&finalR>0?'CLOSED IN PROFIT ✅':finalR!==null&&finalR<0?'CLOSED IN LOSS ❌':'RESOLVED',detail:'Signal finished',at,active:false,milestones,finalR};
}
module.exports={lifecycleOf};
