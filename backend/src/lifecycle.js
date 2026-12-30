'use strict';
/** One lifecycle label everywhere: cards, detail, history, insights.
 * Derived only from stored fields — never invented. TP1/TP2 are
 * milestones: signal stays ACTIVE (trailing) after TP1/TP2 until the
 * stop/timeout closes it, and the banner says so. */
function iso(v){ if(!v) return null; const t=typeof v==='number'?v:Date.parse(v); return Number.isFinite(t)?new Date(t).toISOString():null; }
function lifecycleOf(s){
  if(!s) return null;
  const milestones=[];
  if(s.tp1HitAt) milestones.push({code:'TP1_DONE',label:'TP1 DONE ✅',at:iso(s.tp1HitAt)});
  if(s.tp2HitAt) milestones.push({code:'TP2_DONE',label:'TP2 DONE ✅',at:iso(s.tp2HitAt)});
  const finalR=(s.resultR===null||s.resultR===undefined)?null:Number(s.resultR);
  if(s.status==='active'){
    if(s.tp2HitAt) return {code:'TP2_DONE',label:'TP2 DONE ✅',detail:'TP2 reached — still ACTIVE, trailing stop protects the rest',at:iso(s.tp2HitAt),active:true,milestones,finalR:null};
    if(s.tp1HitAt) return {code:'TP1_DONE',label:'TP1 DONE ✅',detail:'TP1 reached — still ACTIVE toward TP2 / trailing stop',at:iso(s.tp1HitAt),active:true,milestones,finalR:null};
    return {code:'ACTIVE',label:`ACTIVE ${s.direction||''}`.trim(),detail:'Still open — TP1/TP2/SL not reached yet',at:iso(s.createdAt),active:true,milestones,finalR:null};
  }
  const at=iso(s.resolvedAt||s.closedAt);
  const outcome=String(s.outcome||s.status||'').toLowerCase();
  if(outcome.includes('timeout')||outcome.includes('expir'))
    return {code:'EXPIRED',label:'EXPIRED ⏱',detail:'Time stop — closed at market',at,active:false,milestones,finalR};
  if(outcome.includes('sl')||outcome.includes('stop')){
    // Trailing stop can close in profit after TP milestones: that is
    // not an SL loss. Initial-stop / negative close = SL HIT.
    const profit=finalR!==null&&finalR>0;
    return profit
      ? {code:'CLOSED',label:'CLOSED ✅',detail:'Trailing stop closed in profit',at,active:false,milestones,finalR}
      : {code:'SL_HIT',label:'SL HIT ❌',detail:'Stop loss hit — signal closed',at,active:false,milestones,finalR};
  }
  return {code:'CLOSED',label:'CLOSED',detail:'Signal closed',at,active:false,milestones,finalR};
}
module.exports={lifecycleOf};
