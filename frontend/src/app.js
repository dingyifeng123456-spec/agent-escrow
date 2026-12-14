/* ================= app state ================= */
const readClient=createClient({chain:studioDevnet});
let account=null, writeClient=null, balanceWei=null, chainOk=false, pending=false;
/* One write action at a time, from the click that opens its dialog
   until its receipt is rendered. Guards double-clicks and stacking. */
let actionBusy=false;
let pendingTx=null;               // {hash,method,account,dealId,startedAt}
const busy=()=>pending||actionBusy;
/* One scroll behaviour everywhere: an explicit "smooth" passed to
   scrollIntoView would override the reduced-motion CSS rule, so
   every programmatic scroll asks here first. */
const scrollBehavior=()=>(window.matchMedia
  &&window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  ?"auto":"smooth";
/* Every target="_blank" link says so to assistive tech, not only
   with the visual arrow: a new tab that arrives unannounced
   strands screen-reader and switch users away from the deal
   they were reading (WCAG G201). */
const extLinkNote=()=>` <span class="sr-only">(${esc(t("opensNewTab"))})</span>`;
let cache={stats:null,board:null,mine:null,settled:null,activity:null,seller:null,shared:null};
/* Pull-payment credit (get_claimable): nonzero only when a payout
   push to this account failed and was credited instead. Null
   means unknown / unsupported deployment, never zero. */
let claimableWei=null, claimableAccount=null, claimableLoadingFor=null;
/* Capability probe result: the deployment's interface_version
   from get_stats, read at startup (loadStats) and on every
   refresh. Null until a stats read answers -- unknown disables
   nothing (see helpers); 0 is the older deployment that
   reports no version, which disables the gated actions. */
let interfaceVersion=null;
/* Own seller availability (interface 15): null until read
   for the connected account; the panel and the pre-signing
   checks read it, and a failed read leaves it null rather
   than claiming available. */
let myAvailability=null, myAvailabilityAccount=null;
/* Own buyer spending limits (interface 16): null until read
   for the connected account; the panel and the create
   form's pre-signing check read it, and a failed read
   leaves it null rather than claiming uncapped. */
let mySpendingLimits=null, mySpendingAccount=null;
/* Own saved searches (interface 18): null until read for
   the connected account; the board panel reads it, and a
   failed read leaves it null rather than claiming none. */
let mySavedSearches=null, mySavedSearchesAccount=null;
let loadErr={};              // section key -> true when its last load failed
let mode="open";             // open (default) | seller
let payMode="single";        // single | milestones
let boardQuery="", boardState="LISTED", boardSort="newest", boardTag="";
let boardMinGen="", boardMaxGen="";
let boardHasMore=false, boardLoadingMore=false, boardDegraded=false;
/* Pages of 100 already pulled in via "load older deals", and the
   offset the next page starts at. A refresh re-reads that many
   pages instead of collapsing the board back to the first one. */
let boardLoadedPages=0, boardNextOffset=0;
let openLoadedPages=0, openNextOffset=0, openHasMore=false;
let mineQuery="", mineRole="BUYER", mineState="ALL",
    mineNeedsAction=false, mineTerminalOpen=false;
/* My Deals pages like the board (50 at a time): a refresh re-reads
   every loaded page instead of collapsing back to the newest 50.
   Deployments without get_deals_by_user_page fall back to the
   legacy single read and simply offer no older page. */
let mineHasMore=false, mineLoadingMore=false, mineLoadedPages=0,
    mineNextOffset=0, mineAccount=null, minePagingUnsupported=false;
/* Activity pages 20 at a time through get_activity_page; a refresh
   re-reads every loaded page instead of collapsing back to the
   newest 20. Deployments without the paged view (the live v3) fall
   back to the legacy get_activity read and offer no older page. */
const ACTIVITY_PAGE=20;
let activityHasMore=false, activityLoadingMore=false,
    activityLoadedPages=0, activityNextOffset=0,
    activityPagingUnsupported=false;
/* Last good activity page survives reloads: on a slow network the
   feed shows the cached events (marked stale on refresh failure)
   instead of an error wall every visit. */
const ACTIVITY_CACHE_KEY="agent-escrow-activity-v1";
function restoreActivityCache(){
  try{
    const rows=JSON.parse(localStorage.getItem(ACTIVITY_CACHE_KEY)||"null");
    if(Array.isArray(rows)&&rows.length) cache.activity=rows;
  }catch(e){}
}
function saveActivityCache(){
  try{
    if(Array.isArray(cache.activity)&&cache.activity.length)
      localStorage.setItem(ACTIVITY_CACHE_KEY,
        JSON.stringify(cache.activity.slice(0,ACTIVITY_PAGE)));
  }catch(e){}
}
restoreActivityCache();
/* When each section last loaded successfully, and whether the data on
   screen is stale because the latest refresh failed. */
let lastUpdated={}, staleSections={};
const refreshingSections=new Set();
let sharedId=null;
const loadSeq={};
function nextLoadSeq(key){ loadSeq[key]=(loadSeq[key]||0)+1; return loadSeq[key]; }           // deal id from a #deal=<id> deep link

/* A hung RPC must not leave skeletons spinning forever. */
/* Identical in-flight reads share one RPC call (board and settled
   both read get_deals; stats fallbacks overlap section loads), and
   at most 3 reads run at once: firing ~10 heavy reads in parallel
   at the Studio RPC throttled/timed out whole sections on slower
   networks, which surfaced as a persistent load-failure banner. */
const readInFlight=new Map();
let readSlots=3; const readWaiters=[];
function acquireReadSlot(){
  if(readSlots>0){ readSlots--; return Promise.resolve(); }
  return new Promise(r=>readWaiters.push(r));
}
function releaseReadSlot(){
  const next=readWaiters.shift();
  if(next) next(); else readSlots++;
}
function read(fn,args=[]){
  const key=fn+"|"+args.map(x=>String(x)).join(",");
  if(readInFlight.has(key)) return readInFlight.get(key);
  const p=(async()=>{
    await acquireReadSlot();
    try{ return await readWithRetry(fn,args); }
    finally{ releaseReadSlot(); }
  })();
  readInFlight.set(key,p);
  const done=()=>{ if(readInFlight.get(key)===p) readInFlight.delete(key); };
  p.then(done,done);
  return p;
}
async function readWithRetry(fn,args){
  /* Transient RPC hiccups (timeout/403/408/429/5xx/network) retry
     three times with backoff before any section reports a load
     failure, so a single dropped read never raises the banner.
     Deterministic errors (revert/unknown method/abort) fail
     immediately. */
  for(let attempt=0;;attempt++){
    try{
      const raw=await Promise.race([
        readClient.readContract({address:CONTRACT,functionName:fn,args}),
        new Promise((_,rej)=>setTimeout(()=>rej(new Error("read timeout: "+fn)),40000)),
      ]);
      return parseMaybe(raw);
    }catch(e){
      if(attempt>=2||!isTransientReadError(e)) throw e;
      await new Promise(r=>setTimeout(r,1500*(attempt+1)*(attempt+1)
        +Math.floor(Math.random()*400)));
    }
  }
}

/* Refresh one section with a busy state on its button. Loaders return
   true/false instead of throwing, and record failures in loadErr so the
   section can show an error state instead of a misleading empty state. */
const SECTIONS={
  board:{load:()=>loadBoard(),render:()=>renderBoard(),list:"boardList"},
  mine:{load:()=>loadMine(),render:()=>renderMine(),list:"myList"},
  settled:{load:()=>loadSettled(),render:()=>renderSettled(),list:"settledList"},
  activity:{load:()=>loadActivity(),render:()=>renderActivity(),list:"activityList"},
};
/* Board / My Deals filter state lives in the URL query string
   (helpers: filterStateToQuery / parseFilterQuery), so a filtered
   view survives reload, can be shared, and back/forward restores
   it. Typing replaces the current entry; discrete controls push
   a new one. The hash (section anchors, #deal=<id>) is preserved. */
function currentFilterState(){
  return {boardQuery,boardState,boardSort,boardTag,
    boardMinGen,boardMaxGen,
    mineQuery,mineRole,mineState,mineNeedsAction};
}
function syncFilterQuery(push=false){
  /* Unknown parameters (tracking tags and the like) are kept;
     only the filter keys are rewritten. */
  const params=new URLSearchParams(location.search||"");
  for(const key of Object.values(FILTER_QUERY_KEYS)) params.delete(key);
  for(const [key,value] of new URLSearchParams(
      filterStateToQuery(currentFilterState())))
    params.set(key,value);
  const query=params.toString();
  if(query===(location.search||"").replace(/^\?/,"")) return;
  try{
    history[push?"pushState":"replaceState"](null,"",
      location.pathname+(query?"?"+query:"")+location.hash);
  }catch(e){}
}
function applyFilterState(state){
  boardQuery=state.boardQuery; boardState=state.boardState;
  boardSort=state.boardSort; boardTag=state.boardTag||"";
  boardMinGen=state.boardMinGen||""; boardMaxGen=state.boardMaxGen||"";
  mineQuery=state.mineQuery; mineRole=state.mineRole;
  mineState=state.mineState; mineNeedsAction=state.mineNeedsAction;
  const bq=$("boardQuery"); if(bq) bq.value=boardQuery;
  const bt=$("boardTag"); if(bt) bt.value=boardTag;
  const bmin=$("boardMin"); if(bmin) bmin.value=boardMinGen;
  const bmax=$("boardMax"); if(bmax) bmax.value=boardMaxGen;
  const mq=$("mineQuery"); if(mq) mq.value=mineQuery;
  fillBoardFilters(); fillMineFilters();
  renderBoard(); renderMine();
}
window.addEventListener("popstate",()=>
  applyFilterState(parseFilterQuery(location.search)));
function fmtClock(ms){
  try{ return new Date(ms).toLocaleTimeString(lang==="zh"?"zh-CN":"en-US",
    {hour:"2-digit",minute:"2-digit",second:"2-digit"}); }
  catch(e){ return new Date(ms).toISOString().slice(11,19); }
}
function renderUpdated(){
  for(const key of Object.keys(SECTIONS)){
    const el=$(key+"Updated"); if(!el) continue;
    const at=lastUpdated[key];
    el.textContent=!at?"":staleSections[key]
      ?t("staleData",{time:fmtClock(at)})
      :t("updatedAt",{time:fmtClock(at)});
    el.classList.toggle("stale",!!staleSections[key]);
  }
}
function markUpdated(key){
  lastUpdated[key]=Date.now(); delete staleSections[key]; renderUpdated();
}
function markStale(key){
  if(lastUpdated[key]) staleSections[key]=true;
  renderUpdated();
}
/* Re-rendering a section replaces its innerHTML, which drops keyboard
   focus to <body> if the focused control was inside it. Capture a
   descriptor of the focused element before a refresh and restore it
   afterwards — but only if focus was actually lost, never steal it
   from wherever the user moved in the meantime. */
function captureFocus(){
  const el=document.activeElement;
  if(!el||el===document.body||!el.tagName) return null;
  if(el.id) return {id:el.id};
  const data={};
  for(const [k,v] of Object.entries(el.dataset||{})) data[k]=v;
  return {tag:el.tagName,data,href:el.getAttribute&&el.getAttribute("href"),
    cls:el.className||"",text:(el.textContent||"").trim().slice(0,80)};
}
/* Signature-compared section rendering: the 30-second refresh
   rebuilds each section's HTML from the fresh read, but when the
   result is byte-identical to what is already on screen the DOM is
   left untouched — no lost focus, scroll jump, collapsed <details>,
   or re-announced live region. When the HTML does change, open
   <details> state is captured first and restored
   after, keyed by deal (and milestone) so a reordered list keeps
   each card's own state. Callers wire listeners only when this
   returns true; the existing listeners survive a skipped render. */
const lastSectionHtml={};
function detailsKey(d){
  if(d.id) return "#"+d.id;
  const card=d.closest("[data-deal-id]");
  const ms=d.closest(".ms");
  return [card?card.dataset.dealId:"",ms?(ms.dataset.msIdx||""):"",
    d.className||""].join("|");
}
function captureExpandState(root){
  const openDetails=new Set();
  root.querySelectorAll("details[open]").forEach(d=>
    openDetails.add(detailsKey(d)));
  return {openDetails};
}
function restoreExpandState(root,state){
  if(state.openDetails.size)
    root.querySelectorAll("details").forEach(d=>{
      if(state.openDetails.has(detailsKey(d))) d.open=true;
    });
}
function setSectionHtml(el,html){
  if(!el) return false;
  const key=el.id||"";
  if(key&&lastSectionHtml[key]===html) return false;
  const state=captureExpandState(el);
  el.innerHTML=html;
  if(key) lastSectionHtml[key]=html;
  restoreExpandState(el,state);
  return true;
}
/* Live regions announce on every write, even an identical one:
   only write when the text actually changed. */
function setLiveText(el,text){
  if(el&&el.textContent!==text) el.textContent=text;
}
function restoreFocus(desc){
  if(!desc) return;
  const ae=document.activeElement;
  if(ae&&ae!==document.body) return;   // focus survived or user moved it
  let el=null;
  if(desc.id) el=$(desc.id);
  else{
    const cands=[...document.querySelectorAll(desc.tag.toLowerCase())];
    el=cands.find(c=>{
      for(const [k,v] of Object.entries(desc.data))
        if((c.dataset||{})[k]!==v) return false;
      if(desc.href&&c.getAttribute("href")!==desc.href) return false;
      if(!Object.keys(desc.data).length&&!desc.href)
        return (c.className||"")===desc.cls
          &&(c.textContent||"").trim().slice(0,80)===desc.text;
      return true;
    })||null;
  }
  if(el&&el.focus&&!el.disabled) el.focus({preventScroll:true});
}

/* A control that removes or hides itself (a dismissed banner, a
   load-more button on the last page) must hand focus somewhere
   deliberate instead of dropping it to <body>, where the next
   Tab restarts from the top of the page. */
const focusMain=()=>{ const m=$("top");
  if(m) m.focus({preventScroll:true}); };
/* IME composition (Chinese/Japanese/Korean input): Enter/Escape that
   merely confirm or cancel a composition must never trigger dialog,
   wallet-picker, or search actions. keyCode 229 is the legacy signal. */
const imeComposing=e=>!!(e&&(e.isComposing||e.keyCode===229));
/* Busy state without dropping keyboard focus: disabling the focused
   button moves focus to <body>, so a focused control gets
   aria-disabled instead (clicks are swallowed below) and keeps focus;
   unfocused controls disable normally. */
function setBusyDisabled(el,on){
  if(!el) return;
  if(on&&document.activeElement===el){
    el.setAttribute("aria-disabled","true"); el.disabled=false;
  }else if(on){ el.disabled=true; el.removeAttribute("aria-disabled"); }
  else{ el.disabled=false; el.removeAttribute("aria-disabled"); }
}
document.addEventListener("click",e=>{
  const b=e.target.closest&&e.target.closest('[aria-disabled="true"]');
  if(b){ e.preventDefault(); e.stopPropagation(); }
},true);
/* Contract method -> plain action label in the current language, so
   pending/history rows never show a raw snake_case method name. */
const METHOD_LABEL_KEYS={
  create_deal:"methodCreateDeal",create_milestone_deal:"methodCreateDeal",
  create_open_deal:"methodCreateOpenDeal",
  create_open_deal_with_listing_window:"methodCreateOpenDeal",
  create_open_deal_with_requirements:"methodCreateOpenDeal",
  create_open_deal_with_budget_range:"methodCreateBudgetRange",
  place_bid:"methodPlaceBid",withdraw_bid:"methodWithdrawBid",
  accept_bid:"methodAcceptBid",reject_bid:"methodRejectBid",
  accept_open_deal:"methodAcceptJob",accept_listing:"methodAcceptJob",
  submit_delivery:"methodSubmitDelivery",
  submit_delivery_with_evidence:"methodSubmitDelivery",
  dispute_delivery:"methodDisputeDelivery",
  request_revision:"methodRequestRevision",
  accept_delivery:"methodAcceptDelivery",
  judge_delivery:"methodJudgeDelivery",claim_timeout:"methodClaimTimeout",
  withdraw_dispute:"methodWithdrawDispute",
  respond_to_dispute:"methodRespondDispute",
  reply_to_dispute_response:"methodReplyDispute",
  leave_review:"methodLeaveReview",reply_to_review:"methodReplyReview",
  follow_seller:"methodFollowSeller",
  unfollow_seller:"methodUnfollowSeller",
  set_seller_availability:"methodSetAvailability",
  clear_seller_availability:"methodClearAvailability",
  set_buyer_spending_limits:"methodSetSpending",
  clear_buyer_spending_limits:"methodClearSpending",
  set_deal_tags:"methodSetTags",
  save_search:"methodSaveSearch",
  delete_saved_search:"methodDeleteSearch",
  release_partial:"methodReleasePartial",
  withdraw_payments:"methodWithdrawPayments",
  propose_settlement:"methodProposeSettlement",
  accept_settlement:"methodAcceptSettlement",
  revoke_settlement:"methodRevokeSettlement",
  extend_delivery_deadline:"methodExtendDeadline",
  extend_review_deadline:"methodExtendReview",
  withdraw_cancel_request:"methodWithdrawCancel",
  accept_deal:"methodAcceptDeal",reject_deal:"methodRejectDeal",
  expire_seller_accept:"methodExpireSellerAccept",
  continue_deal:"methodContinueDeal",terminate_deal:"methodTerminateDeal",
  batch_deal_actions:"methodBatchDealActions",
  expire_pause:"methodExpirePause",seller_abandon:"methodSellerAbandon",
  expire_listing:"methodExpireListing",cancel_deal:"methodCancelDeal",
  request_cancel:"methodRequestCancel",approve_cancel:"methodApproveCancel",
};
function methodLabel(method){
  /* Own entries only: a stored method naming an inherited
     Object.prototype member ("constructor" in a hand-edited
     history row) is an unknown method, not the member --
     t() on it returned the function itself as the label. */
  const name=String(method||"");
  const key=Object.prototype.hasOwnProperty.call(
    METHOD_LABEL_KEYS,name)?METHOD_LABEL_KEYS[name]:null;
  return key?t(key):(name||"—");
}
/* Remaining-time and waiting-time text refresh on their own timer:
   only the text nodes change, never a section re-render, so focus,
   scroll, and open <details> are untouched. */
function deadlineHtml(ts){
  return ts?`<time data-deadline-ts="${Number(ts)}" datetime="${esc(isoTs(ts))}" title="${esc(fmtTs(ts))}">${esc(deadlineText(ts))}</time>`:"";
}
function updateRelativeTimes(){
  document.querySelectorAll("[data-deadline-ts]").forEach(el=>{
    const text=deadlineText(Number(el.dataset.deadlineTs));
    if(el.textContent!==text) el.textContent=text;
  });
  document.querySelectorAll("[data-wait-since]").forEach(el=>{
    const text=elapsedText(Number(el.dataset.waitSince));
    if(el.textContent!==text) el.textContent=text;
  });
  /* Activity ages tick too: a feed left open (or a refresh that
     keeps failing) must not keep reading "just now" an hour on. */
  document.querySelectorAll("[data-ago-ts]").forEach(el=>{
    const text=agoText(Number(el.dataset.agoTs));
    if(el.textContent!==text) el.textContent=text;
  });
}
setInterval(()=>{ if(!document.hidden) updateRelativeTimes(); },20000);

/* A real refresh: re-read from the contract, keeping the current data
   on screen while it loads (no skeleton flash, no scroll jump). A
   failure keeps the stale data, marks it stale, and raises the
   persistent banner with a retry instead of blanking the section. */
async function refreshSection(key,btn){
  const s=SECTIONS[key]; if(!s||refreshingSections.has(key)) return false;
  refreshingSections.add(key);
  if(btn){ setBusyDisabled(btn,true); btn.textContent=t("loading"); }
  if(s.list) setBusy(s.list,true);
  s.render();
  let ok=false;
  try{ ok=await s.load(); }
  catch(e){
    /* Concurrent view switching can abort the in-flight request
       (AbortError / status 0): that is navigation, not a failure,
       so no banner and no failed-section state. */
    if(isAbortLikeError(e)) ok=true;
    else{ console.warn("refresh "+key,e); ok=false; }
  }
  finally{
    refreshingSections.delete(key);
    if(btn){ setBusyDisabled(btn,false); btn.textContent=t("refresh"); }
    s.render();   // clears the busy flag the renderers derive from cache
  }
  /* One section recovering must not clear the banner while another
     section (or the stats) is still failing: only a clean sweep of
     every loadErr retires it. */
  if(["stats","board","mine"].every(k=>!loadErr[k])) clearErrorBanner("load");
  /* A failed refresh with cached data still on screen is stale,
     not broken: the stale timestamp says so, no banner. Only a
     section with nothing to show (loadErr) raises it. */
  else if(!ok&&loadErr[key]&&["board","mine"].includes(key)) showErrorBanner(t("toastLoadFail"),()=>refreshSection(key,$(key+"Refresh")),"load",{msgKey:"toastLoadFail"});
  return ok;
}

/* Persistent error banners, sticky under the header and split into
   slots by failure kind ("load", "wallet", "action", "tx"): unlike a
   toast they stay until dismissed or resolved, and one kind of
   failure can never overwrite another the user still needs — a load
   error must not erase a broadcast-transaction warning. Retry
   re-runs the flow from its start (re-reading chain state and
   re-opening its dialog), never a blind resend of a transaction;
   the "tx" slot never carries an action retry at all. */
const errorBanners={};            // slot -> {msg,msgKey,msgVars,retry,retryLabelKey,hash}
let lastBannerHtml=null;
/* A banner outlives a language switch, so wherever the message
   is a known i18n key it is stored as a key and re-rendered in
   the selected language; only truly dynamic text (a broadcast
   failure detail) is stored pre-rendered. */
function showErrorBanner(msg,retry=null,slot="action",opts={}){
  errorBanners[slot]={msg:String(msg||""),msgKey:opts.msgKey||null,
    msgVars:opts.msgVars||null,retry,
    retryLabelKey:opts.retryLabelKey||"retry",hash:opts.hash||null};
  renderErrorBanner();
}
function clearErrorBanner(slot){
  if(slot){
    if(!errorBanners[slot]) return;
    delete errorBanners[slot];
  }else{
    if(!Object.keys(errorBanners).length) return;
    for(const k of Object.keys(errorBanners)) delete errorBanners[k];
  }
  renderErrorBanner();
}
function renderErrorBanner(){
  const el=$("errorBanners"); if(!el) return;
  const slots=["tx","action","wallet","load"].filter(s=>errorBanners[s]);
  const html=slots.map(slot=>{
    const st=errorBanners[slot];
    return `<div class="error-banner" role="alert" data-banner-slot="${esc(slot)}">
      <span class="eb-msg">${esc(st.msgKey?t(st.msgKey,st.msgVars):st.msg)}${st.hash
        ?` <a class="eb-hash" href="${EXPLORER}/tx/${esc(st.hash)}" target="_blank" rel="noopener">${esc(short(st.hash))} · ${esc(t("toastViewTx"))}${extLinkNote()}</a>`:""}</span>
      <span class="eb-acts">${(st.msgKey==="errWrongChain"
          ||st.msgKey==="errChainSwitch")
        ?`<button type="button" class="btn btn-gold btn-sm" data-banner-chain="${esc(slot)}">${esc(t("addSwitchStudio"))}</button>`:""}${st.retry
        ?`<button type="button" class="btn btn-gold btn-sm" data-banner-retry="${esc(slot)}">${esc(t(st.retryLabelKey))}</button>`:""}
      <button type="button" class="btn btn-ghost btn-sm" data-banner-dismiss="${esc(slot)}">${esc(t("bannerDismiss"))}</button></span>
    </div>`;
  }).join("");
  /* Retry closures may refresh even when the visible banner is
     identical; the delegated handler reads the current one. */
  if(html===lastBannerHtml) return;   // unchanged: keep DOM + focus
  lastBannerHtml=html;
  el.innerHTML=html;
  updateStickyOffsets();
}
$("errorBanners").addEventListener("click",async e=>{
  const chainBtn=e.target.closest("[data-banner-chain]");
  if(chainBtn){
    const slot=chainBtn.dataset.bannerChain;
    setBusyDisabled(chainBtn,true);
    try{
      await addOrSwitchStudioChain();
      clearErrorBanner(slot);
      toast(t("toastChainOk"));
    }catch(err){
      setBusyDisabled(chainBtn,false);
      toast(err&&err.code===4001?t("errRejected")
        :t("errChainSwitch"),true);
    }
    return;
  }
  const dismiss=e.target.closest("[data-banner-dismiss]");
  const retryBtn=e.target.closest("[data-banner-retry]");
  const btn=dismiss||retryBtn;
  if(!btn) return;
  const hadFocus=document.activeElement===btn;
  const slot=btn.dataset.bannerDismiss||btn.dataset.bannerRetry;
  const retry=retryBtn&&errorBanners[slot]&&errorBanners[slot].retry;
  clearErrorBanner(slot);
  /* The clicked button is gone: land on the next banner's action,
     or on main -- never on <body>. A retry that opens a dialog
     moves focus on from there itself. */
  if(hadFocus){
    const next=$("errorBanners")
      .querySelector("[data-banner-retry],[data-banner-dismiss]");
    if(next) next.focus({preventScroll:true}); else focusMain();
  }
  if(retry) retry();
});
/* Sticky banners sit below the sticky header (and below the fixed
   pending bar while it pushes the header down). */
function updateStickyOffsets(){
  const header=document.querySelector("header");
  const bar=$("pendingBar");
  const top=(header?header.offsetHeight:66)
    +(bar&&bar.classList.contains("show")?bar.offsetHeight:0)+8;
  document.documentElement.style.setProperty("--banner-top",top+"px");
  /* Anchor jumps clear the sticky header at its real height:
     the wrapped mobile header (wallet chip + switch/disconnect
     + nav row) is taller than any fixed CSS guess. */
  document.documentElement.style.scrollPaddingTop=top+"px";
  /* The pending-transaction strip sticks below any error banners
     instead of sliding underneath them. */
  const banners=$("errorBanners");
  const bannersH=banners?banners.offsetHeight:0;
  document.documentElement.style.setProperty("--pending-top",
    (top+bannersH+(bannersH?10:0))+"px");
}
window.addEventListener("resize",updateStickyOffsets);

/* ---- version notice + connection state ----
   The live contract is the older v3 deployment while this page also
   shows newer actions; say so once, remember the dismissal per
   deployment version, and never nag again for the same version.
   Offline is announced as soon as the browser reports it, and
   coming back online refreshes the chain data on its own. */
function capabilityVersionText(){
  return interfaceVersion===0
    ?t("capabilityVersionLegacy")
    :t("capabilityVersion",{version:interfaceVersion});
}
function capabilityReason(feature,action){
  return t("capabilityUnavailable",{action,
    required:FEATURE_MIN_INTERFACE_VERSION[feature],
    version:capabilityVersionText()});
}
/* Annotate action descriptors the probed deployment cannot
   run: the button stays visible, disabled, with the reason
   beside it -- hiding it would leave the user guessing
   whether the action exists at all. */
function markUnavailable(acts){
  for(const a of acts)
    if(a.feature&&featureAvailable(interfaceVersion,a.feature)===false)
      a.unavailable=capabilityReason(a.feature,a.label);
  return acts;
}
function unavailableNoteHtml(acts){
  const notes=acts.filter(a=>a.unavailable);
  return notes.length
    ?`<span class="capability-note">${notes.map(a=>esc(a.unavailable)).join(" ")}</span>`
    :"";
}
/* The banner follows the probe: unknown keeps the standing
   notice, a known older version names what was reported and
   that gated actions are disabled, and a current deployment
   needs no notice at all. Dismissal is remembered per probed
   version, so a redeployment shows it again. */
function versionBannerId(){
  return interfaceVersion===null
    ?VERSION_BANNER_ID:"interface-"+interfaceVersion;
}
function renderVersionBanner(){
  const el=$("versionBanner"); if(!el) return;
  if(interfaceVersion!==null
      &&interfaceVersion>=SUPPORTED_INTERFACE_VERSION){
    el.hidden=true; return;
  }
  const msg=el.querySelector(".nb-msg");
  if(msg) msg.textContent=interfaceVersion===null
    ?t("versionBanner")
    :t("versionBannerProbed",{version:capabilityVersionText()});
  let dismissed=null;
  try{ dismissed=localStorage.getItem(VERSION_BANNER_KEY); }catch(e){}
  el.hidden=dismissed===versionBannerId();
}
$("versionBannerDismiss").addEventListener("click",e=>{
  const hadFocus=document.activeElement===e.currentTarget;
  try{ localStorage.setItem(VERSION_BANNER_KEY,versionBannerId()); }
  catch(e){}
  renderVersionBanner();
  updateStickyOffsets();
  if(hadFocus) focusMain();   // the dismiss button just hid itself
});
let connectionState=(typeof navigator!=="undefined"
  &&navigator.onLine===false)?"offline":"online";
let onlineBannerTimer=null;
/* Offline is a hard stop for writes, checked at the send()/connect()
   entries and reflected in every write button's disabled state, so
   nothing is ever queued up to surprise the user on reconnect. */
function isOffline(){
  return connectionState==="offline"
    ||(typeof navigator!=="undefined"&&navigator.onLine===false);
}
function writeBlocked(){ return busy()||isOffline()||!!pendingTx; }
function writeBlockedReason(){
  if(pendingTx) return t("writeBlockedPending");
  if(isOffline()) return t("writeBlockedOffline");
  return "";
}
/* Every disabled write button explains itself: one visible reason
   line per action group (plus a title on each button), instead of a
   silently greyed-out control. */
function updateWriteBlockedReasons(){
  document.querySelectorAll(".write-blocked-reason").forEach(el=>el.remove());
  const reason=writeBlockedReason();
  document.querySelectorAll("[data-write]").forEach(b=>{
    if(b.hasAttribute("data-capability-unavailable")) return;
    if(reason&&(b.disabled||b.getAttribute("aria-disabled")==="true"))
      b.title=reason;
    else if(b.title===t("writeBlockedPending")
      ||b.title===t("writeBlockedOffline")) b.removeAttribute("title");
  });
  if(!reason) return;
  const groups=new Set();
  document.querySelectorAll("[data-write]").forEach(b=>{
    if(!(b.disabled||b.getAttribute("aria-disabled")==="true")) return;
    const group=b.closest(".ms-acts,.card-actions,.sub-acts,form")||b.parentElement;
    if(group) groups.add(group);
  });
  for(const group of groups){
    const note=document.createElement("span");
    note.className="write-blocked-reason"; note.textContent=reason;
    group.appendChild(note);
  }
}
function renderConnectionBanner(){
  const el=$("connectionBanner"); if(!el) return;
  if(connectionState==="online"){
    el.hidden=true; el.textContent=""; return;
  }
  el.hidden=false;
  el.className="notice-banner "+(connectionState==="offline"?"warn":"ok");
  setLiveText(el,t(connectionState==="offline"
    ?"offlineBanner":"onlineBanner"));
}
window.addEventListener("offline",()=>{
  connectionState="offline";
  if(onlineBannerTimer){ clearTimeout(onlineBannerTimer);
    onlineBannerTimer=null; }
  renderConnectionBanner();
  /* Disable every write button (and an open dialog's confirm) now,
     not at click time. renderAllFromCache/updateModalAccountGuard
     are declared below; both are hoisted function declarations and
     this handler only runs after init. */
  renderAllFromCache();
  updateModalAccountGuard();
});
window.addEventListener("online",async()=>{
  const wasOffline=connectionState==="offline";
  connectionState=wasOffline?"restored":"online";
  renderConnectionBanner();
  if(!wasOffline) return;
  renderAllFromCache();   // write buttons usable again at once
  updateModalAccountGuard();
  /* Back online: refresh everything without making the user hunt
     for a Refresh button, then retire the notice. */
  try{
    while(loadAllBusy) await new Promise(r=>setTimeout(r,250));
    if(connectionState==="restored") await loadAll(true);
  }catch(e){ console.warn("online refresh",e); }
  if(connectionState!=="restored") return;   // went offline again
  onlineBannerTimer=setTimeout(()=>{
    onlineBannerTimer=null;
    if(connectionState==="restored"){
      connectionState="online"; renderConnectionBanner();
    }
  },4000);
});

/* ================= toast / pending ================= */
let toastTimer=null, lastToastSig=null;
let toastHover=false, toastFocus=false;
function scheduleToastDismiss(){
  clearTimeout(toastTimer);
  if(toastHover||toastFocus) return;
  toastTimer=setTimeout(()=>{const el=$("toast");
    el.className=""; el.innerHTML=""; lastToastSig=null;},5600);
}
function toast(msg,isErr=false,hash=null){
  const el=$("toast");
  /* Repeating the identical toast only extends its display time:
     rewriting the live region would announce it again. */
  const sig=JSON.stringify([msg,!!isErr,hash||""]);
  if(sig!==lastToastSig||!el.classList.contains("show")){
    lastToastSig=sig;
    /* A wrong-chain error toast carries the one-click add/switch
       button beside the message, not just the instruction. */
    const chainBtn=isErr&&(msg===t("errWrongChain")
      ||msg===t("errChainSwitch"))
      ?` <button type="button" class="btn btn-gold btn-sm" data-toast-chain>${esc(t("addSwitchStudio"))}</button>`:"";
    el.innerHTML=esc(msg)+(hash?` · <a href="${EXPLORER}/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(t("toastViewTx"))}${extLinkNote()}</a>`:"")+chainBtn;
    el.className="show"+(isErr?" err":"");
    /* The toast element itself is visual only (no live region in the
       markup); #srStatus is the one announcement channel, so screen
       readers hear each toast exactly once. */
    setLiveText($("srStatus"),msg);
  }
  scheduleToastDismiss();
}
/* The toast can carry a focusable transaction link: dismissing it
   on a timer while it is hovered or keyboard-focused would drop
   focus to <body> mid-read. Hold it until the pointer/focus leaves. */
/* Hover and keyboard focus hold the toast independently: the
   pointer leaving must not dismiss it from under a focused
   transaction link, and focus leaving must not dismiss it
   from under the pointer. */
$("toast").addEventListener("click",async e=>{
  const btn=e.target.closest("[data-toast-chain]");
  if(!btn) return;
  setBusyDisabled(btn,true);
  try{
    await addOrSwitchStudioChain();
    toast(t("toastChainOk"));
    clearErrorBanner("wallet");
  }catch(err){
    setBusyDisabled(btn,false);
    toast(err&&err.code===4001?t("errRejected")
      :t("errChainSwitch"),true);
  }
});
$("toast").addEventListener("mouseenter",()=>{
  toastHover=true; scheduleToastDismiss(); });
$("toast").addEventListener("mouseleave",()=>{
  toastHover=false; scheduleToastDismiss(); });
$("toast").addEventListener("focusin",()=>{
  toastFocus=true; scheduleToastDismiss(); });
$("toast").addEventListener("focusout",e=>{
  if(e.relatedTarget&&$("toast").contains(e.relatedTarget)) return;
  toastFocus=false; scheduleToastDismiss(); });
/* Persistent success receipt: deal id, money split, share link.
   Stored as keys so a language switch re-renders it correctly. */
let lastReceipt=null;
let lastReceiptHtml=null, receiptCurrent=null;
function showReceipt(r){
  /* A receipt speaks for the account that signed: tag it so a
     wallet switch can never leave the old account's outcome
     (e.g. "you are the seller") on screen for the new one. */
  r.account=account||null;
  lastReceipt=r; renderReceipt();
  const el=$("receipt");
  if(el&&!el.hidden){
    el.scrollIntoView({behavior:scrollBehavior(),block:"nearest"});
    /* Focus the receipt heading itself: keyboard and screen-reader
       users land on the outcome, not wherever the dialog left them. */
    const title=el.querySelector(".rc-title");
    if(title) title.focus({preventScroll:true});
  }
}
function clearReceipt(){
  lastReceipt=null; receiptCurrent=null; renderReceipt();
}
function renderReceipt(){
  const el=$("receipt"); if(!el) return;
  /* Receipts follow the current wallet: another account (or a
     disconnect) clears the previous account's receipt instead
     of showing its roles and amounts as the new account's. */
  if(lastReceipt&&lastReceipt.account
      &&!sameAddr(lastReceipt.account,account)) lastReceipt=null;
  const r=lastReceipt;
  receiptCurrent=r;
  if(!r){ el.hidden=true; el.innerHTML=""; lastReceiptHtml=null; return; }
  el.hidden=false;
  el.className="receipt"+(r.warn?" warn":"");
  const html=`<div class="rc-top"><div>
      <div class="kicker">${esc(t("receiptTitle"))}</div>
      <h2 class="rc-title" tabindex="-1">${esc(t(r.titleKey,{id:r.dealId}))}${r.dealId!==null&&r.dealId!==undefined
        ?` · <span class="rc-deal">${esc(t("receiptDeal",{id:r.dealId}))}</span>`:""}</h2>
    </div><button type="button" class="btn btn-ghost btn-sm rc-close" id="receiptClose">${esc(t("receiptClose"))}</button></div>
    ${r.rows&&r.rows.length?`<div class="rc-rows">${r.rows.map(row=>
      `<div><span class="k">${esc(t(row.k))}</span><br><span class="v">${esc(row.vKey?t(row.vKey):row.v)}</span></div>`).join("")}</div>`:""}
    ${r.noteKey?`<div class="rc-note">${esc(t(r.noteKey,r.noteVars))}</div>`:""}
    <div class="rc-acts">
      ${r.next?`<span class="rc-next-label">${esc(t("receiptNextStep"))}:</span>
      <button type="button" class="btn btn-gold btn-sm" id="receiptNext">${esc(t(r.next.labelKey))}</button>`:""}
      ${r.dealId!==null&&r.dealId!==undefined?`<button type="button" class="btn ${r.next?"btn-ghost":"btn-gold"} btn-sm" id="receiptShare">${esc(t("receiptShare"))}</button>
      <a class="btn btn-ghost btn-sm" href="#deal=${r.dealId}">${esc(t("receiptOpen"))}</a>`:""}
      ${r.hash?`<a class="btn btn-ghost btn-sm" href="${EXPLORER}/tx/${esc(r.hash)}" target="_blank" rel="noopener">${esc(t("toastViewTx"))}${extLinkNote()}</a>`:""}
    </div>`;
  if(html===lastReceiptHtml) return;   // unchanged: keep DOM + focus
  lastReceiptHtml=html;
  el.innerHTML=html;
  $("receiptClose").addEventListener("click",()=>{ lastReceipt=null; renderReceipt();
    const mine=$("mine"); if(mine){ mine.setAttribute("tabindex","-1"); mine.focus({preventScroll:true}); } });
  const nextBtn=$("receiptNext");
  if(nextBtn) nextBtn.addEventListener("click",()=>{
    const cur=receiptCurrent; if(!cur||!cur.next) return;
    const next=cur.next; lastReceipt=null; renderReceipt();
    dealAction(next.kind,next.id,next.idx||0);
  });
  const share=$("receiptShare");
  if(share) share.addEventListener("click",async()=>{
    const cur=receiptCurrent; if(!cur) return;
    const url=dealShareUrl(cur.dealId);
    const ok=await copyText(url);
    toast(ok?t("shareCopied"):url,!ok);
  });
}
/* Which stage the in-flight write is in: "preparing" (dialog just
   confirmed, re-checking state), "signing", or "finalizing". The
   preparing stage is owned by the action flow, so its finally block
   can clear the bar if the flow aborts before anything is sent. */
let pendingStage=null, pendingLabelKey=null;
const PENDING_LABEL_KEYS={preparing:"pendingPreparingAction",
  signing:"pendingSign",finalizing:"pendingFinal"};
function setPending(on,label,stage=null){
  pending=on;
  pendingStage=on?(stage||pendingStage):null;
  if(on&&stage) pendingLabelKey=
    (label===t("pendingPreparing")?"pendingPreparing"
      :PENDING_LABEL_KEYS[stage])||pendingLabelKey;
  if(!on) pendingLabelKey=null;
  const bar=$("pendingBar");
  bar.classList.toggle("show",on);
  if(label) $("pendingText").textContent=label;
  /* push the sticky header below the fixed pending bar instead of under it */
  document.querySelector("header").style.top=on?bar.offsetHeight+"px":"0px";
  updateStickyOffsets();
  document.querySelectorAll("[data-write]").forEach(b=>setBusyDisabled(b,on));
  if(!on) renderAllFromCache(); // restore action buttons in their enabled state
}
function endPreparingFeedback(){
  if(pending&&pendingStage==="preparing") setPending(false);
}

/* ---- broadcast-but-unverified transaction ----
   The moment a hash exists, the record is persisted. If finalization
   cannot be verified (wait timeout, RPC failure, tab reload), the
   page restores the hash link and keeps polling in the background,
   and no new write is allowed until it resolves — resending on top
   of an unverified broadcast is how duplicate deals and double
   payments happen. */
let pendingTxTimer=null, pendingTxPolling=false;
function persistPendingTx(){
  try{
    if(pendingTx) localStorage.setItem(PENDING_TX_KEY,JSON.stringify(pendingTx));
    else localStorage.removeItem(PENDING_TX_KEY);
  }catch(e){}
}
function setPendingTx(record){
  const isNew=!pendingTx||pendingTx.hash!==record.hash;
  pendingTx=record;
  persistPendingTx();
  renderPendingTx();
  if(isNew) setLiveText($("srStatus"),
    t("pendingTxText",{method:methodLabel(record.method)}));
}
function clearPendingTx(hash){
  if(hash&&pendingTx&&pendingTx.hash!==hash) return;
  pendingTx=null;
  persistPendingTx();
  if(pendingTxTimer){ clearTimeout(pendingTxTimer); pendingTxTimer=null; }
  renderPendingTx();
}
function restorePendingTx(){
  let record=null;
  try{ record=JSON.parse(localStorage.getItem(PENDING_TX_KEY)||"null"); }catch(e){}
  if(record&&/^0x[0-9a-fA-F]{64}$/.test(String(record.hash||""))){
    if(!pendingTx||pendingTx.hash!==record.hash){
      pendingTx={hash:record.hash,method:String(record.method||""),
        account:String(record.account||""),
        dealId:record.dealId===undefined?null:record.dealId,
        startedAt:Number(record.startedAt)||Date.now()};
      renderPendingTx();
      schedulePendingTxPoll(1500);
    }
  }else if(pendingTx&&!pending){
    /* Another tab resolved (or dismissed) the record. */
    pendingTx=null;
    if(pendingTxTimer){ clearTimeout(pendingTxTimer); pendingTxTimer=null; }
    renderPendingTx();
  }
}
/* Cross-tab guard: a write broadcast in another tab must block
   writes here too, and its resolution must unblock here. */
window.addEventListener("storage",e=>{
  if(e.key===PENDING_TX_KEY) restorePendingTx();
});
let lastPendingTxHtml=null;
function renderPendingTx(){
  const el=$("pendingTx"); if(!el) return;
  if(!pendingTx){
    el.hidden=true; el.innerHTML=""; lastPendingTxHtml=null;
    updateWriteBlockedReasons(); return;
  }
  const html=`<span class="spinner" aria-hidden="true"></span>
    <span class="pt-msg">${esc(t("pendingTxText",{method:methodLabel(pendingTx.method)}))}
      <span class="pt-wait" data-wait-since="${Number(pendingTx.startedAt)||Date.now()}"></span>
      <a class="pt-hash" href="${EXPLORER}/tx/${esc(pendingTx.hash)}" target="_blank" rel="noopener">${esc(short(pendingTx.hash))} · ${esc(t("toastViewTx"))}${extLinkNote()}</a></span>
    <span class="pt-acts">
      <button type="button" class="btn btn-gold btn-sm" id="pendingTxCheck" ${pendingTxPolling||pending?'aria-disabled="true"':""}>${esc(t(pendingTxPolling?"pendingTxChecking":"pendingTxCheck"))}</button>
      ${pending?"":`<button type="button" class="btn btn-ghost btn-sm" id="pendingTxDismiss">${esc(t("pendingTxDismiss"))}</button>`}
    </span>`;
  if(html===lastPendingTxHtml&&!el.hidden){
    updateRelativeTimes(); syncPendingWriteBlock(); return; }
  lastPendingTxHtml=html;
  el.hidden=false;
  el.innerHTML=html;
  updateRelativeTimes();
  $("pendingTxCheck").addEventListener("click",()=>pollPendingTx());
  updateStickyOffsets();
  const dismiss=$("pendingTxDismiss");
  if(dismiss) dismiss.addEventListener("click",async()=>{
    /* Dismissing unblocks new writes while the broadcast may still
       finalize: it goes through a confirmation that shows the full
       hash, how long it has waited, the explorer link, and requires
       ticking that the explorer was actually checked. */
    const record=pendingTx; if(!record) return;
    const v=await openModal({signer:false,irreversible:true,
      title:t("pendingTxDismissTitle"),desc:t("pendingTxDismissDesc"),
      summary:[
        {k:t("pendingTxHash"),v:record.hash,cls:"mono wrap",
          href:`${EXPLORER}/tx/${record.hash}`,hrefText:t("toastViewTx")},
        {k:t("pendingTxWaiting"),v:elapsedText(record.startedAt)},
        {k:t("sumTitle"),v:methodLabel(record.method)}],
      fields:[{id:"checked",type:"checkbox",required:true,
        label:t("pendingTxChecked")}],
      okText:t("pendingTxDismiss"),
      validate:vals=>vals.checked?null
        :{field:"checked",msg:t("pendingTxCheckedErr")}});
    if(!v||!pendingTx||pendingTx.hash!==record.hash) return;
    clearPendingTx(record.hash);
    clearErrorBanner("tx");
    renderAllFromCache();
    /* The strip (and the dismiss button focus returned to) is
       gone; do not leave focus on <body>. */
    if(document.activeElement===document.body) focusMain();
  });
  syncPendingWriteBlock();
}
/* A pending broadcast appearing outside a full render (reload
   restore, another tab) disables write buttons in place and puts
   the reason beside them; enabling is left to renderAllFromCache,
   which knows each button's own conditions. */
function syncPendingWriteBlock(){
  if(pendingTx) document.querySelectorAll("[data-write]")
    .forEach(b=>setBusyDisabled(b,true));
  updateWriteBlockedReasons();
  if(typeof updateModalAccountGuard==="function")
    updateModalAccountGuard();
}
function schedulePendingTxPoll(delay=12000){
  if(!pendingTx||pendingTxTimer) return;
  pendingTxTimer=setTimeout(()=>{
    pendingTxTimer=null;
    pollPendingTx();
  },delay);
}
/* One background check of the persisted hash. Resolves the record
   only on a verified execution result; anything else keeps polling. */
async function pollPendingTx(){
  if(!pendingTx||pendingTxPolling||pending) return;
  if(document.hidden){ schedulePendingTxPoll(15000); return; }
  pendingTxPolling=true; renderPendingTx();
  const record=pendingTx;
  try{
    const receipt=await readClient.waitForTransactionReceipt({
      hash:record.hash,waitUntil:"finalized",interval:4000,retries:2,
      fullTransaction:true});
    assertReceiptSucceeded(receipt,record.hash);
    clearPendingTx(record.hash);
    recordTxHistory({hash:record.hash,method:record.method,
      dealId:record.dealId,ok:true});
    clearErrorBanner("tx");
    toast(t("toastTxConfirmedLate"),false,record.hash);
    await refreshBalance();
    await loadAll(true);
    renderAllFromCache();
  }catch(e){
    if(e&&e.executionFailed){
      /* Finalized and failed: the record is resolved, the action did
         not take effect, and there is no automatic retry. */
      clearPendingTx(record.hash);
      recordTxHistory({hash:record.hash,method:record.method,
        dealId:record.dealId,ok:false});
      toast(e.message,true,record.hash);
      showErrorBanner(e.message,null,"tx",{hash:record.hash});
      await refreshBalance();
      await loadAll(true);
      renderAllFromCache();
    }else{
      schedulePendingTxPoll(12000);
    }
  }finally{
    pendingTxPolling=false; renderPendingTx();
  }
}
document.addEventListener("visibilitychange",()=>{
  if(document.hidden) return;
  if(pendingTx) pollPendingTx();
  if(account&&chainOk) refreshBalance();
});

/* ---- transaction history (local, last 20 finalized) ----
   Every broadcast that reaches a verified outcome — confirmed or
   execution-failed — is recorded with its hash so the user can find
   it on the explorer later, including after a reload. Unverified
   broadcasts stay in the pending record above, never here: an
   outcome is only written once it is actually known. */
const TX_HISTORY_MAX=20;
function loadTxHistory(){
  let rows=[];
  try{ rows=JSON.parse(localStorage.getItem(TX_HISTORY_KEY)||"[]"); }catch(e){}
  if(!Array.isArray(rows)) return [];
  return rows.filter(r=>r&&/^0x[0-9a-fA-F]{64}$/.test(String(r.hash||"")))
    .map(r=>({hash:String(r.hash),method:String(r.method||""),
      dealId:(r.dealId===null||r.dealId===undefined||!Number.isFinite(Number(r.dealId)))
        ?null:Number(r.dealId),
      at:Number(r.at)||0,ok:!!r.ok}))
    .slice(0,TX_HISTORY_MAX);
}
function recordTxHistory(entry){
  if(!entry||!/^0x[0-9a-fA-F]{64}$/.test(String(entry.hash||""))) return;
  const rows=loadTxHistory().filter(r=>r.hash!==entry.hash);
  rows.unshift({hash:String(entry.hash),method:String(entry.method||""),
    dealId:(entry.dealId===null||entry.dealId===undefined)?null:Number(entry.dealId),
    at:Date.now(),ok:!!entry.ok});
  try{ localStorage.setItem(TX_HISTORY_KEY,
    JSON.stringify(rows.slice(0,TX_HISTORY_MAX))); }catch(e){}
  renderTxHistory();
}
/* Deal creation learns its deal id only after the send resolves;
   backfill it onto the history row for that hash. */
function setTxHistoryDeal(hash,dealId){
  if(!hash||dealId===null||dealId===undefined) return;
  const rows=loadTxHistory();
  const row=rows.find(r=>r.hash===hash);
  if(!row||row.dealId!==null) return;
  row.dealId=Number(dealId);
  try{ localStorage.setItem(TX_HISTORY_KEY,JSON.stringify(rows)); }catch(e){}
  renderTxHistory();
}
function renderTxHistory(){
  const el=$("txHistory"); if(!el) return;
  const rows=loadTxHistory();
  const html=`<details class="tx-history" id="txHistoryFold">
    <summary>${esc(t("txHistoryTitle"))}${rows.length?` (${rows.length})`:""}</summary>
    <p class="hint tx-history-sub">${esc(t("txHistorySub",{n:TX_HISTORY_MAX}))}</p>
    ${rows.length?`<ul class="tx-history-list">${rows.map(r=>`<li>
      <span class="tx-result ${r.ok?"ok":"fail"}">${r.ok?"✓":"✗"} ${esc(t(r.ok?"txHistoryOk":"txHistoryFailed"))}</span>
      <span class="tx-method" title="${esc(r.method||"")}">${esc(methodLabel(r.method))}</span>
      ${r.dealId!==null?`<a href="#deal=${r.dealId}">${esc(t("receiptDeal",{id:r.dealId}))}</a>`:""}
      <time class="tx-when" datetime="${esc(isoTs(Math.floor(r.at/1000)))}">${esc(fmtTs(Math.floor(r.at/1000)))}</time>
      <a class="tx-hash" href="${EXPLORER}/tx/${esc(r.hash)}" target="_blank" rel="noopener">${esc(short(r.hash))} · ${esc(t("toastViewTx"))}${extLinkNote()}</a>
    </li>`).join("")}</ul>
    <button type="button" class="btn btn-ghost btn-sm" id="txHistoryClear">${esc(t("txHistoryClear"))}</button>`
    :`<p class="hint">${esc(t("txHistoryEmpty"))}</p>`}
  </details>`;
  if(setSectionHtml(el,html)){
    const clear=$("txHistoryClear");
    if(clear) clear.addEventListener("click",()=>{
      const hadFocus=document.activeElement===clear;
      try{ localStorage.removeItem(TX_HISTORY_KEY); }catch(e){}
      renderTxHistory();
      /* Clearing removes the button itself: land back on the
         fold's summary, where the list was opened from. */
      if(hadFocus){
        const summary=document.querySelector("#txHistoryFold summary");
        if(summary) summary.focus({preventScroll:true});
      }
    });
  }
}
/* Keep the list in step when another tab records or clears it. */
window.addEventListener("storage",e=>{
  if(e.key===TX_HISTORY_KEY) renderTxHistory();
});

/* ================= wallet =================
   Wallet discovery is EIP-6963 first: every installed wallet
   announces itself (name, icon, rdns, its own provider), so with
   several extensions installed the user picks one instead of
   whichever extension happened to win the window.ethereum slot.
   The picked rdns is remembered, and later visits reconnect that
   same wallet without asking again. window.ethereum (including
   its legacy .providers array) is only the fallback for wallets
   that do not announce. Every request goes through activeProvider
   — never window.ethereum directly — so a hijacked slot cannot
   redirect signing to a wallet the user did not choose. */
let connecting=false;
const WALLET_RDNS_KEY="agent-escrow-wallet-rdns";
/* Persisted signed session: after a successful personal_sign the
   account + wallet rdns are remembered, so a page refresh restores
   the connected state for that same account without re-signing.
   Restore still verifies via eth_accounts (no popup) that the
   wallet's selected account is exactly the signed one; a different
   account is never restored — switching requires a fresh sign-in.
   Disconnect (page or wallet side) clears the record. */
const WALLET_SESSION_KEY="agent-escrow-wallet-session";
function storedWalletSession(){
  try{
    const r=JSON.parse(localStorage.getItem(WALLET_SESSION_KEY)||"null");
    if(r&&isAddr(r.account)) return {account:r.account,
      rdns:typeof r.rdns==="string"?r.rdns:null};
  }catch(e){}
  return null;
}
function rememberWalletSession(addr,rdns){
  try{ localStorage.setItem(WALLET_SESSION_KEY,
    JSON.stringify({account:addr,rdns:rdns||null,at:Date.now()})); }
  catch(e){}
}
function clearWalletSession(){
  try{ localStorage.removeItem(WALLET_SESSION_KEY); }catch(e){}
}
const announcedWallets=new Map();   // rdns -> {info,provider}
let activeProvider=null;            // the provider all requests use
let activeWalletRdns=null;          // its rdns, null for the legacy slot
/* Session flag: true only between an explicit connect (or the
   silent restore of an already-authorized wallet) and a disconnect.
   Wallet event handlers check it first, so after Disconnect an
   accountsChanged/chainChanged from the still-permitted wallet can
   never resurrect the connection behind the user's back — only
   clicking Connect starts a new session. */
let walletSessionActive=false;
/* Account the wallet switched to that has not signed in yet.
   While set, the page is NOT connected: account stays null and
   only a successful personal_sign for this exact address may
   install it. A further accountsChanged just retargets it. */
let pendingAccount=null;
function storedWalletRdns(){
  try{ return localStorage.getItem(WALLET_RDNS_KEY)||null; }
  catch(e){ return null; }
}
function rememberWalletRdns(rdns){
  try{
    if(rdns) localStorage.setItem(WALLET_RDNS_KEY,rdns);
    else localStorage.removeItem(WALLET_RDNS_KEY);
  }catch(e){}
}
window.addEventListener("eip6963:announceProvider",e=>{
  const detail=e&&e.detail;
  if(!detail||!detail.info||!detail.provider
      ||typeof detail.provider.request!=="function") return;
  const info=normWalletInfo(detail.info);
  if(!info) return;
  const isNew=!announcedWallets.has(info.rdns);
  /* Any page script can dispatch announcements: cap the
     distinct rdns kept (each may carry a 256k icon) so a
     flood cannot grow the picker -- or memory -- without
     bound. Re-announcing a known wallet still updates it. */
  if(isNew&&announcedWallets.size>=32) return;
  announcedWallets.set(info.rdns,{info,provider:detail.provider});
  if(isNew) renderWallet();
});
function requestWalletAnnouncements(){
  try{ window.dispatchEvent(new Event("eip6963:requestProvider")); }
  catch(e){}
}
/* Give wallets a brief window to announce before deciding there is
   one (or none): most answer the request synchronously, a few
   inject late. Resolves early once the remembered wallet shows. */
function collectWallets(waitMs){
  requestWalletAnnouncements();
  const remembered=storedWalletRdns();
  if(remembered&&announcedWallets.has(remembered))
    return Promise.resolve();
  return new Promise(res=>setTimeout(res,waitMs));
}
/* A display name for a legacy-slot provider, from the flags those
   wallets set on themselves. Unknown stays generic — never guess
   a brand the provider did not claim. */
function legacyWalletName(provider){
  if(provider.isOkxWallet||provider.isOKExWallet) return "OKX Wallet";
  if(provider.isMetaMask) return "MetaMask";
  if(provider.isRabby) return "Rabby";
  if(provider.isCoinbaseWallet) return "Coinbase Wallet";
  if(provider.isTrust) return "Trust Wallet";
  if(provider.isBraveWallet) return "Brave Wallet";
  return t("walletBrowserFallback");
}
/* Every distinct wallet the user could pick, announced ones first.
   The legacy slot is listed only when it is not already one of the
   announced providers, so the same wallet never appears twice. */
function walletCandidates(){
  const list=[...announcedWallets.values()].map(w=>({
    rdns:w.info.rdns,name:w.info.name,icon:w.info.icon,
    provider:w.provider}));
  const seen=new Set(list.map(w=>w.provider));
  const slot=window.ethereum;
  const legacy=slot&&Array.isArray(slot.providers)&&slot.providers.length
    ?slot.providers:(slot?[slot]:[]);
  for(const provider of legacy){
    if(!provider||typeof provider.request!=="function"
        ||seen.has(provider)) continue;
    seen.add(provider);
    list.push({rdns:null,name:legacyWalletName(provider),icon:"",
      provider});
  }
  return list;
}
function hasWallet(){
  return announcedWallets.size>0||!!window.ethereum;
}
/* Wallet events, bound idempotently per provider object. Only the
   active provider's events act: a non-chosen wallet switching
   accounts in the background must not move this page's account. */
const boundWalletProviders=new WeakSet();
function bindWalletEvents(provider){
  if(!provider||!provider.on||boundWalletProviders.has(provider)) return;
  boundWalletProviders.add(provider);
  provider.on("accountsChanged",accounts=>{
    if(provider!==activeProvider) return;
    if(!walletSessionActive) return;   // disconnected: stay disconnected
    const raw=(accounts&&accounts[0])||null;
    const next=isAddr(raw)?raw:null;
    /* A switch-sign-in is already waiting on a wallet popup:
       retarget it to the newest account instead of installing
       anything. The loop in reauthenticateAccount notices after
       the current popup resolves and signs for the latest one. */
    if(pendingAccount){
      if(!sameAddr(next,pendingAccount)) pendingAccount=next;
      return;
    }
    if(connecting) return;   // pending login signature: not connected yet
    if(sameAddr(next,account)) return;   // duplicate event, already signed in
    if(!next){
      /* Wallet-side disconnect ends the session too: a later
         accountsChanged must not silently reconnect this page. */
      walletSessionActive=false;
      clearWalletSession();
      account=null; writeClient=null; balanceWei=null; chainOk=false;
      clearReceipt();
      toast(t("toastDisconnected"));
      updateModalAccountGuard();
      cache.mine=null; loadErr.mine=false;
      renderAllFromCache(); validateCreate(false);
      return;
    }
    /* Switching account inside the wallet is not a login: drop
       the old connection at once and require a fresh
       personal_sign for the new account before it counts as
       connected. Never follow the switch silently. */
    void reauthenticateAccount(provider,next);
  });
  provider.on("chainChanged",async hex=>{
    if(!walletSessionActive) return;   // disconnected: stay disconnected
    if(provider!==activeProvider) return;
    chainOk=parseInt(hex,16)===CHAIN_ID;
    if(chainOk){
      if(account) writeClient=createClient({chain:studioDevnet,account,provider});
      toast(t("toastChainOk"));
    }else{
      balanceWei=null;
      toast(t("errWrongChain"),true);
    }
    /* An open signing dialog must block/unblock confirm on
       the chain switch itself: refreshBalance returns early
       on the wrong chain without touching the guard. */
    updateModalAccountGuard();
    await refreshBalance(); renderAllFromCache();
  });
}
window.addEventListener("ethereum#initialized",()=>{
  requestWalletAnnouncements();
  renderWallet();   // pick up a late-injected wallet
});
/* ---- wallet picker / install guidance dialog ----
   Its own dialog, separate from the signing modal: picking a
   wallet is not a transaction and carries no fee rows. */
let walletModalResolve=null, walletModalLastFocus=null;
function walletIconHtml(w){
  /* EIP-6963 icons are data URIs; anything else is not rendered. */
  if(w.icon&&/^data:image\//i.test(w.icon))
    return `<img class="wallet-icon" src="${esc(w.icon)}" alt="">`;
  return `<span class="wallet-icon wallet-icon-letter" aria-hidden="true">${esc((w.name||"?").trim().charAt(0).toUpperCase()||"?")}</span>`;
}
function openWalletModal(title,desc,bodyHtml){
  if(walletModalResolve) return Promise.resolve(null);
  walletModalLastFocus=document.activeElement;
  $("walletModalTitle").textContent=title;
  $("walletModalDesc").textContent=desc;
  $("walletModalBody").innerHTML=bodyHtml;
  $("walletModalCancel").textContent=t("cancel");
  setModalBackground(true,"walletModalBg");
  $("walletModalBg").classList.add("show");
  const first=$("walletModalBody").querySelector("button,a")
    ||$("walletModalCancel");
  setTimeout(()=>first.focus(),30);
  return new Promise(res=>{ walletModalResolve=res; });
}
function closeWalletModal(val){
  if(!walletModalResolve) return;
  $("walletModalBg").classList.remove("show");
  setModalBackground(false);
  const resolve=walletModalResolve;
  walletModalResolve=null;
  resolve(val);
  if(walletModalLastFocus&&walletModalLastFocus.focus)
    walletModalLastFocus.focus();
}
$("walletModalCancel").addEventListener("click",()=>closeWalletModal(null));
$("walletModalClose").addEventListener("click",()=>closeWalletModal(null));
$("walletModalBg").addEventListener("click",e=>{
  if(e.target.id==="walletModalBg") closeWalletModal(null);
});
document.addEventListener("keydown",e=>{
  if(imeComposing(e)) return;
  if(!$("walletModalBg").classList.contains("show")) return;
  if(e.key==="Escape") closeWalletModal(null);
  else if(e.key==="ArrowDown"||e.key==="ArrowUp"){
    const opts=[...$("walletModalBody")
      .querySelectorAll("[data-wallet-idx]")];
    if(!opts.length) return;
    e.preventDefault();
    const cur=opts.indexOf(document.activeElement);
    /* Focus may sit on Cancel/Close (cur -1): Down starts at
       the first option, Up at the last (walletOptionIndex). */
    const next=opts[walletOptionIndex(
      cur,opts.length,e.key==="ArrowDown")];
    next.focus();
  }
  else if(e.key==="Tab"){
    const els=[...$("walletModalBg")
      .querySelectorAll("button,a[href]")].filter(el=>!el.disabled);
    if(!els.length) return;
    const first=els[0], last=els[els.length-1];
    if(e.shiftKey&&document.activeElement===first){
      e.preventDefault(); last.focus();
    }else if(!e.shiftKey&&document.activeElement===last){
      e.preventDefault(); first.focus();
    }
  }
});
/* Resolves to the chosen candidate, or null when cancelled. */
async function pickWallet(candidates){
  const remembered=storedWalletRdns();
  const sorted=[...candidates].sort((a,b)=>
    (b.rdns&&b.rdns===remembered?1:0)-(a.rdns&&a.rdns===remembered?1:0));
  const body=`<div class="wallet-list" role="group" aria-label="${esc(t("walletPickTitle"))}">${
    sorted.map((w,i)=>`<button type="button" class="wallet-option" data-wallet-idx="${i}" aria-label="${esc(w.name)}${w.rdns?" · "+esc(w.rdns):""}${w.rdns&&w.rdns===remembered?" · "+esc(t("walletLastUsed")):""}">
      ${walletIconHtml(w)}
      <span class="wallet-option-text"><b>${esc(w.name)}</b>${
        w.rdns?`<small>${esc(w.rdns)}</small>`:""}</span>
      ${w.rdns&&w.rdns===remembered
        ?`<span class="wallet-last">${esc(t("walletLastUsed"))}</span>`:""}
    </button>`).join("")}</div>`;
  const picked=await openWalletModal(
    t("walletPickTitle"),t("walletPickDesc"),body);
  return picked===null?null:sorted[picked];
}
/* Account list picker: when the wallet authorizes several
   accounts, the user picks which one this page signs with --
   never silently the first/previously permitted one. */
async function pickAccount(accounts,candidate){
  const body=`<div class="wallet-list" role="group" aria-label="${esc(t("accountPickTitle"))}">${
    accounts.map((addr,i)=>`<button type="button" class="wallet-option" data-wallet-idx="${i}" aria-label="${esc(addr)}">
      ${walletIconHtml(candidate)}
      <span class="wallet-option-text"><b>${esc(short(addr))}</b><small>${esc(addr)}</small></span>
    </button>`).join("")}</div>`;
  const picked=await openWalletModal(
    t("accountPickTitle"),t("accountPickDesc"),body);
  return picked===null?null:accounts[picked];
}
$("walletModalBody").addEventListener("click",e=>{
  const opt=e.target.closest("[data-wallet-idx]");
  if(opt){ closeWalletModal(Number(opt.dataset.walletIdx)); return; }
  if(e.target.closest("[data-wallet-recheck]"))
    closeWalletModal("recheck");
});
/* No wallet at all: say what to install and where, with a recheck
   that picks up a just-installed extension. Resolves "recheck"
   or null. */
function showNoWalletGuide(){
  const body=`<div class="wallet-install">
      <a class="btn btn-gold" href="https://www.okx.com/web3" target="_blank" rel="noopener noreferrer">${esc(t("walletInstallOkx"))} ↗${extLinkNote()}</a>
      <a class="btn btn-ghost" href="https://metamask.io/download/" target="_blank" rel="noopener noreferrer">${esc(t("walletInstallMetaMask"))} ↗${extLinkNote()}</a>
    </div>
    <p class="hint wallet-none-note">${esc(t("walletNoneNote"))}</p>
    <button type="button" class="btn btn-ghost btn-block" data-wallet-recheck>${esc(t("walletRecheck"))}</button>`;
  return openWalletModal(t("walletNoneTitle"),t("walletNoneDesc"),body);
}
function renderWallet(){
  if(!announcedWallets.size) requestWalletAnnouncements();
  const chip=$("walletChip"), btn=$("connectBtn"), disc=$("disconnectBtn");
  /* On the wrong chain the main button switches network, so a
     separate Disconnect stays available: a wrong-chain account must
     still be forgettable in this page. */
  if(disc){
    disc.hidden=!account;
    disc.textContent=t("disconnect");
    disc.title=t("toastDisconnectedLocal");
    setBusyDisabled(disc,connecting||busy());
  }
  setBusyDisabled(btn,connecting||isOffline());
  if(account){
    chip.classList.add("show");
    $("walletAddr").textContent=short(account);
    $("walletAddr").title=account;
    $("walletBal").textContent=balanceWei!==null?(Number(balanceWei)/1e18).toFixed(2)+" GEN":"— GEN";
    $("walletBal").title=balanceWei!==null?fmtWei(balanceWei)+" GEN":"";
    btn.hidden=!!(account&&chainOk);
    btn.textContent=connecting?t("connecting"):chainOk?t("disconnect"):t("switchNetwork");
    btn.title=chainOk?t("toastDisconnectedLocal"):"";
    /* Disconnecting is local and always allowed, even offline;
       switching network is not. */
    setBusyDisabled(btn,connecting||busy()||(!chainOk&&isOffline()));
    chip.setAttribute("aria-label",t("copyAddress")+": "+account);
  }else{
    chip.classList.remove("show"); btn.hidden=false; const wm=$("walletMenu"); if(wm)wm.hidden=true;
    btn.textContent=pendingAccount?t("signToConnect")
      :connecting?t("connecting"):hasWallet()?t("connect"):t("noWalletBtn");
    btn.title=hasWallet()?"":t("errNoWallet");
  }
  renderBalanceHints();
  /* First render for a (new) account pulls its claimable credit;
     loadAll keeps it fresh after that. */
  if(account&&(!claimableAccount||!sameAddr(account,claimableAccount))
      &&!(claimableLoadingFor&&sameAddr(claimableLoadingFor,account)))
    loadClaimable();
  else renderClaimable();
}
async function refreshBalance(){
  const acct=account, provider=activeProvider, seq=nextLoadSeq("balance");
  /* Keep the last known balance on screen while polling: blanking it
     to "— GEN" on every refresh reads as funds disappearing. It is
     cleared only when the account itself goes away (handlers below)
     or the wallet is on the wrong chain. */
  if(!acct||!provider||!chainOk){
    if(!acct) balanceWei=null;
    renderWallet();
    return false;
  }
  let fresh=false;
  try{
    const hex=await provider.request({method:"eth_getBalance",params:[acct,"latest"]});
    if(seq!==loadSeq.balance||account!==acct) return false;
    balanceWei=BigInt(hex); fresh=true;
  }catch(e){
    if(seq!==loadSeq.balance||account!==acct) return false;
    /* transient RPC failure: keep showing the last known balance */
  }
  renderWallet();
  updateModalAccountGuard();   // a topped-up balance may unblock a dialog
  return fresh;
}
async function currentChainHex(){
  if(!activeProvider) return null;
  try{ return await activeProvider.request({method:"eth_chainId"}); }
  catch(e){ return null; }
}
/* Switch to Studio Next, adding it first when the wallet does not
   know chain 61997 yet (4902). RPC_URL is
   https://studio-dev.genlayer.com/api. Raw wallet errors (4001
   user rejection included) propagate for the caller to word. */
async function requestStudioChain(provider){
  try{
    await provider.request({method:"wallet_switchEthereumChain",params:[{chainId:CHAIN_HEX}]});
  }catch(e){
    if(!(e&&e.code===4902)) throw e;
    await provider.request({method:"wallet_addEthereumChain",params:[{
      chainId:CHAIN_HEX,chainName:"GenLayer Studio Next",
      rpcUrls:[RPC_URL],
      nativeCurrency:{name:"GEN",symbol:"GEN",decimals:18},
      blockExplorerUrls:[EXPLORER]}]});
    await provider.request({method:"wallet_switchEthereumChain",params:[{chainId:CHAIN_HEX}]});
  }
}
let chainSwitchBusy=false;
/* One-click add/switch offered beside every wrong-chain error
   (dialog guard, error banner, toast): the wallet prompt is the
   only step, then the page state follows the verified chain. */
async function addOrSwitchStudioChain(){
  if(chainSwitchBusy) return false;
  if(!activeProvider) throw new Error(t("errNoWallet"));
  chainSwitchBusy=true;
  try{
    await requestStudioChain(activeProvider);
    const hex=await currentChainHex();
    if(!hex||parseInt(hex,16)!==CHAIN_ID){
      chainOk=false; throw new Error(t("errWrongChain"));
    }
    chainOk=true;
    if(account) writeClient=createClient(
      {chain:studioDevnet,account,provider:activeProvider});
    updateModalAccountGuard(); renderWallet(); refreshBalance();
    return true;
  }finally{ chainSwitchBusy=false; }
}
async function ensureChain(){
  if(!activeProvider) throw new Error(t("errNoWallet"));
  const provider=activeProvider;
  let hex=await currentChainHex();
  if(hex&&parseInt(hex,16)===CHAIN_ID){ chainOk=true; return true; }
  try{
    await requestStudioChain(provider);
  }catch(e){
    chainOk=false;
    if(e&&e.code===4001) throw new Error(t("errRejected"));
    throw new Error(t("errChainSwitch"));
  }
  hex=await currentChainHex();
  if(!hex||parseInt(hex,16)!==CHAIN_ID){ chainOk=false; throw new Error(t("errWrongChain")); }
  chainOk=true; return true;
}
/* Connect through one chosen candidate. On failure the previous
   account/provider state is restored, so a failed connect never
   strands the page half-connected. */
async function connectWith(candidate,silent=false){
  const prev={account,writeClient,balanceWei,chainOk,
    provider:activeProvider,rdns:activeWalletRdns};
  let attempted=null;
  activeProvider=candidate.provider;
  activeWalletRdns=candidate.rdns;
  walletSessionActive=true;   // explicit connect starts a session
  bindWalletEvents(candidate.provider);
  try{
    let permittedAccounts=[];
    if(!silent){
      /* Explicit connect always asks the wallet first:
         wallet_requestPermissions is what opens the wallet's
         account-selection popup (OKX Web3 style) instead of
         silently reusing the previously permitted account.
         The picked accounts come back in the permission caveat;
         only one of those may be signed with below. Wallets
         without the method fall through to eth_requestAccounts. */
      try{
        const perms=await candidate.provider.request(
          {method:"wallet_requestPermissions",
           params:[{eth_accounts:{}}]});
        permittedAccounts=permissionAccounts(perms);
      }catch(e){
        if(e&&e.code===4001) throw new Error(t("errRejected"));
      }
    }
    const accounts=await candidate.provider
      .request({method:"eth_requestAccounts"});
    if(!accounts||!accounts[0]) throw new Error(t("errConnectFirst"));
    /* The wallet's currently selected account wins over any stale
       permitted-account ordering: eth_accounts[0] is the selected
       account, and it must be among the accounts just authorized. */
    let current=null;
    try{ current=await candidate.provider.request({method:"eth_accounts"}); }
    catch(e){}
    /* Authorized set = permission-picked accounts plus whatever
       eth_requestAccounts returned; several means the user picks
       from a list here if the wallet popup did not already. */
    const authorized=[];
    for(const addr of [...permittedAccounts,...accounts])
      if(isAddr(addr)&&!authorized.some(x=>sameAddr(x,addr)))
        authorized.push(addr);
    if(authorized.length>1){
      attempted=await pickAccount(authorized,candidate);
      if(!attempted) throw new Error(t("errRejected"));
    }else{
      attempted=permittedAccounts[0]
        ||(current&&current[0])||accounts[0];
    }
    if(!authorized.some(a=>sameAddr(a,attempted)))
      throw new Error(t("errAccountChanged",{
        expected:short(accounts[0]),actual:short(attempted)}));
    /* Do not publish the account to page state yet: until the login
       signature succeeds the header must show connecting/pending,
       not a connected address and balance. */
    await ensureChain();               // throws with a clear message; nothing is sent
    /* Login confirmation: connecting (including reconnecting after
       disconnect) only counts once the wallet signs this message.
       No silent restore, no funds move. */
    await signInAccount(candidate.provider,attempted);
    account=attempted;
    rememberWalletSession(account,candidate.rdns);
    writeClient=createClient({chain:studioDevnet,account,
      provider:candidate.provider});
    rememberWalletRdns(candidate.rdns);
    await refreshBalance();
    if(!silent) toast(t("toastConnected"));
    if(prev.account&&!sameAddr(prev.account,account)) clearReceipt();
    if(!$("notifyAddress").value
        ||sameAddr($("notifyAddress").value,prev.account))
      $("notifyAddress").value=account;
    cache.mine=null; loadMine(); renderAllFromCache();
    return true;
  }catch(e){
    /* Roll back — unless the wallet switched account underneath us
       meanwhile (accountsChanged already installed that state). */
    if(!attempted||!account||sameAddr(account,attempted)){
      account=prev.account; writeClient=prev.writeClient;
      balanceWei=prev.balanceWei; chainOk=prev.chainOk;
      activeProvider=prev.provider; activeWalletRdns=prev.rdns;
      walletSessionActive=!!prev.account;
      if(!account){ cache.mine=null; loadErr.mine=false; }
      renderAllFromCache();
    }
    if(!silent){
      const parts=friendlyErrorParts(e);
      const msg=parts.key?t(parts.key,parts.vars):parts.text;
      toast(msg,true);
      showErrorBanner(msg,()=>connect(false),"wallet",bannerOpts(parts));
    }
    return false;
  }
}
/* Login signature for one exact account. Connecting, reconnecting
   after disconnect, and switching account inside the wallet all
   funnel through here: no signature, no connected state. */
async function signInAccount(provider,addr){
  const loginMsg="Sign in to Agent Escrow\n\nAddress: "+addr
    +"\nDomain: "+location.host+"\nChain: GenLayer Studio Next (61997)"
    +"\nNonce: "+Date.now().toString(36)+Math.random().toString(36).slice(2,10)
    +"\n\nThis signature only proves wallet ownership. It does not move funds.";
  const sig=await provider.request({method:"personal_sign",
    params:[loginMsg,addr]});
  if(typeof sig!=="string"||!/^0x[0-9a-fA-F]{130}$/.test(sig))
    throw new Error(t("errRejected"));
}
/* The wallet switched to a new account while connected. The old
   connection is dropped immediately (account=null, header shows
   sign-to-connect, no balance), then the new account must sign
   in before it is installed. Rejecting the signature leaves the
   page disconnected; switching again mid-popup retargets the
   pending signature to the newest account. */
async function reauthenticateAccount(provider,first){
  const prevAccount=account;
  let target=first;
  connecting=true;
  try{
    while(target){
      pendingAccount=target;
      account=null; writeClient=null; balanceWei=null;
      clearReceipt();
      cache.mine=null; loadErr.mine=false;
      updateModalAccountGuard();
      renderAllFromCache(); validateCreate(false);
      toast(t("toastAccountPendingSign",{addr:short(target)}));
      try{
        await ensureChain();
        if(pendingAccount!==target){ target=pendingAccount; continue; }
        await signInAccount(provider,target);
      }catch(e){
        if(pendingAccount&&pendingAccount!==target){
          target=pendingAccount; continue;
        }
        throw e;
      }
      if(pendingAccount!==target){ target=pendingAccount; continue; }
      pendingAccount=null;
      account=target;
      rememberWalletSession(account,activeWalletRdns);
      writeClient=createClient({chain:studioDevnet,account,provider});
      walletSessionActive=true;
      toast(t("toastAccountChanged",{addr:short(account)}));
      await refreshBalance();
      if(!$("notifyAddress").value
          ||sameAddr($("notifyAddress").value,prevAccount))
        $("notifyAddress").value=account;
      cache.mine=null; loadMine(); renderAllFromCache();
      validateCreate(false);
      return true;
    }
    /* Wallet disconnected while a signature was pending. */
    pendingAccount=null;
    clearWalletSession();
    account=null; writeClient=null; balanceWei=null; chainOk=false;
    walletSessionActive=false;
    toast(t("toastDisconnected"));
    updateModalAccountGuard();
    cache.mine=null; loadErr.mine=false;
    renderAllFromCache(); validateCreate(false);
    return false;
  }catch(e){
    /* Signature refused or failed: stay disconnected. Ending the
       session means later wallet account switches cannot pop a
       signature request unprompted — only clicking Connect can. */
    pendingAccount=null;
    clearWalletSession();
    account=null; writeClient=null; balanceWei=null; chainOk=false;
    walletSessionActive=false;
    cache.mine=null; loadErr.mine=false;
    updateModalAccountGuard();
    renderAllFromCache(); validateCreate(false);
    const parts=friendlyErrorParts(e);
    const msg=parts.key?t(parts.key,parts.vars):parts.text;
    toast(msg,true);
    showErrorBanner(msg,()=>connect(false),"wallet",bannerOpts(parts));
    return false;
  }finally{
    connecting=false; renderWallet(); renderMine();
  }
}
/* Explicit connect: discover, then use the remembered wallet,
   the only wallet, or ask. Silent connect never asks and never
   falls back to a different wallet than the remembered one. */
async function connect(silent=false){
  if(isOffline()){
    /* Say so plainly instead of spinning in the wallet picker:
       nothing was connected and nothing was sent. */
    if(!silent){
      toast(t("errOfflineConnect"),true);
      showErrorBanner(t("errOfflineConnect"),()=>connect(false),"wallet",{msgKey:"errOfflineConnect"});
    }
    return false;
  }
  if(connecting) return false;
  connecting=true; renderWallet(); renderMine();
  try{
    await collectWallets(silent?600:300);
    let candidates=walletCandidates();
    if(!candidates.length){
      if(!silent){
        const again=await showNoWalletGuide();
        if(again==="recheck"){
          connecting=false;
          return await connect(false);
        }
      }
      return false;
    }
    const remembered=storedWalletRdns();
    let candidate=remembered
      ?candidates.find(w=>w.rdns===remembered)||null:null;
    if(!candidate&&candidates.length===1)
      candidate=candidates[0];
    if(!candidate){
      if(silent) return false;   // several wallets, no choice yet: ask on click
      candidate=await pickWallet(candidates);
      if(!candidate) return false;
    }
    return await connectWith(candidate,silent);
  }finally{
    connecting=false; renderWallet(); renderMine();
  }
}
/* Estimated network fee (the feeValue the wallet will be asked to
   cover on top of any escrowed value). Cached briefly so the create
   form's balance check can include it without an RPC per keystroke;
   confirmation dialogs always take a fresh estimate. A failed
   estimate returns null and is throttled like a success, so a down
   RPC is not retried on every input event. */
let feeEstimateCache={wei:null,at:0,attemptAt:0};
let feeEstimateInFlight=null;
async function estimateNetworkFeeWei(base=null){
  feeEstimateCache.attemptAt=Date.now();
  const client=writeClient||readClient;
  const attempt=async b=>{
    const e=b?await client.estimateTransactionFeesForWrite(b)
             :await client.estimateTransactionFees();
    return feeEstimateWei(e);
  };
  try{
    let wei=await attempt(base);
    if(wei===null&&base) wei=await attempt(null);
    if(wei!==null) feeEstimateCache={wei,at:Date.now(),attemptAt:Date.now()};
    return wei;
  }catch(_){
    if(base){
      try{
        const wei=await attempt(null);
        if(wei!==null) feeEstimateCache={wei,at:Date.now(),attemptAt:Date.now()};
        return wei;
      }catch(__){}
    }
    return null;
  }
}
function cachedFeeWei(maxAgeMs=120000){
  return feeEstimateCache.wei!==null
    &&Date.now()-feeEstimateCache.at<maxAgeMs?feeEstimateCache.wei:null;
}
function refreshFeeEstimate(){
  if(feeEstimateInFlight) return;
  if(Date.now()-feeEstimateCache.attemptAt<60000) return;
  feeEstimateInFlight=estimateNetworkFeeWei()
    .finally(()=>{ feeEstimateInFlight=null;
      updateAmountHint(); renderCreateSummary(); });
}
async function feesFor(client,base){
  try{
    const e=await client.estimateTransactionFeesForWrite(base);
    if(feeEstimateWei(e)===null) throw new Error("malformed fee estimate");
    return {distribution:e.distribution,messageAllocations:e.messageAllocations,feeValue:e.feeValue};
  }catch(estimateError){
    /* A write-specific estimate that fails because the call
       itself would revert (deal already taken, expired, ...)
       must stop the send: falling back to the generic
       estimate would broadcast a known-reverting transaction
       and burn the fee. Only transport/shape failures fall
       back. */
    if(/revert|only a listed|buyer cannot|listing has expired|budget-range|deal does not exist|not waiting for|minimum (successful|weighted|distinct)/i
        .test(rawErrorText(estimateError))) throw estimateError;
    const e=await client.estimateTransactionFees();
    /* A malformed estimate is a failed estimate: handing
       undefined fee fields to writeContract would fail (or
       send) in a shape nobody approved. Nothing is sent. */
    if(feeEstimateWei(e)===null) throw new Error(t("errGas"));
    return {distribution:e.distribution,feeValue:e.feeValue};
  }
}
/* Contract reverts and wallet/RPC failures arrive as raw English
   strings. Map every known one to a localized explanation that says
   what happened and whether anything was sent; unknown errors keep a
   truncated detail so they stay debuggable without dumping a stack. */
const ERROR_MAP=[
  [/user rejected|user denied|rejected the request/i,"errRejected"],
  [/insufficient funds|exceeds (the )?balance|not enough (gen|funds|balance)/i,"errInsufficientFunds"],
  /* Expected-state mismatches first: the settlement message names
     the nonce, and must not fall into the wallet-nonce bucket. */
  [/delivery version mismatch/i,"errDeliveryVersionMismatch"],
  [/settlement offer mismatch/i,"errSettlementMismatch"],
  [/minimum (successful completed count|weighted average|distinct buyer count|successful scored amount)/i,"errScoreThreshold"],
  [/nonce/i,"errNonce"],
  [/each milestone amount must be at least/i,"errMsMin"],
  [/escrow amount must be at least/i,"errAmountMin"],
  [/accept deadline has passed/i,"errAcceptDeadlinePassed"],
  [/accept deadline has not passed/i,"errAcceptDeadlineNotPassed"],
  [/pause deadline has passed/i,"errPauseDeadlinePassed"],
  [/pause deadline has not passed/i,"errPauseNotExpired"],
  [/deal is not paused/i,"errDealNotPaused"],
  [/deal is paused/i,"errDealPaused"],
  [/seller has not accepted/i,"errSellerNotAccepted"],
  [/min_completed is out of range/i,"errMinCompletedRange"],
  [/min_weighted_avg must be/i,"errMinWeightedRange"],
  [/min_distinct_buyers is out of range/i,"errMinDistinctBuyersRange"],
  [/min_successful_scored_amount_wei is out of range/i,"errMinSuccessfulAmountRange"],
  [/score|rating/i,"errScoreThreshold"],
  [/only the named seller|only the seller can (accept|reject)/i,"errSellerPending"],
  [/not waiting for|not pending|already (accepted|rejected) by/i,"errDealNotPending"],
  [/deal does not exist/i,"errDealMissing"],
  [/milestone does not exist/i,"errMilestoneMissing"],
  [/buyer and seller must differ/i,"errSellerSelf"],
  [/must not be the zero address/i,"errSellerZero"],
  [/url must start with https/i,"errUrlHttps"],
  [/url must not contain whitespace/i,"errUrlWhitespace"],
  [/url must name a host/i,"errUrlHost"],
  [/url must not embed credentials/i,"errUrlCredentials"],
  [/url (host|port) is malformed/i,"errUrlMalformed"],
  [/url host must be (a )?public/i,"errUrlPublic"],
  [/url is too long/i,"errUrlTooLong"],
  [/deal tags are final once a delivery/i,"tagsFrozenHint"],
  [/extra evidence pages must not repeat/i,"errExtraUrlDuplicate"],
  [/evidence pages must not repeat/i,"errEvidenceRepeat"],
  [/partial release already used/i,"errPartialAlreadyUsed"],
  [/partial release (share|amount)/i,"errPartialPercent"],
  [/no claimable balance/i,"errNoClaimable"],
  [/payment transfer failed/i,"errPaymentTransferFailed"],
  [/dispute reply limit/i,"errDisputeReplyLimit"],
  [/dispute response limit/i,"errDisputeResponseLimit"],
  [/has not responded yet|no response to reply/i,"errNoDisputeResponse"],
  [/already has a review/i,"errReviewExists"],
  [/review window for this milestone has closed/i,"errReviewWindowClosed"],
  [/no review to reply/i,"errNoReview"],
  [/already has a reply/i,"errReviewReplyExists"],
  [/reply window for this review has closed/i,"errReplyWindowClosed"],
  [/settlement proposal limit/i,"errSettlementLimit"],
  [/bidirectional or format control/i,"errTextFormatControls"],
  [/at most 4 extra evidence/i,"errExtraUrlTooMany"],
  [/at most 5 file commitments/i,"errFileTooMany"],
  [/file name must not contain path separators/i,"errFileNamePath"],
  [/file name must not be empty/i,"errFileNameEmpty"],
  [/file name is too long/i,"errFileNameTooLong"],
  [/file name must not contain characters a filesystem cannot store|file name must not be a reserved device name|file name must not end with a dot/i,"errFileNamePortable"],
  [/file sha256 must be 64 hex/i,"errFileHashFormat"],
  [/file commitments must not repeat a name/i,"errFileDuplicateName"],
  [/file commitments must not repeat a sha256/i,"errFileDuplicateHash"],
  [/extra_urls_json|files_json|extra evidence page|file commitment/i,"errEvidenceInput"],
  [/rendered no readable text/i,"errPageEmpty"],
  [/delivery extension limit/i,"errExtensionLimit"],
  [/review extension limit/i,"errReviewExtensionLimit"],
  [/extension limit/i,"errExtensionLimit"],
  [/extension would push this round past twice its review/i,"errReviewExtensionTooLong"],
  [/extension would push/i,"errWindowRange"],
  [/revision limit/i,"errRevisionLimit"],
  [/resubmission limit/i,"errResubmitLimit"],
  [/dispute withdraw limit/i,"errWithdrawLimit"],
  [/dispute opened by review timeout cannot be withdrawn/i,"errWithdrawReviewTimeout"],
  [/adjudication is not available yet|evidence period/i,"errJudgeEvidencePeriod"],
  [/cooling down/i,"errJudgeCooldown"],
  [/judge deadline has passed/i,"errJudgeDeadlinePassed"],
  [/settlement proposal has expired/i,"errSettlementExpired"],
  [/proposer cannot accept/i,"errSettlementOwn"],
  [/no settlement has been proposed/i,"errNoSettlement"],
  [/review window has expired/i,"errReviewExpired"],
  [/listing has expired/i,"errListingExpired"],
  /* "Has not passed / not expired" is the opposite failure
     (timeout path not open yet) and must not read as passed. */
  [/deadline has not passed|review window has not expired|listing has not expired/i,"errDeadlineNotPassed"],
  [/deadline has passed/i,"errDeadlinePassed"],
  [/escrow amount must be greater/i,"errAmountZero"],
  [/amounts must add up/i,"errMilestoneSum"],
  [/between 1 and 10 milestones/i,"errMsCount"],
  /* Window/extension length first: "delivery window is too
     long" is a duration refusal, not a text-field one. */
  [/(window|extension) is too (long|short)|is too short/i,"errWindowRange"],
  [/milestones_json must not be empty/i,"errMsCount"],
  [/must not be empty/i,"errTextEmpty"],
  [/is too long/i,"errTextTooLong"],
  [/settlement share must be between/i,"errSettlementPercent"],
  [/buyer cannot accept their own/i,"errOwnJob"],
  [/adjudication is still available|still waiting for review|accept the deal before submitting|not waiting on a deadline/i,"errWrongState"],
  [/judge returned/i,"errJudgeFailedGeneric"],
  /* Either-party actions first: "only the buyer or seller
     can..." must not tell the seller only the buyer may act. */
  [/only the buyer or seller/i,"errNotParty"],
  [/only the seller/i,"errNotSeller"],
  [/only the buyer/i,"errNotBuyer"],
  [/cancel/i,"errCancelState"],
  [/only a |can only|not awaiting|already closed|no open milestone|only .* can|must be (delivered|disputed|listed)/i,"errWrongState"],
  [/valid address|address string|0x address/i,"errAddress"],
  [/estimate.*gas|gas required|fee estimation|intrinsic gas/i,"errGas"],
  [/timed out|timeout/i,"errRpcTimeout"],
  [/failed to fetch|network|econn|socket|fetch failed/i,"errNetwork"],
];
function rawErrorText(e){
  const parts=[];
  for(const src of [e,e&&e.cause,e&&e.data]){
    if(!src) continue;
    for(const k of ["shortMessage","reason","message"])
      if(src[k]) parts.push(String(src[k]));
  }
  return parts.join(" · ")||String(e);
}
/* The keyed form, for surfaces that outlive a language switch
   (error banners): {key,vars} re-renders in the new language,
   {text} is dynamic detail that cannot. */
let ownMessageKeys=null;
function ownMessageKey(text){
  if(!ownMessageKeys){
    ownMessageKeys=new Map();
    for(const table of Object.values(I18N))
      for(const [key,value] of Object.entries(table)){
        if(value.includes("{")) continue;
        if(ownMessageKeys.has(value)
            &&ownMessageKeys.get(value)!==key)
          ownMessageKeys.set(value,null);   // ambiguous: never guess
        else if(!ownMessageKeys.has(value))
          ownMessageKeys.set(value,key);
      }
  }
  return ownMessageKeys.get(text)||null;
}
function friendlyErrorParts(e,method=null){
  if(e&&e.code===4001) return {key:"errRejected"};
  const raw=rawErrorText(e);
  if(/unknown (method|function)|no such (method|function)|method not found|function not found|does not exist on/i.test(raw)
      &&method)
    return {key:"errOldDeployment",vars:{method}};
  for(const [pattern,key] of ERROR_MAP)
    if(pattern.test(raw)) return {key};
  /* Our own localized messages are complete sentences; pass them
     through instead of wrapping them as unknown errors. An exact
     table match recovers the key, so a banner raised from a
     thrown t(...) message still follows a language switch. */
  const first=(e&&(e.shortMessage||e.message))||raw;
  const ownKey=ownMessageKey(String(first).trim());
  if(ownKey) return {key:ownKey};
  if(charCount(first)<=260&&/[.!?。！？]$/.test(first.trim())
      &&!/revert|execution|rpc|0x[0-9a-f]{8,}/i.test(first))
    /* Sanitized like the generic form below: a wallet/RPC
       sentence can still name its endpoint key or a
       credential pair, and the banner is what gets
       screenshotted for support. */
    return {text:sanitizeErrorText(first)};
  return {key:"errGeneric",
    vars:{msg:trunc(sanitizeErrorText(raw),180)}};
}
function friendlyError(e,method=null){
  const parts=friendlyErrorParts(e,method);
  return parts.key?t(parts.key,parts.vars):parts.text;
}
const bannerOpts=parts=>parts.key
  ?{msgKey:parts.key,msgVars:parts.vars||null}:{};
/* ---- receipt verification ----
   Finalized is not the same as succeeded: a transaction can finalize
   with FINISHED_WITH_ERROR (contract revert), TIMEOUT,
   NONDET_DISAGREE or DETERMINISTIC_VIOLATION, in which case nothing
   took effect. Success is reported only when the receipt's
   txExecutionResultName is FINISHED_WITH_RETURN. */
/* receiptExecutionName / receiptConsensusName live in
   helpers.js (normalized enum names, no boolean-as-1). */
function receiptErrorDetail(receipt){
  try{
    const leaders=receipt&&receipt.consensus_data
      &&receipt.consensus_data.leader_receipt;
    const first=Array.isArray(leaders)?leaders[0]:null;
    const raw=first&&(first.genvm_result||first.execution_result||first.result);
    const text=typeof raw==="string"?raw
      :(raw&&typeof raw==="object"
        ?String(raw.error||raw.message||raw.stderr||""):"");
    /* Sanitized like every other transport text shown: the
       leader's error can embed the endpoint it fetched. */
    return trunc(sanitizeErrorText(text),180);
  }catch(e){ return ""; }
}
function txFailure(message,props){
  const err=new Error(message);
  Object.assign(err,props);
  return err;
}
const EXECUTION_FAILURE_NAMES=new Set(["FINISHED_WITH_ERROR","TIMEOUT",
  "NONDET_DISAGREE","DETERMINISTIC_VIOLATION"]);
function assertReceiptSucceeded(receipt,hash){
  const name=receiptExecutionName(receipt);
  const consensus=receiptConsensusName(receipt);
  if(name==="FINISHED_WITH_RETURN"
      &&!CONSENSUS_FAILURE_NAMES.has(consensus)) return name;
  if(!EXECUTION_FAILURE_NAMES.has(name)
      &&!CONSENSUS_FAILURE_NAMES.has(consensus)){
    /* Missing/unknown/NOT_VOTED result: the transaction may still
       have succeeded. Keep the pending record and keep polling;
       never resolve it as a failure that invites a resend. */
    throw txFailure(t("errTxUnconfirmed"),
      {broadcast:true,unconfirmed:true,noRetry:true,hash,
       executionResult:name});
  }
  const detail=receiptErrorDetail(receipt);
  throw txFailure(
    t("errTxExecutionFailed",{result:name||consensus})
      +(detail?" "+t("errTxExecutionDetail",{msg:detail}):""),
    {broadcast:true,executionFailed:true,noRetry:true,hash,
     executionResult:name});
}
/* Central action-error reporting. A broadcast transaction is never
   offered a direct retry: execution failures land in the "tx" banner
   slot with the hash link, and unverified broadcasts stay tracked by
   the pending-transaction poller. Only failures where nothing was
   sent get the flow-restart retry. */
function reportActionError(e,retry,method=null){
  /* A request aborted by concurrent view switching (AbortError /
     status 0) with nothing broadcast is not an error to announce. */
  if(e&&!e.broadcast&&!e.possiblyBroadcast&&isAbortLikeError(e))
    return;
  if(e&&(e.broadcast||e.possiblyBroadcast)){
    toast(e.message,true,e.hash||null);
    showErrorBanner(e.message,
      e.hash?()=>pollPendingTx():null,"tx",
      {hash:e.hash||null,retryLabelKey:"pendingTxCheck"});
    return;
  }
  const parts=friendlyErrorParts(e,method);
  const msg=parts.key?t(parts.key,parts.vars):parts.text;
  toast(msg,true);
  showErrorBanner(msg,retry,"action",bannerOpts(parts));
}
async function send(functionName,args,value=0n,opts={}){
  if(isOffline()) throw new Error(t("errOfflineNotSent"));
  /* "preparing" is this flow's own feedback stage, set the moment the
     confirmation dialog was confirmed; any other pending write blocks. */
  if(pending&&pendingStage!=="preparing") throw new Error(t("errActionBusy"));
  restorePendingTx();   // another tab may have broadcast meanwhile
  if(pendingTx)
    throw txFailure(t("errPendingTxExists",{hash:short(pendingTx.hash)}),
      {broadcast:true,noRetry:true,hash:pendingTx.hash});
  if(!account||!writeClient){
    if(!(await connect())) throw new Error(t("errConnectFirst"));
  }
  await ensureChain();                 // abort before signing if the network is wrong
  /* The account captured when the confirmation dialog opened must
     still be the signer; a wallet account switch in between aborts
     before anything is signed. */
  if(opts.expectedAccount&&!sameAddr(account,opts.expectedAccount))
    throw new Error(t("errAccountChanged",{
      expected:short(opts.expectedAccount),actual:short(account)}));
  const from=account;
  const client=writeClient
    ||createClient({chain:studioDevnet,account:from,provider:activeProvider});
  setPending(true,t("pendingSign"),"signing");
  let hash=null;
  try{
    /* genlayer-js writeContract reads senderAccount.address; a bare
       address string here overrides the client's converted account
       object and yields Address "undefined" is invalid. */
    const base={account:{address:from},address:CONTRACT,functionName,args,value};
    const fees=await feesFor(client,base);   // pre-signing: nothing sent yet
    /* The wallet must cover value + network fee, not just the
       escrowed amount: an amount equal to the balance still fails
       at signing. Check against a fresh balance read; a stale
       on-screen balance never blocks (the wallet enforces it). */
    let feeWei=null;
    try{ if(fees.feeValue!==undefined&&fees.feeValue!==null)
      feeWei=BigInt(fees.feeValue); }catch(_){}
    if(feeWei!==null)
      feeEstimateCache={wei:feeWei,at:Date.now(),attemptAt:Date.now()};
    if(feeWei!==null&&await refreshBalance()
        &&balanceWei!==null&&value+feeWei>balanceWei)
      throw new Error(t("insufficientWithFee",{
        total:fmtWei((value+feeWei).toString()),
        balance:fmtWei(balanceWei.toString())}));
    /* Tight re-check immediately before writeContract: the fee
       estimate and balance read above are awaits during which
       the wallet can switch account or chain, and the early
       ensureChain/expectedAccount checks no longer describe
       the signer. Read the chain fresh (never the cached
       chainOk), then re-check the account after that read, so
       no await sits between the final checks and the signing
       call. Either mismatch aborts with nothing sent -- these
       throws stay outside the writeContract try, whose catch
       would misread them as possibly-broadcast. */
    /* Capture the account nonce before signing so a wallet error
       can be classified by evidence, not guesswork: if the nonce
       is unchanged afterwards, nothing was broadcast and a retry
       is safe. Wallets (OKX in particular) surface generic
       internal errors for requests they never submitted, and
       calling those "possibly broadcast" strands the user.
       Captured before the tight re-checks below, whose no-await
       run into writeContract must stay intact. */
    let preNonce=null;
    try{
      const hex=await activeProvider.request({
        method:"eth_getTransactionCount",params:[from,"pending"]});
      if(typeof hex==="string") preNonce=BigInt(hex);
    }catch(_){}
    const chainHex=await currentChainHex();
    if(!sameAddr(account,from)
        ||(opts.expectedAccount
          &&!sameAddr(account,opts.expectedAccount)))
      throw new Error(t("errAccountChanged",{
        expected:short(opts.expectedAccount||from),
        actual:short(account)}));
    if(!chainHex||parseInt(chainHex,16)!==CHAIN_ID){
      chainOk=false;
      updateModalAccountGuard();
      throw new Error(t("errWrongChain"));
    }
    chainOk=true;
    try{
      hash=await client.writeContract({...base,fees});
    }catch(e){
      /* A clear wallet rejection or validation failure means nothing
         was broadcast. A network failure at this point is ambiguous —
         signing may already have submitted — so it is treated as
         possibly broadcast and never offered a direct retry. */
      const raw=rawErrorText(e);
      /* Default is possibly-broadcast: only an explicit wallet
         rejection or a pre-broadcast validation failure proves
         nothing was sent. Internal/disconnect/transport errors
         (-32603, 4900, connection reset, AbortError, ...) may
         arrive after the wallet already submitted. */
      const clearlyNotSent=(e&&e.code===4001)
        ||/user rejected|user denied|rejected the request|insufficient funds|exceeds (the )?balance|invalid argument|invalid params|execution reverted|revert/i.test(raw);
      if(!clearlyNotSent){
        let notBroadcast=false;
        if(preNonce!==null){
          for(const waitMs of [0,1500]){
            if(waitMs) await new Promise(res=>setTimeout(res,waitMs));
            try{
              const hex=await activeProvider.request({
                method:"eth_getTransactionCount",
                params:[from,"pending"]});
              if(typeof hex==="string"&&BigInt(hex)===preNonce)
                notBroadcast=true;
              else{ notBroadcast=false; break; }
            }catch(_){ notBroadcast=false; break; }
          }
        }
        if(notBroadcast)
          throw txFailure(t("errWalletNotSent",
            {msg:trunc(sanitizeErrorText(raw),180)}),
            {notBroadcast:true});
        throw txFailure(t("errTxPossiblyBroadcast",
          {msg:trunc(sanitizeErrorText(raw),180)}),
          {possiblyBroadcast:true,noRetry:true});
      }
      throw e;
    }
    if(!isTxHash(hash)){
      /* No trackable hash came back, but the write may still
         have been broadcast: possibly-broadcast, never a
         retry, and no pending record -- an undefined hash
         persisted here would block every later write behind
         a record that can never resolve. */
      throw txFailure(t("errTxPossiblyBroadcast",{msg:String(hash)}),
        {possiblyBroadcast:true,noRetry:true});
    }
    /* Persist before waiting: a reload from here on restores the hash
       link and the polling instead of losing the transaction. */
    setPendingTx({hash,method:functionName,account:from,
      dealId:opts.dealId===undefined?null:opts.dealId,startedAt:Date.now()});
    setPending(true,t("pendingFinal"),"finalizing");
    renderPendingTx();
    toast(t("toastSent"),false,hash);
    let receipt;
    try{
      receipt=await readClient.waitForTransactionReceipt({
        hash,waitUntil:"finalized",interval:4000,retries:180,
        fullTransaction:true});
    }catch(e){
      /* Broadcast but unverified — timeout, RPC failure, anything.
         This is "pending confirmation", not a failure and never a
         reason to resend: the persisted record keeps polling in the
         background and blocks new writes until it resolves. */
      schedulePendingTxPoll(8000);
      throw txFailure(t("errTxUnconfirmed"),
        {broadcast:true,unconfirmed:true,noRetry:true,hash});
    }
    try{
      assertReceiptSucceeded(receipt,hash);
    }catch(e){
      if(e&&e.executionFailed){
        clearPendingTx(hash);          // finalized: record resolved
        recordTxHistory({hash,method:functionName,
          dealId:opts.dealId===undefined?null:opts.dealId,ok:false});
        try{ await refreshBalance(); await loadAll(true); }catch(_){}
      }else{
        schedulePendingTxPoll(8000);   // unknown result: keep tracking
      }
      throw e;
    }
    clearPendingTx(hash);
    recordTxHistory({hash,method:functionName,
      dealId:opts.dealId===undefined?null:opts.dealId,ok:true});
    clearErrorBanner("tx");
    if(!opts.quiet) toast(t("toastDone"),false,hash);
    try{ await refreshBalance(); await loadAll(); }catch(_){}
    return {hash,finalized:true,executionResult:"FINISHED_WITH_RETURN"};
  }finally{
    setPending(false);
    renderPendingTx();
  }
}
requestWalletAnnouncements();
async function copyWalletAddress(){
  if(!account) return;
  const ok=await copyText(account);
  toast(ok?t("addressCopied"):account,!ok);
}
/* Local disconnect: forget the account in this page. The wallet
   itself keeps its permission, but reconnecting still requires a
   fresh login signature. Never offered mid-transaction — the
   pending record must resolve first. */
function disconnectWallet(){
  if(busy()||connecting) return;
  /* End the session first: from here wallet events are ignored
     until the user explicitly connects again. */
  walletSessionActive=false;
  clearWalletSession();
  account=null; writeClient=null; balanceWei=null; chainOk=false;
  clearReceipt();
  cache.mine=null; loadErr.mine=false;
  /* Local only: the wallet keeps its permission, so say so instead
     of implying the wallet itself disconnected. */
  toast(t("toastDisconnectedLocal"));
  renderAllFromCache(); validateCreate(false); scheduleSellerInline();
}
$("connectBtn").addEventListener("click",()=>{
  if(account&&chainOk&&!connecting) disconnectWallet();
  else connect(false);
});
$("disconnectBtn").addEventListener("click",()=>{
  if(account&&!connecting) disconnectWallet();
});
$("walletChip").addEventListener("click",e=>{e.stopPropagation();const m=$("walletMenu");m.hidden=!m.hidden;$("walletChip").setAttribute("aria-expanded",String(!m.hidden));});
$("copyWalletBtn").addEventListener("click",()=>{$("walletMenu").hidden=true;copyWalletAddress();});
document.addEventListener("click",e=>{const m=$("walletMenu");if(m&&!m.hidden&&!e.target.closest(".wallet-wrap"))m.hidden=true;});
window.addEventListener("beforeunload",e=>{
  if(!pending) return;
  e.preventDefault(); e.returnValue="";
});

/* ================= modal ================= */
let modalResolve=null, modalValidate=null, modalFields=[], lastFocus=null, modalOpen=false, modalIrreversible=false;
/* Account captured when the dialog opened. Write dialogs show it as
   the signing account, block confirmation if the wallet switches
   account underneath them, and hand it to send() for a final
   assertion before signing. Non-write dialogs pass signer:false. */
let modalAccount=null, modalSigner=true;
/* Money leaving the wallet in this dialog: the escrowed value (only
   deal creation carries one; every other write is value 0) plus the
   estimated network fee. The fee is estimated fresh per dialog —
   precisely from feeBase when the caller already knows the exact
   call, otherwise from the network's generic estimate — and the
   balance check includes it, so "amount equals balance" is caught
   here instead of at the wallet. send() re-checks before signing. */
let modalSeq=0, modalValueWei=0n, modalFeeWei=null, modalFeeState="idle";
let modalGuardErr="";   // error line owned by the guard, vs validate()
function modalFeeInsufficient(){
  return modalFeeState==="ok"&&balanceWei!==null&&!!modalAccount
    &&sameAddr(account,modalAccount)
    &&modalValueWei+modalFeeWei>balanceWei;
}
function updateModalAccountGuard(){
  if(!modalOpen||!modalSigner) return;
  const mismatch=!!modalAccount&&!sameAddr(account,modalAccount);
  /* Wrong chain blocks confirm like an account switch: the
     dialog was opened for a signer on this network, and
     confirming into a chain switch the user may not have
     noticed is how a signing prompt lands on the wrong
     network. Only when the dialog's own account is still
     connected -- a dialog opened before connecting confirms
     into the connect flow, which ensures the chain itself. */
  const wrongChain=!mismatch&&!!modalAccount&&!!account&&!chainOk;
  const offline=!mismatch&&!wrongChain&&isOffline();
  const pendingBlock=!mismatch&&!wrongChain&&!offline&&!!pendingTx;
  const insuff=!mismatch&&!wrongChain&&!offline&&!pendingBlock
    &&modalFeeInsufficient();
  setBusyDisabled($("modalOk"),
    mismatch||wrongChain||offline||pendingBlock||insuff);
  const chainBtn=$("modalChainBtn");
  if(chainBtn) chainBtn.hidden=!wrongChain;
  const msg=mismatch
    ?t("modalAccountChanged",{addr:short(account),expected:short(modalAccount)})
    :wrongChain?t("errWrongChain")
    :offline?t("errOfflineNotSent")
    :pendingBlock?t("writeBlockedPending")
    :insuff?t("insufficientWithFee",{
        total:fmtWei((modalValueWei+modalFeeWei).toString()),
        balance:fmtWei(balanceWei.toString())}):"";
  if(msg){ setLiveText($("modalErr"),msg); modalGuardErr=msg; }
  else if(modalGuardErr&&$("modalErr").textContent===modalGuardErr){
    $("modalErr").textContent=""; modalGuardErr="";
  }
}
function renderModalFee(){
  const feeEl=$("modalFeeValue"), totalEl=$("modalTotalValue");
  if(!feeEl||!totalEl) return;
  if(modalFeeState==="ok"){
    feeEl.textContent=fmtWei(modalFeeWei.toString())+" GEN";
    totalEl.textContent=fmtWei((modalValueWei+modalFeeWei).toString())+" GEN";
  }else if(modalFeeState==="fail"){
    feeEl.textContent=t("feeEstimateUnknown");
    totalEl.textContent=modalValueWei>0n
      ?fmtWei(modalValueWei.toString())+" GEN + "+t("sumNetworkFee")
      :t("feeEstimateUnknown");
  }else{
    feeEl.textContent=t("feeEstimating");
    totalEl.textContent=modalValueWei>0n
      ?fmtWei(modalValueWei.toString())+" GEN + "+t("feeEstimating")
      :t("feeEstimating");
  }
  updateModalAccountGuard();
}
/* Background inert + scroll lock while a dialog is open: everything
   except the dialog (and the live regions, whose announcements must
   keep working) leaves the tab order and the accessibility tree,
   and the page behind cannot scroll. The Tab trap below remains as
   the fallback where inert is unsupported. Scrollbar width is
   compensated so locking does not shift the layout. */
let modalInerted=[], modalScrollPad=null;
function setModalBackground(on,exceptId="modalBg"){
  if(on){
    modalInerted=[...document.body.children].filter(el=>
      el.id!==exceptId&&el.id!=="toast"&&el.id!=="srStatus");
    for(const el of modalInerted) el.inert=true;
    const barW=window.innerWidth-document.documentElement.clientWidth;
    if(barW>0){
      modalScrollPad=document.body.style.paddingRight;
      document.body.style.paddingRight=barW+"px";
    }
    document.body.classList.add("modal-open");
  }else{
    for(const el of modalInerted) el.inert=false;
    modalInerted=[];
    document.body.classList.remove("modal-open");
    if(modalScrollPad!==null){
      document.body.style.paddingRight=modalScrollPad;
      modalScrollPad=null;
    }
  }
}
/* Dialog input stash: typed values survive cancel, validation
   errors, and a failed send, keyed by action kind + deal + milestone
   in sessionStorage (this tab only). Reopening prefills them; the
   caller clears the stash only after the action actually succeeds. */
const MODAL_DRAFT_PREFIX="agent-escrow-modal-draft:";
let modalDraftKey=null, modalDeadlineTs=0;
function modalDraftLoad(key){
  if(!key) return {};
  try{
    const raw=JSON.parse(sessionStorage.getItem(MODAL_DRAFT_PREFIX+key)||"{}");
    return raw&&typeof raw==="object"&&!Array.isArray(raw)?raw:{};
  }catch(e){ return {}; }
}
function modalDraftSave(){
  if(!modalDraftKey) return;
  const vals={};
  document.querySelectorAll(
    "#modalFields input[id^=m_],#modalFields textarea[id^=m_],#modalFields select[id^=m_]")
    .forEach(el=>{ if(el.type!=="file")
      vals[el.id.slice(2)]=el.type==="checkbox"?el.checked:el.value; });
  try{ sessionStorage.setItem(MODAL_DRAFT_PREFIX+modalDraftKey,
    JSON.stringify(vals)); }catch(e){}
}
function clearModalDraft(kind,id,idx){
  try{ sessionStorage.removeItem(MODAL_DRAFT_PREFIX
    +kind+":"+id+":"+(idx||0)); }catch(e){}
}
function openModal({title,desc="",summary=[],fields=[],okText=null,validate=null,irreversible=false,signer=true,valueWei=0n,feeBase=null,draftKey=null,deadlineTs=0}){
  /* Single-dialog lock: a second dialog never stacks over the first;
     it resolves as cancelled so the caller simply stops. */
  if(modalOpen) return Promise.resolve(null);
  endPreparingFeedback();   // the dialog itself is the feedback now
  modalOpen=true;
  modalIrreversible=!!irreversible;
  modalSigner=signer!==false;
  modalAccount=modalSigner?account:null;
  modalDraftKey=draftKey||null;
  modalDeadlineTs=Number(deadlineTs)||0;
  const seq=++modalSeq;
  try{ modalValueWei=BigInt(valueWei||0); }catch(_){ modalValueWei=0n; }
  modalFeeWei=null; modalFeeState=modalSigner?"loading":"idle";
  modalGuardErr="";
  lastFocus=document.activeElement;
  $("modalTitle").textContent=title;
  $("modalDesc").textContent=desc;
  $("modalErr").textContent="";
  setBusyDisabled($("modalOk"),false);
  setBusyDisabled($("modalCancel"),false);
  setBusyDisabled($("modalClose"),false);
  $("modalOk").textContent=okText||t("confirm");
  $("modalOk").classList.toggle("btn-danger",modalIrreversible);
  $("modalOk").classList.toggle("btn-gold",!modalIrreversible);
  $("modalCancel").textContent=t("cancel");
  /* A non-signing dialog (signer:false, e.g. reading the full
     criteria) has nothing to cancel: hide Cancel and leave only
     Close. Signing dialogs keep Cancel as the safe default. */
  $("modalCancel").hidden=!modalSigner;
  const chainBtn=$("modalChainBtn"); if(chainBtn) chainBtn.hidden=true;
  const rows=modalSigner
    ?[{k:t("sumSigner"),v:modalAccount||"—",cls:"mono"},...summary]:summary;
  /* Fee + total rows are filled by renderModalFee() once the fresh
     estimate lands; until then they read "estimating…". */
  const feeRows=modalSigner?`
        <div class="srow"><span class="k">${esc(t("sumNetworkFee"))}</span><span class="v wrap" id="modalFeeValue"></span></div>
        <div class="srow"><span class="k">${esc(t("sumTotalDebit"))}</span><span class="v big" id="modalTotalValue"></span></div>
        <div class="srow"><span class="v wrap">${esc(t("feeEstimateNote"))}</span></div>`:"";
  $("modalSummary").innerHTML=(rows.length||feeRows)
    ?`<div class="summary">${rows.map(r=>{
        /* Full criteria text is never truncated in a signing dialog:
           it scrolls inside its row, and the row is focusable so
           keyboard users can scroll it too. */
        const scrollable=String(r.cls||"").includes("criteria-full");
        return `<div class="srow">${r.k?`<span class="k">${esc(r.k)}</span>`:""}<span class="v ${r.cls||""}"${
          scrollable?` tabindex="0" aria-label="${esc(r.k||title)}"`:""}>${esc(r.v)}${
          r.href?` <a href="${esc(r.href)}" target="_blank" rel="noopener">${esc(r.hrefText||r.href)}${extLinkNote()}</a>`:""}</span></div>`;
      }).join("")}${feeRows}</div>`:"";
  if(modalSigner){
    renderModalFee();
    estimateNetworkFeeWei(feeBase).then(wei=>{
      if(seq!==modalSeq||!modalOpen) return;   // dialog moved on
      modalFeeWei=wei; modalFeeState=wei===null?"fail":"ok";
      renderModalFee();
    });
  }
  /* Stashed values from a previous open of this exact action win
     over the caller's defaults. */
  const stashed=modalDraftLoad(modalDraftKey);
  const effective=fields.map(f=>({...f,
    value:Object.prototype.hasOwnProperty.call(stashed,f.id)
      ?(f.type==="checkbox"?stashed[f.id]===true:stashed[f.id])
      :f.value}));
  const fieldHtml=f=>{
    if(f.type==="checkbox") return `
    <div class="field"><label class="check-line" for="m_${esc(f.id)}">
      <input id="m_${esc(f.id)}" type="checkbox"${f.value?" checked":""}${f.required?' aria-required="true"':""}${f.hint?` aria-describedby="m_${esc(f.id)}_hint"`:""}>
      <span>${esc(f.label)}</span></label>
    ${f.hint?`<span class="hint" id="m_${esc(f.id)}_hint">${esc(f.hint)}</span>`:""}
    </div>`;
    if(f.type==="fileHash") return `
    <div class="field"><label for="m_${esc(f.id)}"><b>${esc(f.label)}</b></label>
      <input id="m_${esc(f.id)}" type="file" multiple aria-describedby="m_${esc(f.id)}_hint m_${esc(f.id)}_status">
      <span class="hint" id="m_${esc(f.id)}_hint">${esc(f.hint||"")}</span>
      <span class="hint" id="m_${esc(f.id)}_status" aria-live="polite"></span>
    </div>`;
    return `
    <div class="field"><label for="m_${esc(f.id)}"><b>${esc(f.label)}</b>
    ${f.max?`<span class="count" data-count-for="m_${esc(f.id)}" data-count-max="${f.max}">0 / ${f.max}</span>`:""}</label>
    ${f.type==="textarea"
      ?`<textarea id="m_${esc(f.id)}" maxlength="${2*(f.max||2000)}" placeholder="${esc(f.placeholder||"")}"${f.required?' aria-required="true"':""}${f.hint?` aria-describedby="m_${esc(f.id)}_hint"`:""}>${esc(f.value||"")}</textarea>`
      :f.type==="select"
      ?`<select id="m_${esc(f.id)}"${f.required?' aria-required="true"':""}${f.hint?` aria-describedby="m_${esc(f.id)}_hint"`:""}>${(f.options||[]).map(o=>
          `<option value="${esc(o.value)}"${String(o.value)===String(f.value)?" selected":""}>${esc(o.label)}</option>`).join("")}</select>`
      /* Numeric fields render as text + inputmode, never
         type="number": a number input sanitizes full-width
         digits to "" before normalizeNumberText can see them,
         ignores maxlength, and lets a scroll wheel silently
         change a percent the signer is about to confirm. The
         validators already enforce the range in words. */
      :`<input id="m_${esc(f.id)}" type="${f.type==="number"?"text":esc(f.type||"text")}"${f.inputmode?` inputmode="${esc(f.inputmode)}"`:f.type==="number"?' inputmode="numeric"':f.type==="url"?' inputmode="url"':""} maxlength="${2*(f.max||500)}" value="${esc(f.value||"")}" placeholder="${esc(f.placeholder||"")}" autocomplete="off" spellcheck="false"${f.required?' aria-required="true"':""}${f.hint?` aria-describedby="m_${esc(f.id)}_hint"`:""}>`}
    ${f.quick?`<div class="quick-row" role="group" aria-label="${esc(f.quickLabel||f.label)}">${f.quick.map(q=>`<button type="button" class="quick-btn" data-quick-for="m_${esc(f.id)}" data-quick-value="${esc(q)}" aria-pressed="${String(q)===String(f.value)}">${esc(q)}%</button>`).join("")}</div>`:""}
    ${f.preview?`<span class="hint field-preview" id="m_${esc(f.id)}_preview" aria-live="polite"></span>`:""}
    ${f.hint?`<span class="hint" id="m_${esc(f.id)}_hint">${esc(f.hint)}</span>`:""}
    </div>`;
  };
  /* Optional fields fold away so the required path stays short;
     a stash with optional values reopens the fold. */
  const optional=effective.filter(f=>f.optional);
  const required=effective.filter(f=>!f.optional);
  const optionalOpen=optional.some(f=>String(f.value||"").trim());
  $("modalFields").innerHTML=required.map(fieldHtml).join("")
    +(optional.length?`<details class="modal-optional"${optionalOpen?" open":""}>
      <summary>${esc(optional[0].optionalLabel||t("deliverOptional"))}</summary>
      ${optional.map(fieldHtml).join("")}</details>`:"");
  const fieldById={}; effective.forEach(f=>fieldById[f.id]=f);
  const numericIds=new Set(effective
    .filter(f=>f.type==="number").map(f=>f.id));
  const currentVals=()=>{
    const vals={};
    document.querySelectorAll(
      "#modalFields input[id^=m_],#modalFields textarea[id^=m_],#modalFields select[id^=m_]")
      .forEach(el=>{ if(el.type!=="file")
        vals[el.id.slice(2)]=el.type==="checkbox"?el.checked
          :numericIds.has(el.id.slice(2))
            ?normalizeNumberText(el.value):el.value.trim(); });
    return vals;
  };
  const paintPreviews=()=>{
    const vals=currentVals();
    for(const f of effective){
      if(!f.preview) continue;
      const el=$("m_"+f.id+"_preview");
      if(el) el.textContent=f.preview(vals)||"";
    }
  };
  $("modalFields").querySelectorAll("input,textarea,select").forEach(el=>{
    const counter=document.querySelector(`[data-count-for="${el.id}"]`);
    if(counter) counter.textContent=
      `${charCount(el.value)} / ${counter.dataset.countMax}`;
    el.addEventListener("input",()=>{
      const c=document.querySelector(`[data-count-for="${el.id}"]`);
      if(c) c.textContent=`${charCount(el.value)} / ${c.dataset.countMax}`;
      if(modalSigner&&modalAccount) updateModalAccountGuard();
      else $("modalErr").textContent="";
      el.classList.remove("invalid"); el.removeAttribute("aria-invalid");
      $("modalFields").querySelectorAll(`[data-quick-for="${el.id}"]`)
        .forEach(b=>b.setAttribute("aria-pressed",
          String(b.dataset.quickValue===normalizeNumberText(el.value.trim()))));
      /* Typing a custom value switches its linked select to Custom,
         so the typed value is the one that actually applies. */
      const f=fieldById[el.id.slice(2)];
      if(f&&f.linkedSelect&&el.value.trim()){
        const sel=$("m_"+f.linkedSelect.field);
        if(sel&&sel.value!==f.linkedSelect.value){
          sel.value=f.linkedSelect.value;
          sel.dispatchEvent(new Event("input",{bubbles:true}));
        }
      }
      modalDraftSave();
      paintPreviews();
    });
    el.addEventListener("change",()=>{ modalDraftSave(); paintPreviews(); });
  });
  /* File picker: hash chosen files locally and fill the commitment
     lines (name | sha256), deduped and capped like the parser. */
  for(const f of effective){
    if(f.type!=="fileHash") continue;
    const picker=$("m_"+f.id), target=$("m_"+f.target),
      status=$("m_"+f.id+"_status");
    if(!picker||!target) continue;
    picker.addEventListener("change",async()=>{
      const files=[...(picker.files||[])]; picker.value="";
      if(!files.length) return;
      if(!window.crypto||!crypto.subtle||!crypto.subtle.digest){
        if(status) status.textContent=t("fieldFilePickFail"); return;
      }
      if(status) status.textContent=t("filePickHashing");
      const lines=target.value.split("\n").map(s=>s.trim()).filter(Boolean);
      let added=0, skipped=false, failed=false;
      for(const file of files){
        if(lines.length>=5){ skipped=true; break; }
        try{
          const digest=await crypto.subtle.digest(
            "SHA-256",await file.arrayBuffer());
          const hash=[...new Uint8Array(digest)]
            .map(b=>b.toString(16).padStart(2,"0")).join("");
          const name=[...String(file.name||"file").split(/[\\/]/).pop()
            .replace(/\|/g,"-")].slice(0,120).join("")||"file";
          if(lines.some(l=>l.toLowerCase().includes(hash)
              ||l.split("|")[0].trim()===name)){ skipped=true; continue; }
          lines.push(name+" | "+hash); added++;
        }catch(e){ failed=true; }
      }
      if(added){
        target.value=lines.join("\n");
        target.dispatchEvent(new Event("input",{bubbles:true}));
      }
      if(status) status.textContent=failed&&!added
        ?t("fieldFilePickFail")
        :t("fieldFilePickDone",{n:added})
          +(skipped?" "+t("fieldFilePickFull"):"");
    });
  }
  /* Quick-pick percent buttons fill the field they belong to; the
     field stays freely editable to any other whole percent. */
  $("modalFields").querySelectorAll("[data-quick-for]").forEach(btn=>{
    btn.addEventListener("click",()=>{
      const el=$(btn.dataset.quickFor); if(!el) return;
      el.value=btn.dataset.quickValue;
      el.dispatchEvent(new Event("input",{bubbles:true}));
      el.focus();
    });
  });
  paintPreviews();
  modalValidate=validate; modalFields=effective;
  setModalBackground(true);
  $("modalBg").classList.add("show");
  /* Irreversible actions always default to Cancel — even with
     fields — and Enter never confirms them, so a stray keypress
     cannot move money. Other dialogs focus their first field. */
  const firstField=$("modalFields")
    .querySelector("input:not([type=file]),textarea,select");
  const first=!modalSigner
    ?(firstField||(modalIrreversible?$("modalClose"):$("modalOk")))
    :modalIrreversible?$("modalCancel")
    :(firstField||$("modalOk"));
  updateModalAccountGuard();   // offline / account mismatch blocks confirm
  setTimeout(()=>first.focus(),30);
  return new Promise(res=>{modalResolve=res;});
}
function closeModal(val){
  if(!modalOpen) return;
  modalOpen=false; modalIrreversible=false;
  $("modalCancel").hidden=false;
  const chainBtn=$("modalChainBtn"); if(chainBtn) chainBtn.hidden=true;
  modalAccount=null; modalSigner=true;
  modalDraftKey=null; modalDeadlineTs=0;
  modalSeq++; modalFeeState="idle"; modalFeeWei=null; modalGuardErr="";
  $("modalBg").classList.remove("show");
  /* Un-inert before restoring focus, or the focus target is still
     outside the tab order and focus falls to <body>. */
  setModalBackground(false);
  if(modalResolve) modalResolve(val);
  modalResolve=null; modalValidate=null; modalFields=[];
  if(lastFocus&&lastFocus.focus&&!lastFocus.disabled)
    lastFocus.focus({preventScroll:true});
}
$("modalCancel").addEventListener("click",()=>closeModal(null));
$("modalChainBtn").addEventListener("click",async()=>{
  const btn=$("modalChainBtn");
  setBusyDisabled(btn,true);
  try{
    await addOrSwitchStudioChain();
    toast(t("toastChainOk"));
    /* Guard re-runs inside addOrSwitchStudioChain: the button is
       hidden again and Confirm unblocks on the right chain. */
  }catch(err){
    toast(err&&err.code===4001?t("errRejected")
      :t("errChainSwitch"),true);
  }finally{ setBusyDisabled(btn,false); updateModalAccountGuard(); }
});
$("modalClose").addEventListener("click",()=>closeModal(null));
$("modalBg").addEventListener("click",e=>{if(e.target.id==="modalBg")closeModal(null);});
document.addEventListener("keydown",e=>{
  if(imeComposing(e)) return;
  if(!$("modalBg").classList.contains("show")) return;
  if(e.key==="Escape") closeModal(null);
  else if(e.key==="Enter"){
    const tag=e.target.tagName;
    /* Buttons, links, selects and textareas keep their native Enter
       behaviour — hijacking it used to confirm the dialog even when
       focus was on Close or Cancel. Only a plain text input submits,
       and never for an irreversible action. */
    if(tag==="INPUT"&&e.target.type!=="checkbox"&&e.target.type!=="file"){
      e.preventDefault();
      if(modalIrreversible)
        ($("modalCancel").hidden?$("modalClose"):$("modalCancel")).focus();
      else $("modalOk").click();
    }else if(tag!=="TEXTAREA"&&tag!=="SELECT"&&tag!=="BUTTON"&&tag!=="A"&&tag!=="SUMMARY"){
      e.preventDefault();
      if(!modalIrreversible) $("modalOk").click();
    }
  }else if(e.key==="Tab"){
    const els=[...$("modalBg").querySelectorAll("input,textarea,select,button,summary,a[href],[tabindex='0']")].filter(el=>!el.disabled&&el.offsetParent!==null);
    if(!els.length) return;
    const first=els[0], last=els[els.length-1];
    if(e.shiftKey&&document.activeElement===first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey&&document.activeElement===last){ e.preventDefault(); first.focus(); }
  }
});
$("modalOk").addEventListener("click",()=>{
  if(!modalOpen||!modalResolve) return;
  if(modalSigner&&modalAccount&&!sameAddr(account,modalAccount)){
    updateModalAccountGuard();
    return;
  }
  /* Same for a chain switch that landed without a guard
     refresh: confirm stays blocked until the wallet is back
     on this network (send() re-checks again before signing). */
  if(modalSigner&&modalAccount&&account&&!chainOk){
    updateModalAccountGuard();
    return;
  }
  /* Re-check the bounding deadline at confirm time: a dialog left
     open past it must not send a transaction the contract rejects
     (or worse, one whose terms just changed). */
  if(modalDeadlineTs&&nowSec()>modalDeadlineTs){
    setLiveText($("modalErr"),t("errDeadlinePassedConfirm"));
    ($("modalCancel").hidden?$("modalClose"):$("modalCancel")).focus();
    return;
  }
  const vals={};
  const numericIds=new Set(modalFields
    .filter(f=>f.type==="number").map(f=>f.id));
  document.querySelectorAll(
    "#modalFields input[id^=m_],#modalFields textarea[id^=m_],#modalFields select[id^=m_]")
    .forEach(el=>{ if(el.type!=="file")
      vals[el.id.slice(2)]=el.type==="checkbox"?el.checked
        :numericIds.has(el.id.slice(2))
          ?normalizeNumberText(el.value):el.value.trim(); });
  /* Field caps are code-point caps (what the contract
     counts); maxlength is relaxed to twice the cap so astral
     characters fit, which also lets over-long plain text in,
     so the cap is enforced here. The caller's validate runs
     first for its field-specific messages. */
  const lengthProblem=()=>{
    for(const f of modalFields){
      if(!f.max||typeof vals[f.id]!=="string") continue;
      if(charCount(vals[f.id])>f.max)
        return {field:f.id,msg:t("errTextTooLong")};
    }
    return null;
  };
  const problem=(modalValidate?modalValidate(vals):null)||lengthProblem();
  if(problem){
    modalDraftSave();   // error keeps the typed input stashed
    setLiveText($("modalErr"),problem.msg);
    const el=problem.field?$("m_"+problem.field):null;
    if(el){el.classList.add("invalid");el.setAttribute("aria-invalid","true");
      /* Keep the field hint announced alongside the error. */
      const hintId="m_"+problem.field+"_hint";
      el.setAttribute("aria-describedby",
        ($(hintId)?hintId+" ":"")+"modalErr");
      const fold=el.closest("details.modal-optional");
      if(fold) fold.open=true;
      el.focus();}
    return;
  }
  vals._account=modalAccount;
  vals._draftKey=modalDraftKey;
  const isWrite=modalSigner;
  /* Immediate feedback: the dialog locks and the pending bar appears
     in the same click, before the caller re-reads chain state — a
     confirmed action never looks like nothing happened. */
  setBusyDisabled($("modalOk"),true);
  setBusyDisabled($("modalCancel"),true);
  setBusyDisabled($("modalClose"),true);
  $("modalOk").textContent=t("pendingPreparing");
  closeModal(vals);
  if(isWrite) setPending(true,t("pendingPreparing"),"preparing");
});

/* ================= shared card pieces ================= */
const setBusy=(id,on)=>{const e=$(id); if(e) e.setAttribute("aria-busy",String(!!on));};
const trunc=(str,n=700)=>{const v=String(str||""); return charCount(v)>n?[...v].slice(0,n-1).join("")+"…":v;};
function criteriaHtml(deal){
  /* Card shows one prominent button only — no criteria preview
     text. The full text rides in the button's data attribute and
     opens in a dialog (backdrop click / Esc / Close dismisses). */
  const text=deal.criteria||"—";
  return `<div class="criteria-cta"><button type="button" class="btn btn-gold criteria-toggle" data-expand-criteria="${esc(text)}" aria-haspopup="dialog">${esc(t("showMore"))}</button></div>`;
}
const msStateLabel=m=>stateLabel(m.state);
/* Signing dialogs show the terms in full: the milestone's title and
   amount, then its criteria untruncated in a scrollable row. Shared
   by accept-job, create, accept-delivery, dispute, and every other
   dialog that passes a milestone (or the whole deal, m=null). */
function summaryCriteria(deal,m){
  const rows=[];
  if(m) rows.push({
    k:t("sumMilestoneRow",{n:(m.index??0)+1,state:msStateLabel(m)}),
    v:(m.title?m.title+" · ":"")+fmtWei(m.amountWei)+" GEN",
    cls:"sub wrap ms-head"});
  const text=(m&&m.criteria)||(deal&&deal.criteria)||"";
  if(text) rows.push({
    k:m?t("sumMilestoneCriteria",{n:(m.index??0)+1}):t("sumCriteria"),
    v:text,cls:"wrap criteria-full"});
  return rows;
}
function skeletonCards(n=3){
  return Array.from({length:n},()=>`<div class="skel" aria-hidden="true">
    <div class="line w70"></div><div class="line w40"></div><div class="line"></div><div class="line w55"></div></div>`).join("");
}
function emptyState(title,body,ctaHref,ctaText){
  return `<div class="empty" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(title)}</span>${esc(body)}
    ${ctaHref?`<br><a class="btn btn-gold btn-sm" href="${esc(ctaHref)}">${esc(ctaText)}</a>`:""}</div>`;
}
/* A failed load is not an empty list: show the difference, with a retry. */
function errorState(key){
  return `<div class="empty err-state" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(t("loadErrTitle"))}</span>${esc(t("loadErrBody"))}
    <br><button type="button" class="btn btn-ghost btn-sm" data-retry="${key}">${esc(t("retry"))}</button></div>`;
}
function wireRetry(el){
  el.querySelectorAll("[data-retry]").forEach(b=>
    b.addEventListener("click",()=>refreshSection(b.dataset.retry,b)));
  el.querySelectorAll("[data-board-refresh]").forEach(b=>
    b.addEventListener("click",()=>refreshSection("board",$("boardRefresh"))));
}
function progressOf(deal){
  let total=0n,seller=0n,buyer=0n,locked=0n,done=0;
  for(const m of deal.milestones){
    /* amountWei is the remainder after any partial release;
       the bar is drawn against the original amount, with the
       early release already on the seller side. */
    const a=msWei(m);
    try{ total+=BigInt(m.originalAmountWei||m.amountWei); }
    catch(e){ total+=a; }
    const split=closedSplit(m);
    if(split){ seller+=BigInt(split.sellerWei); buyer+=BigInt(split.buyerWei); done++; }
    else{
      locked+=a;
      try{ seller+=BigInt(m.partialReleasedWei||"0"); }catch(e){}
    }
  }
  /* normDeal already reconciled locked_amount_wei /
     paid_out_amount_wei (contract fields when present and
     consistent, the milestone derivation otherwise), so the
     bar's locked segment is that figure, not a second sum
     that could disagree with the card's locked line. */
  try{ locked=BigInt(deal.lockedAmountWei); }catch(e){}
  const pct=v=>total>0n?Number(v*10000n/total)/100:0;
  return {done,count:deal.milestones.length,totalWei:total.toString(),
    sellerWei:seller.toString(),buyerWei:buyer.toString(),lockedWei:locked.toString(),
    paidOutWei:deal.paidOutAmountWei||"0",
    sellerPct:pct(seller),buyerPct:pct(buyer),lockedPct:pct(locked)};
}
function progressHtml(deal){
  const p=progressOf(deal);
  /* Always rendered, including 0% paid out: where the money sits is
     the first thing a reader checks, not a reward for progress. */
  const seg=(cls,pct)=>pct>0?`<div class="seg ${cls}" style="width:${Math.min(100,pct)}%"></div>`:"";
  const legend=[
    [t("progressSeller"),p.sellerWei],[t("progressBuyer"),p.buyerWei],[t("progressLocked"),p.lockedWei],
  ].filter(([,v])=>v!=="0")
   .map(([k,v])=>`<span>${esc(k)} <b>${fmtWei(v)} GEN</b></span>`).join("");
  return `<div class="progress"><div class="plabel"><span>${esc(t("progressLabel"))} · ${p.done}/${p.count}</span>
    <span>${fmtWei((BigInt(p.sellerWei)+BigInt(p.buyerWei)).toString())} / ${fmtWei(deal.amountWei)} GEN</span></div>
    <div class="track" role="progressbar" aria-label="${esc(t("progressLabel"))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(Math.min(100,p.sellerPct+p.buyerPct))}" aria-valuetext="${esc(fmtWei((BigInt(p.sellerWei)+BigInt(p.buyerWei)).toString()))} / ${esc(fmtWei(deal.amountWei))} GEN">${seg("seg-seller",p.sellerPct)}${seg("seg-buyer",p.buyerPct)}${seg("seg-locked",p.lockedPct)}</div>
    <div class="plegend">${legend}</div></div>`;
}
/* Open listings expire (default 30 days on-chain). Deals from a
   deployment without listing deadlines simply never read expired. */
function listingExpired(deal){
  return deal.state==="LISTED"&&deal.listingDeadline>0&&nowSec()>deal.listingDeadline;
}
/* The four-part rating floor, normalized in helpers.js with zero
   defaults, so a deal from an older deployment simply has no floor. */
function floorOf(deal){
  return {minCompleted:deal.minCompleted||0,
    minWeightedAvg:deal.minWeightedAvg||0,
    minDistinctBuyers:deal.minDistinctBuyers||0,
    minSuccessfulScoredAmountWei:weiString(deal.minSuccessfulScoredAmountWei)};
}
function hasFloor(f){
  return f.minCompleted>0||f.minWeightedAvg>0||f.minDistinctBuyers>0
    ||BigInt(f.minSuccessfulScoredAmountWei)>0n;
}
function floorSummaryRows(f){
  return [
    ...(f.minCompleted>0?[{k:t("sumMinCompleted"),v:String(f.minCompleted)}]:[]),
    ...(f.minWeightedAvg>0?[{k:t("sumMinWeighted"),v:f.minWeightedAvg+"%"}]:[]),
    ...(f.minDistinctBuyers>0
      ?[{k:t("sumMinDistinctBuyers"),v:String(f.minDistinctBuyers)}]:[]),
    ...(BigInt(f.minSuccessfulScoredAmountWei)>0n
      ?[{k:t("sumMinSuccessfulAmount"),
         v:fmtWei(f.minSuccessfulScoredAmountWei)+" GEN"}]:[]),
  ];
}
function minScoreChip(deal){
  const f=floorOf(deal);
  if(!hasFloor(f)) return "";
  const parts=[
    ...(f.minCompleted>0?[t("reqChipSuccessful",{n:f.minCompleted})]:[]),
    ...(f.minWeightedAvg>0?[t("reqChipWeighted",{p:f.minWeightedAvg})]:[]),
    ...(f.minDistinctBuyers>0
      ?[t("reqChipDistinctBuyers",{n:f.minDistinctBuyers})]:[]),
    ...(BigInt(f.minSuccessfulScoredAmountWei)>0n
      ?[t("reqChipSuccessfulAmount",
          {amt:fmtWei(f.minSuccessfulScoredAmountWei)})]:[]),
  ];
  return `<div><span class="score-chip">${esc(t("reqChipPrefix")+" "+parts.join(" · "))}</span></div>`;
}
function acceptExpired(deal){
  return deal.state==="PENDING_SELLER_ACCEPT"
    &&(deal.acceptExpired||(deal.sellerAcceptDeadline>0&&nowSec()>deal.sellerAcceptDeadline));
}
function pauseExpired(deal){
  return deal.state==="PAUSED"
    &&(deal.pauseExpired||(deal.pauseDeadline>0&&nowSec()>deal.pauseDeadline));
}
function deadlineMeta(deal){
  const bits=[];
  if(deal.sellerAssigned&&deal.sellerAvailable===false
      &&deal.sellerUnavailableUntil>nowSec())
    bits.push(esc(t("sellerAwayChip",
      {time:fmtTs(deal.sellerUnavailableUntil)}))
      +(deal.sellerAvailabilityNote
        ?" · "+esc(t("sellerAwayNote",
          {note:deal.sellerAvailabilityNote})):""));
  if(deal.state==="PENDING_SELLER_ACCEPT"&&deal.sellerAcceptDeadline)
    bits.push(`${esc(t("acceptBy"))}: ${deadlineHtml(deal.sellerAcceptDeadline)}`);
  if(deal.state==="PAUSED"&&deal.pauseDeadline)
    bits.push(`${esc(t("pauseBy"))}: ${deadlineHtml(deal.pauseDeadline)}`);
  if(deal.state==="LISTED"&&deal.listingDeadline){
    bits.push(listingExpired(deal)
      ?esc(`${t("listingExpired")} (${fmtTs(deal.listingDeadline)})`)
      :`${esc(t("listingExpires"))}: ${deadlineHtml(deal.listingDeadline)}`);
  }
  const active=deal.milestones.find(m=>["OPEN","DELIVERED","DISPUTED"].includes(m.state));
  if(deal.state==="OPEN"&&active&&active.deliveryDeadline)
    bits.push(`${esc(t("deliveryBy"))}: ${deadlineHtml(active.deliveryDeadline)}`);
  else if((deal.state==="LISTED"||deal.state==="OPEN")&&deal.deliveryWindow)
    bits.push(esc(t("windowDelivery",{d:windowText(deal.deliveryWindow)})));
  if(deal.state==="DELIVERED"&&active&&active.reviewDeadline)
    bits.push(`${esc(t("reviewBy"))}: ${deadlineHtml(active.reviewDeadline)}`);
  else if((deal.state==="LISTED"||deal.state==="OPEN")&&deal.reviewWindow)
    bits.push(esc(t("windowReview",{d:windowText(deal.reviewWindow)})));
  if(deal.state==="DISPUTED"&&active&&active.judgeDeadline)
    bits.push(`${esc(t("judgeDeadline"))}: ${deadlineHtml(active.judgeDeadline)}`);
  /* Only the deadline that currently bounds this deal can make it
     urgent: a listing/accept/pause timestamp left behind by an
     earlier state is in the past for every live deal and would
     otherwise mark them all urgent forever. */
  const stamps=[
    deal.state==="LISTED"?deal.listingDeadline:0,
    deal.state==="PENDING_SELLER_ACCEPT"?deal.sellerAcceptDeadline:0,
    deal.state==="PAUSED"?deal.pauseDeadline:0,
    active&&active.state==="OPEN"?active.deliveryDeadline:0,
    active&&active.state==="DELIVERED"?active.reviewDeadline:0,
    active&&active.state==="DISPUTED"?active.judgeDeadline:0,
  ].filter(x=>x&&x>0);
  const urgent=stamps.some(x=>x-nowSec()<86400);
  return bits.length?`<div class="meta${urgent?" urgent":""}">${bits.join(" · ")}</div>`:"";
}
/* One line naming who the deal is waiting on, with the deadline that
   bounds the wait. Terminal deals have no next step. */
function nextStepHtml(deal){
  const isBuyer=account&&sameAddr(account,deal.buyer);
  const isSeller=account&&sameAddr(account,deal.seller);
  const m=deal.milestones.find(x=>["OPEN","DELIVERED","DISPUTED"].includes(x.state));
  let key=null, deadline=0;
  if(deal.state==="LISTED"){
    key=listingExpired(deal)?"listingExpired":"nextListed";
    deadline=deal.listingDeadline;
  }else if(deal.state==="PENDING_SELLER_ACCEPT"){
    key=isSeller?"nextAcceptYou":"nextAcceptSeller";
    deadline=deal.sellerAcceptDeadline;
  }else if(deal.state==="PAUSED"){
    key=isBuyer?"nextPausedYou":"nextPausedBuyer";
    deadline=deal.pauseDeadline;
  }else if(m&&m.state==="OPEN"){
    key=isSeller?"nextDeliverYou":"nextDeliverSeller";
    deadline=m.deliveryDeadline||deal.deliveryDeadline;
  }else if(m&&m.state==="DELIVERED"){
    key=isBuyer?"nextReviewYou":"nextReviewBuyer";
    deadline=m.reviewDeadline||deal.reviewDeadline;
  }else if(m&&m.state==="DISPUTED"){
    key="nextJudge";
    deadline=m.judgeDeadline;
  }
  if(!key) return "";
  return `<div class="next-step"><span class="ns-label">${esc(t("nextStep"))}</span>${esc(t(key))}${
    deadline?` · ${esc(t("nextDeadline",{time:""}))}${deadlineHtml(deadline)}`:""}</div>`;
}
/* Budget-range line (interface 13): while listed the funded
   top is the maximum sellers bid under; once a bid is
   accepted the headline amount is the agreed price and the
   range it came from stays named so the two never blur. */
function budgetChipHtml(deal){
  if(!deal.isBudgetRange) return "";
  const min=fmtWei(deal.budgetMinWei), max=fmtWei(deal.budgetMaxWei);
  if(deal.state==="LISTED"){
    const book=buildBids(deal);
    return `<div><span class="score-chip">${esc(t("budgetRangeChip",
      {min,max}))}</span> <span class="meta">${esc(t("bidCountChip",
      {n:book.activeCount}))}${book.lowestActiveWei
      ?" · "+esc(t("lowestBid",
        {amount:fmtWei(book.lowestActiveWei)})):""}</span></div>`;
  }
  return `<div class="meta">${esc(t("agreedPrice",
    {amount:fmtWei(deal.amountWei),min,max}))}</div>`;
}
const BID_STATUS_KEYS={active:"bidStatusActive",
  withdrawn:"bidStatusWithdrawn",rejected:"bidStatusRejected",
  accepted:"bidStatusAccepted",
  not_selected:"bidStatusNotSelected",
  listing_closed:"bidStatusListingClosed"};
/* The bid book on a budget-range listing: standing bids
   lowest first with their public pitch notes, the buyer's
   accept / reject buttons per standing bid, and the
   seller's own place / revise / withdraw form. Rendered
   identically on the board, My Deals and the shared card;
   the delegated click handler below runs the flows, so no
   per-render wiring. A deployment that predates interface
   13 keeps the buttons visible but disabled with the
   reason; the accept button additionally gates on
   interface 24, whose accept_bid binds the exact amount
   and revision read (a pre-24 deployment would only
   revert the four-argument call), the reject button on
   interface 25, whose reject_bid declines that exact bid
   and frees its slot, and withdrawing after the listing
   deadline -- still offered while the listing stands
   unrefunded -- on interface 25 as well. */
function bidsHtml(deal){
  if(!deal.isBudgetRange) return "";
  const book=buildBids(deal);
  const live=deal.state==="LISTED"&&!listingExpired(deal);
  if(!live&&!book.total) return "";
  const gated=featureAvailable(interfaceVersion,"budgetRangeBids")===false;
  const acceptGated=featureAvailable(interfaceVersion,
    "boundBidAcceptance")===false;
  const rejectGated=featureAvailable(interfaceVersion,
    "bidRejection")===false;
  const expiredWithdrawGated=featureAvailable(
    interfaceVersion,"expiredBidWithdrawal")===false;
  const gateNote=gated?`<span class="capability-note">${esc(
    capabilityReason("budgetRangeBids",t("placeBid")))}</span>`:"";
  const acceptGateNote=acceptGated
    ?`<span class="capability-note">${esc(
      capabilityReason("boundBidAcceptance",
        t("acceptBid")))}</span>`:"";
  const rejectGateNote=rejectGated
    ?`<span class="capability-note">${esc(
      capabilityReason("bidRejection",
        t("rejectBid")))}</span>`:"";
  const isBuyer=account&&sameAddr(account,deal.buyer);
  const mine=myBid(deal,account);
  const rows=book.bids.map(b=>{
    const status=t(BID_STATUS_KEYS[b.status]||"bidStatusActive");
    const canAccept=live&&isBuyer&&b.status==="active";
    return `<div class="bid-row">
      <span>${addrBtn(b.seller)} <b>${fmtWei(b.amountWei)} GEN</b>
      <span class="meta">${esc(status)}${b.updatedAt
        ?" · "+esc(fmtTs(b.updatedAt)):""}</span></span>
      ${b.note?`<div class="meta">${esc(b.note)}</div>`:""}
      ${canAccept?`<button type="button" class="btn btn-gold btn-sm"
        data-write data-accept-bid="${deal.id}"
        data-bid-seller="${esc(b.seller)}"
        aria-label="${esc(t("acceptBid"))} · ${esc(short(b.seller))}
          · ${fmtWei(b.amountWei)} GEN · ${esc(t("receiptDeal",{id:deal.id}))}"
        ${gated||acceptGated||writeBlocked()?"disabled":""}>${esc(t("acceptBid"))}</button>
      <button type="button" class="btn btn-ghost btn-sm"
        data-write data-reject-bid="${deal.id}"
        data-bid-seller="${esc(b.seller)}"
        aria-label="${esc(t("rejectBid"))} · ${esc(short(b.seller))}
          · ${fmtWei(b.amountWei)} GEN · ${esc(t("receiptDeal",{id:deal.id}))}"
        ${gated||rejectGated||writeBlocked()?"disabled":""}>${esc(t("rejectBid"))}</button>`:""}
    </div>`;
  }).join("");
  const showForm=live&&!isBuyer;
  const iAmAway=!!(account&&myAvailability
    &&myAvailability.unavailable
    &&myAvailability.unavailable_until>nowSec()
    &&sameAddr(myAvailabilityAccount,account));
  const form=showForm?`<div class="bid-form">
      ${mine&&mine.status==="active"
        ?`<div class="meta">${esc(t("yourBid",
            {amount:fmtWei(mine.amountWei)}))}</div>`:""}
      <label><b>${esc(t("bidAmountLabel"))}</b>
        <input class="bid-amount" inputmode="decimal" autocomplete="off"
          placeholder="${esc(t("bidAmountPh",
            {min:fmtWei(deal.budgetMinWei),
             max:fmtWei(deal.budgetMaxWei)}))}"
          value="${mine&&mine.status==="active"
            ?esc(weiToInput(mine.amountWei)):""}"
          aria-label="${esc(t("bidAmountLabel"))} · ${esc(t("receiptDeal",{id:deal.id}))}"></label>
      <label><b>${esc(t("bidNoteLabel"))}</b>
        <input class="bid-note" maxlength="1000" autocomplete="off"
          placeholder="${esc(t("bidNotePh"))}"
          value="${mine?esc(mine.note):""}"
          aria-label="${esc(t("bidNoteLabel"))} · ${esc(t("receiptDeal",{id:deal.id}))}"></label>
      <span class="hint">${esc(t("bidNoteHint"))}</span>
      <div class="card-actions">
        <button type="button" class="btn btn-gold btn-sm" data-write
          data-place-bid="${deal.id}"
          aria-label="${esc(t(mine&&mine.status==="active"
            ?"updateBid":"placeBid"))} · ${esc(t("receiptDeal",{id:deal.id}))}"
          ${gated||iAmAway||writeBlocked()?"disabled":""}>${esc(t(
            mine&&mine.status==="active"?"updateBid":"placeBid"))}</button>
        ${mine&&mine.status==="active"
          ?`<button type="button" class="btn btn-ghost btn-sm" data-write
            data-withdraw-bid="${deal.id}"
            aria-label="${esc(t("withdrawBid"))} · ${esc(t("receiptDeal",{id:deal.id}))}"
            ${gated||writeBlocked()?"disabled":""}>${esc(t("withdrawBid"))}</button>`:""}
      </div>${gateNote}${iAmAway?`<span class="capability-note">${esc(
        t("errYouAway",{time:fmtTs(
          myAvailability.unavailable_until)}))}</span>`:""}</div>`:"";
  /* Past the listing deadline the book can no longer be
     bid on or awarded, but a standing bid still reads
     active until the expiry refund closes it; its seller
     may withdraw it in the meantime (interface 25). */
  const expiredWithdraw=!live&&deal.state==="LISTED"
    &&!isBuyer&&mine&&mine.status==="active"
    ?`<div class="bid-form">
      <div class="meta">${esc(t("yourBid",
        {amount:fmtWei(mine.amountWei)}))}</div>
      <div class="card-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-write
          data-withdraw-bid="${deal.id}"
          aria-label="${esc(t("withdrawBid"))} · ${esc(t("receiptDeal",{id:deal.id}))}"
          ${gated||expiredWithdrawGated||writeBlocked()
            ?"disabled":""}>${esc(t("withdrawBid"))}</button>
      </div>${gateNote}${expiredWithdrawGated
        ?`<span class="capability-note">${esc(
          capabilityReason("expiredBidWithdrawal",
            t("withdrawBid")))}</span>`:""}</div>`:"";
  return `<div class="bids"><h4>${esc(t("bidsTitle"))}</h4>
    ${rows||`<div class="meta">${esc(t("bidsEmpty"))}</div>`}
    ${isBuyer&&live?acceptGateNote+rejectGateNote:""}${form}${expiredWithdraw}</div>`;
}
/* Category tags (interface 17): the buyer's public labels
   as filter chips on every card, plus the buyer's own
   editor while the deal is live. A chip click filters the
   board by that exact tag. A deployment predating
   interface 17 keeps the editor visible but disabled with
   the reason, like the bid form. From interface 26 the
   classification freezes once a delivery has been
   submitted, so the editor disables then too -- but only
   where the deployment freezes it: on an older deployment
   the buyer may still retag after delivery, and an
   unknown probe assumes the current source. */
function tagsHtml(deal){
  const tags=normDealTags(deal.tags);
  const chips=tags.map(tag=>`<button type="button"
      class="tag-chip" data-tag-filter="${esc(tag)}"
      aria-label="${esc(t("tagsFilterAria",{tag}))}">${esc(tag)}</button>`
    ).join("");
  const isBuyer=account&&sameAddr(account,deal.buyer);
  const live=!TERMINAL_STATES.includes(deal.state);
  if(!tags.length&&!(isBuyer&&live)) return "";
  const gated=featureAvailable(interfaceVersion,"dealTags")===false;
  const frozen=dealTagsFrozen(deal)
    &&featureAvailable(interfaceVersion,
      "tagFreezeAfterDelivery")!==false;
  const form=isBuyer&&live?`<div class="tags-form">
      <label><b>${esc(t("tagsEditLabel"))}</b>
        <input class="tags-input" autocomplete="off"
          placeholder="${esc(t("tagsEditPh"))}"
          value="${esc(tags.join(", "))}"
          aria-label="${esc(t("tagsEditLabel"))} · ${esc(t("receiptDeal",{id:deal.id}))}"
          ${frozen?"disabled":""}></label>
      <span class="hint">${esc(t(frozen
        ?"tagsFrozenHint":"tagsHint"))}</span>
      <div class="card-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-write
          data-set-tags="${deal.id}"
          aria-label="${esc(t("tagsSave"))} · ${esc(t("receiptDeal",{id:deal.id}))}"
          ${gated||frozen||writeBlocked()?"disabled":""}>${esc(t("tagsSave"))}</button>
      </div>${gated?`<span class="capability-note">${esc(
        capabilityReason("dealTags",t("tagsSave")))}</span>`:""}</div>`:"";
  return `<div class="deal-tags">${chips?`<div class="tag-row">${chips}</div>`:""}${form}</div>`;
}
async function setTagsFlow(id,card){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  const input=card?card.querySelector(".tags-input"):null;
  const parsed=parseDealTagInput(input?input.value:"");
  if(parsed.error){
    toast(t(parsed.error==="tooMany"?"tagsErrTooMany"
      :parsed.error==="duplicate"?"tagsErrDuplicate"
      :"tagsErrFormat"),true);
    if(input) input.focus();
    return;
  }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    if(!account&&!(await connect())) return;
    if(!sameAddr(account,deal.buyer)
        ||TERMINAL_STATES.includes(deal.state)
        ||(dealTagsFrozen(deal)
          &&featureAvailable(interfaceVersion,
            "tagFreezeAfterDelivery")!==false)){
      toast(t("errStateChanged"),true); return;
    }
    if(JSON.stringify(normDealTags(deal.tags))
        ===JSON.stringify(parsed.tags)){
      toast(t("tagsErrSame"),true); return;
    }
    const ok=await openModal({
      title:t("modalTagsTitle"),desc:t("modalTagsDesc"),
      irreversible:true,
      summary:[
        {k:t("sumTags"),v:parsed.tags.length
          ?parsed.tags.join(", "):t("tagsNone"),cls:"wrap"},
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        {k:t("sumBuyer"),v:account,cls:"mono"},
      ],
      okText:t("tagsSave"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    if(!sameAddr(account,fresh.buyer)
        ||TERMINAL_STATES.includes(fresh.state)
        ||(dealTagsFrozen(fresh)
          &&featureAvailable(interfaceVersion,
            "tagFreezeAfterDelivery")!==false)
        ||JSON.stringify(normDealTags(fresh.tags))
          ===JSON.stringify(parsed.tags)){
      toast(t("errStateChanged"),true); return;
    }
    const res=await send("set_deal_tags",
      [BigInt(id),JSON.stringify(parsed.tags)],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptTagsSet",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal"
        :(!after?"receiptReadbackFail":null),
      rows:[{k:"sumTags",v:after&&normDealTags(after.tags).length
        ?normDealTags(after.tags).join(", "):t("tagsNone")}]});
  }catch(e){
    reportActionError(e,()=>setTagsFlow(id,card),"set_deal_tags");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
function dealCardHead(deal){
  /* Once anything has paid out (a partial release, a closed
     milestone), the headline total alone no longer says what
     is still at stake: name the still-locked remainder and
     the paid-out part under it. A fully locked deal needs no
     second line -- the total is the locked amount. */
  const paidOut=deal.paidOutAmountWei||"0";
  return `<div class="deal-top"><h3>${esc(deal.title||"—")} <span class="id">#${deal.id}</span></h3>${stateBadge(deal.state)}</div>
    <div class="amount">${fmtWei(deal.amountWei)} <small>GEN</small></div>${
    paidOut!=="0"?`<div class="meta">${esc(t("lockedPaidLine",
      {locked:fmtWei(deal.lockedAmountWei||"0"),
       paid:fmtWei(paidOut)}))}</div>`:""}`;
}
/* An address that jumps to that seller profile. Zero/invalid addresses
   stay plain text — there is no profile to show for them. */
function addrBtn(addr){
  if(!isAddr(addr)||isZero(addr)) return `<span class="mono">${esc(short(addr))}</span>`;
  return `<button type="button" class="link-addr" data-profile-addr="${esc(addr)}"
    title="${esc(t("viewProfile",{addr}))}" aria-label="${esc(t("viewProfile",{addr}))}">${esc(short(addr))}</button>`;
}
function shareBtn(deal){
  return `<button type="button" class="btn btn-ghost btn-sm share-btn" data-copy-deal="${deal.id}"
    aria-label="${esc(t("shareLink"))} · ${esc(t("receiptDeal",{id:deal.id}))}">${esc(t("shareLink"))}</button>`;
}
/* Repeat deal / re-post: prefill the create form from this
   deal's terms (buildDealTemplate). No wallet, no signing --
   the button only fills the form for review. The buyer who
   hired this seller sees "Hire again"; everyone else reuses
   the terms as their own new deal. */
function repeatBtn(deal){
  const hireAgain=account&&sameAddr(account,deal.buyer)
    &&deal.sellerAssigned&&!isZero(deal.seller);
  const label=t(hireAgain?"hireAgain":"reuseTerms");
  return `<button type="button" class="btn btn-ghost btn-sm" data-repeat-deal="${deal.id}"
    aria-label="${esc(label)} · ${esc(t("receiptDeal",{id:deal.id}))}">${esc(label)}</button>`;
}
/* Audit trail export: this deal's whole activity record,
   oldest first, as a CSV or JSON download. No wallet, no
   signing -- a read-only export of the public log. */
function auditBtns(deal){
  return ["csv","json"].map(format=>
    `<button type="button" class="btn btn-ghost btn-sm" data-audit-deal="${deal.id}" data-audit-format="${format}"
      aria-label="${esc(t(format==="csv"?"auditCsvAria":"auditJsonAria"))} · ${esc(t("receiptDeal",{id:deal.id}))}">${esc(t(format==="csv"?"auditCsv":"auditJson"))}</button>`).join("");
}
let auditExporting=false;
async function exportDealAuditLog(id,format){
  if(auditExporting) return;
  auditExporting=true;
  toast(t("auditPreparing"));
  try{
    let audit=null;
    /* Interface 11 pages the deal's own trail off the
       maintained index; total proves completeness. An
       unknown capability still tries, and a failed read
       there falls back to scoping the global log. */
    if(featureAvailable(interfaceVersion,"dealAuditLog")!==false){
      try{
        const entries=[];
        let total=null, offset=0;
        for(let page=0;page<100;page++){
          const res=await read("get_deal_activity",
            [BigInt(id),BigInt(offset),BigInt(100)]);
          if(!res||typeof res!=="object"||!Array.isArray(res.entries))
            throw new Error("get_deal_activity shape");
          total=num(res.total,0);
          entries.push(...res.entries);
          offset+=res.entries.length;
          if(offset>=total||!res.entries.length) break;
        }
        audit=buildAuditLog(entries,id,
          total!==null&&entries.length>=total);
      }catch(e){
        if(featureAvailable(interfaceVersion,"dealAuditLog")===true)
          throw e;
        console.warn("get_deal_activity",e);
      }
    }
    if(!audit){
      /* Older deployment: walk the global log newest-first
         and scope it to the deal. A short page proves the
         walk covered the whole log; hitting the page cap
         flags the file incomplete instead of truncating
         silently. */
      const all=[];
      let complete=false;
      for(let page=0;page<100;page++){
        const batch=asList(await read("get_activity_page",
          [BigInt(page*100),BigInt(100)]));
        all.push(...batch);
        if(batch.length<100){ complete=true; break; }
      }
      audit=buildAuditLog(all,id,complete);
    }
    const date=new Date().toISOString().slice(0,10);
    const name="agent-escrow-deal-"+id+"-audit-log-"+date+"."+format;
    const body=format==="csv"
      ?auditLogCsv(audit)
      :JSON.stringify({...audit,contract:CONTRACT,
          chain_id:CHAIN_ID,exported_at:new Date().toISOString()},
        null,2)+"\n";
    const blob=new Blob([body],{type:format==="csv"
      ?"text/csv;charset=utf-8":"application/json;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url; link.download=name;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    toast(t(audit.complete?"auditDone":"auditPartial",
      {n:audit.total}),!audit.complete);
  }catch(e){
    console.warn("audit log export",e);
    toast(t("auditFailed"),true);
  }finally{
    auditExporting=false;
  }
}
async function copyText(text){
  try{ await navigator.clipboard.writeText(text); return true; }
  catch(e){
    const ta=document.createElement("textarea");
    ta.value=text; ta.style.position="fixed"; ta.style.opacity="0";
    document.body.appendChild(ta); ta.select();
    let ok=false; try{ ok=document.execCommand("copy"); }catch(_){}
    ta.remove(); return ok;
  }
}
function dealShareUrl(id){
  return location.origin+location.pathname+"#deal="+id;
}
/* Highlight the deep-linked deal wherever a card for it is rendered. */
function markSharedCards(){
  document.querySelectorAll("[data-deal-id]").forEach(el=>{
    el.classList.toggle("shared-hit",sharedId!==null&&Number(el.dataset.dealId)===sharedId);
  });
}
/* Profile jumps and share copies are delegated once, so every render
   (board, mine, settled, history, spotlight) gets them for free. */
document.addEventListener("click",async e=>{
  const expand=e.target.closest("[data-expand-criteria]");
  if(expand){
    /* Full criteria open in a dialog; the card itself never
       grows. Clicking the backdrop (or Esc / Close) dismisses. */
    const full=expand.dataset.expandCriteria||"";
    openModal({title:t("criteriaWord"),signer:false,okText:t("close"),
      summary:[{v:full,cls:"wrap criteria-full"}]});
    return;
  }
  const openDeal=e.target.closest("[data-open-deal]");
  if(openDeal){
    const id=Number(openDeal.dataset.openDeal);
    try{ history.replaceState(null,"","#deal="+id); }catch(_){}
    loadShared(id,true);
    return;
  }
  const copyHash=e.target.closest("[data-copy-hash]");
  if(copyHash){
    const ok=await copyText(copyHash.dataset.copyHash);
    toast(ok?t("copied"):copyHash.dataset.copyHash,!ok);
    return;
  }
  const copyAddr=e.target.closest("[data-copy-addr]");
  if(copyAddr){
    const ok=await copyText(copyAddr.dataset.copyAddr);
    toast(ok?t("addressCopied"):copyAddr.dataset.copyAddr,!ok);
    return;
  }
  const placeBidBtn=e.target.closest("[data-place-bid]");
  if(placeBidBtn){
    placeBidFlow(Number(placeBidBtn.dataset.placeBid),
      placeBidBtn.closest(".deal"));
    return;
  }
  const withdrawBidBtn=e.target.closest("[data-withdraw-bid]");
  if(withdrawBidBtn){
    withdrawBidFlow(Number(withdrawBidBtn.dataset.withdrawBid));
    return;
  }
  const acceptBidBtn=e.target.closest("[data-accept-bid]");
  if(acceptBidBtn){
    acceptBidFlow(Number(acceptBidBtn.dataset.acceptBid),
      acceptBidBtn.dataset.bidSeller);
    return;
  }
  const rejectBidBtn=e.target.closest("[data-reject-bid]");
  if(rejectBidBtn){
    rejectBidFlow(Number(rejectBidBtn.dataset.rejectBid),
      rejectBidBtn.dataset.bidSeller);
    return;
  }
  const tagChip=e.target.closest("[data-tag-filter]");
  if(tagChip){
    boardTag=tagChip.dataset.tagFilter;
    const bt=$("boardTag"); if(bt) bt.value=boardTag;
    renderBoard(); syncFilterQuery(true);
    const board=$("board");
    if(board) board.scrollIntoView({behavior:"smooth"});
    return;
  }
  const setTagsBtn=e.target.closest("[data-set-tags]");
  if(setTagsBtn){
    setTagsFlow(Number(setTagsBtn.dataset.setTags),
      setTagsBtn.closest(".deal"));
    return;
  }
  const repeat=e.target.closest("[data-repeat-deal]");
  if(repeat){ applyDealTemplate(Number(repeat.dataset.repeatDeal)); return; }
  const audit=e.target.closest("[data-audit-deal]");
  if(audit){
    exportDealAuditLog(Number(audit.dataset.auditDeal),
      audit.dataset.auditFormat==="csv"?"csv":"json");
    return;
  }
  const prof=e.target.closest("[data-profile-addr]");
  if(prof){ goSeller(prof.dataset.profileAddr); return; }
  const copy=e.target.closest("[data-copy-deal]");
  if(copy){
    const id=Number(copy.dataset.copyDeal);
    const url=dealShareUrl(id);
    /* make the address bar itself shareable, without scrolling away */
    try{ history.replaceState(null,"","#deal="+id); }catch(_){}
    sharedId=id; markSharedCards();
    const ok=await copyText(url);
    toast(ok?t("shareCopied"):url,!ok);
  }
});

/* ================= claimable (pull payments) ================= */
async function loadClaimable(){
  /* Probed deployment without the claimable fallback: do not
     send a read that can only reject; no bar, no error. */
  if(featureAvailable(interfaceVersion,"claimable")===false){
    claimableWei=null; renderClaimable(); return true;
  }
  const acct=account;
  if(!acct){ claimableWei=null; claimableAccount=null;
    renderClaimable(); return true; }
  if(claimableLoadingFor&&sameAddr(claimableLoadingFor,acct)) return true;
  claimableLoadingFor=acct;
  const seq=nextLoadSeq("claimable");
  try{
    const raw=await read("get_claimable",[acct]);
    if(seq!==loadSeq.claimable||account!==acct) return true;
    claimableWei=weiString(raw);
    claimableAccount=acct;
  }catch(e){
    /* Older deployment without get_claimable: no bar, no error
       banner -- the rest of the page works without it. */
    console.warn("get_claimable",e);
    if(seq===loadSeq.claimable&&account===acct){
      claimableWei=null; claimableAccount=acct;
    }
  }finally{
    if(claimableLoadingFor===acct) claimableLoadingFor=null;
    renderClaimable();
  }
  return true;
}
let lastClaimableHtml=null;
function renderClaimable(){
  const el=$("claimableBar"); if(!el) return;
  const show=featureAvailable(interfaceVersion,"claimable")!==false
    &&!!account&&claimableAccount
    &&sameAddr(account,claimableAccount)
    &&claimableWei!==null&&BigInt(claimableWei)>0n;
  if(!show){ el.hidden=true; el.innerHTML=""; lastClaimableHtml=null; return; }
  const amt=fmtWei(claimableWei);
  const html=`<div class="cb-msg"><b>${esc(t("claimableTitle"))}</b>
      <span>${esc(t("claimableBody",{amt}))}</span></div>
    <button type="button" class="btn btn-gold btn-sm" data-write
      id="claimableWithdraw"
      aria-label="${esc(t("actWithdrawPayments",{amt}))}"
      ${writeBlocked()?"disabled":""}>${esc(t("actWithdrawPayments",{amt}))}</button>`;
  el.hidden=false;
  if(html===lastClaimableHtml) return;
  lastClaimableHtml=html;
  el.innerHTML=html;
  $("claimableWithdraw").addEventListener("click",withdrawClaimable);
}
async function withdrawClaimable(){
  if(featureAvailable(interfaceVersion,"withdrawPayments")===false){
    toast(capabilityReason("withdrawPayments",
      t("methodWithdrawPayments")),true); return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const payee=account;
    /* Re-read right before the dialog: the amount shown must be
       the amount the contract will pay, not a stale bar. */
    await loadClaimable();
    if(!sameAddr(account,payee)) return;
    const amount=claimableWei;
    if(amount===null||BigInt(amount)<=0n){
      toast(t("errNoClaimable"),true); return;
    }
    const ok=await openModal({irreversible:true,
      title:t("modalWithdrawPaymentsTitle"),
      desc:t("modalWithdrawPaymentsDesc"),
      summary:[genRow(t("sumClaimable"),amount,"big"),
        {k:t("sumPayee"),v:payee,cls:"mono"}],
      okText:t("actWithdrawPayments",{amt:fmtWei(amount)})});
    if(!ok) return;
    await loadClaimable();
    if(!sameAddr(account,payee)||claimableWei!==amount)
      throw new Error(t("errClaimableChanged"));
    const res=await send("withdraw_payments",[payee],0n,
      {quiet:true,expectedAccount:ok._account});
    await loadClaimable();
    showReceipt({titleKey:"receiptPaymentWithdrawn",dealId:null,
      hash:res.hash,warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumClaimable",v:fmtWei(amount)+" GEN"},
        {k:"sumPayee",v:payee}]});
  }catch(e){
    if(e&&(e.broadcast||e.possiblyBroadcast)){
      reportActionError(e,null,"withdraw_payments");
    }else{
      const raw=rawErrorText(e);
      const parts=/withdraw_payments|unknown (method|function)|no such (method|function)|method not found|function not found/i.test(raw)
        ?{key:"errOldDeployment",vars:{method:"withdraw_payments"}}
        :friendlyErrorParts(e,"withdraw_payments");
      const msg=parts.key?t(parts.key,parts.vars):parts.text;
      toast(msg,true);
      showErrorBanner(msg,()=>withdrawClaimable(),"action",
        bannerOpts(parts));
    }
  }finally{
    endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache();
  }
}

/* ================= hero stats ================= */
function renderStats(){
  const s=cache.stats;
  if(loadErr.stats&&!s){
    setBusy("heroStats",false);
    if(setSectionHtml($("heroStats"),`<div class="stats-err">${esc(t("statsLoadFail"))}
      <button type="button" class="btn btn-ghost btn-sm" id="statsRetry">${esc(t("retry"))}</button></div>`))
      $("statsRetry").addEventListener("click",e=>{
        setBusyDisabled(e.currentTarget,true); e.currentTarget.textContent=t("loading");
        loadStats();
      });
    return;
  }
  const cell=(val,lbl)=>`<div class="stat"><div class="num">${val}</div><div class="lbl">${esc(lbl)}</div></div>`;
  setBusy("heroStats",!s);
  if(!s){
    setSectionHtml($("heroStats"),[t("statDeals"),t("statLocked"),t("statOpen"),t("statSettled")]
      .map(l=>`<div class="stat"><div class="skel-line"></div><div class="lbl">${esc(l)}</div></div>`).join(""));
    return;
  }
  setSectionHtml($("heroStats"),
    cell(esc(fmtCount(s.deals)),t("statDeals"))+
    cell(s.lockedKnown?`${esc(fmtWei(s.lockedWei))} <small>GEN</small>`:"—",t("statLocked"))+
    cell(esc(fmtCount(s.open)),t("statOpen"))+
    cell(esc(fmtCount(s.settled)),t("statSettled")));
}
async function loadStats(){
  /* Per-field freshness: a partial success (get_stats down but
     get_deal_count up, or a stats object missing some counters)
     merges field by field over the last good numbers instead of
     overwriting them with dashes and zeroes. Only a field this
     read actually reported replaces the old value. */
  const fresh={};   // field -> value, only for fields actually read
  let got=false, sawAbort=false, sawRealError=false;
  try{
    const st=await read("get_stats");
    if(st&&typeof st==="object"){
      got=true;
      const deals=pick(st,["total_deals","deal_count","deals","count"],null);
      if(deals!==null) fresh.deals=deals;
      const lockedRaw=pick(st,["total_locked_wei","total_locked","locked_wei","locked"],null);
      if(lockedRaw!==null) fresh.lockedWei=String(lockedRaw);
      const claimableRaw=pick(st,["total_claimable_wei"],null);
      if(claimableRaw!==null) fresh.claimableWei=String(claimableRaw);
      /* Capability probe: absent field = older deployment
         (0); a malformed field answers null and keeps the
         last known version rather than guessing. */
      fresh.interfaceVersion=interfaceVersionFromStats(st);
      /* "Open jobs" means listed and waiting for a worker: listed_count.
       open_count also covers in-progress/delivered/disputed deals. */
      const open=pick(st,["listed_count","listed_deals","listed","open_deals"],null);
      if(open!==null) fresh.open=open;
      const both=pick(st,["completed_deals","completed","finished_deals"],null);
      const relRaw=pick(st,["released_deals","released"],null);
      const setRaw=pick(st,["settled_deals","settled","settled_count"],null);
      if(both!==null) fresh.settled=both;
      else if(relRaw!==null||setRaw!==null)
        fresh.settled=num(relRaw??0)+num(setRaw??0);
    }
  }catch(e){ if(isAbortLikeError(e)) sawAbort=true; else sawRealError=true;
    console.warn("get_stats",e); }
  if(!got||fresh.deals===undefined){
    try{ fresh.deals=String(await read("get_deal_count")); }
    catch(e){ if(isAbortLikeError(e)) sawAbort=true; else sawRealError=true;
      console.warn("get_deal_count",e); }
  }
  if(fresh.lockedWei===undefined){
    try{ fresh.lockedWei=String(await read("get_total_locked")); }
    catch(e){ if(isAbortLikeError(e)) sawAbort=true; else sawRealError=true;
      console.warn("get_total_locked",e); }
  }
  /* The probe answer alone is not a stats success: a payload
     carrying only interface_version must not clear the load
     error or replace the hero numbers with dashes. */
  const any=Object.keys(fresh)
    .some(k=>k!=="interfaceVersion");
  if(any){
    const prev=cache.stats||{deals:"—",lockedWei:"0",lockedKnown:false,
      open:"—",settled:"—"};
    cache.stats={
      deals:fresh.deals!==undefined?fresh.deals:prev.deals,
      lockedWei:fresh.lockedWei!==undefined?fresh.lockedWei:prev.lockedWei,
      lockedKnown:fresh.lockedWei!==undefined?true:prev.lockedKnown,
      claimableWei:fresh.claimableWei!==undefined
        ?fresh.claimableWei:(prev.claimableWei||null),
      interfaceVersion:fresh.interfaceVersion!==undefined
        &&fresh.interfaceVersion!==null
        ?fresh.interfaceVersion:(prev.interfaceVersion??null),
      open:fresh.open!==undefined?fresh.open:prev.open,
      settled:fresh.settled!==undefined?fresh.settled:prev.settled,
    };
    loadErr.stats=false;
  }else if(sawAbort&&!sawRealError){
    /* Every read was aborted by concurrent view switching
       (AbortError / status 0): keep the last state untouched and
       report success so no load-failure banner appears. */
    renderStats();
    return true;
  }else{
    /* Total failure: keep the last good numbers, marked failing so
       a recovering section elsewhere does not clear the banner;
       with nothing cached the hero shows its error + retry. */
    loadErr.stats=true;
  }
  /* A changed probe answer re-renders every section: gated
     buttons disable (or come back) with their reasons, the
     claimable bar follows, and the version banner updates --
     including when the board/mine reads landed before this
     stats read in the parallel startup load. */
  if(fresh.interfaceVersion!==undefined
      &&fresh.interfaceVersion!==null
      &&fresh.interfaceVersion!==interfaceVersion){
    interfaceVersion=fresh.interfaceVersion;
    renderAllFromCache();
  }else renderStats();
  return any;
}

/* ---- dialog / receipt money rows ---- */
const genRow=(k,wei,cls="")=>({k,v:fmtWei(wei)+" GEN",cls});
/* Every milestone, one by one: title + amount, then its full
   criteria in a scrollable row — never truncated, so the signer
   sees the exact terms each stage will be judged against. A
   single-milestone deal is already covered by the title, amount,
   and deal-criteria rows its dialogs carry. */
function milestoneRows(deal,note){
  if(!deal||!Array.isArray(deal.milestones)||deal.milestones.length<2) return [];
  return deal.milestones.flatMap(m=>[
    {k:t("sumMilestoneRow",{n:m.index+1,state:msStateLabel(m)}),
     v:(m.title?m.title+" · ":"")+fmtWei(m.amountWei)+" GEN"+(note?note(m):""),
     cls:"sub wrap ms-head"},
    ...(m.criteria
      ?[{k:t("sumMilestoneCriteria",{n:m.index+1}),v:m.criteria,
         cls:"sub wrap criteria-full"}]
      :[]),
  ]);
}
function refundRows(deal,fromIndex=0){
  const refund=refundableWei(deal,fromIndex);
  let paid=0n;
  for(const m of deal.milestones){
    const split=closedSplit(m);
    if(split) paid+=BigInt(split.sellerWei)+BigInt(split.buyerWei);
  }
  return [
    genRow(t("sumRefundActual"),refund,"big"),
    ...(paid>0n?[genRow(t("sumAlreadyPaid"),paid)]:[]),
    ...milestoneRows(deal,m=>
      (m.index>=fromIndex&&(m.state==="OPEN"||m.state==="PENDING"))
        ?" → "+t("sumBuyerRefund"):""),
  ];
}
function splitRows(amountWei,percent){
  const sp=splitWei(amountWei,percent);
  return [genRow(t("sumSellerReceives")+" ("+sp.percent+"%)",sp.sellerWei,"big"),
          genRow(t("sumBuyerRefund"),sp.buyerWei)];
}
function windowRows(deal,fromAccept=false){
  const rows=[];
  if(deal.deliveryWindow) rows.push({k:t("sumDeliveryWindow"),
    v:t(fromAccept?"windowFromAccept":"windowFromStart",
      {d:windowText(deal.deliveryWindow),time:fmtTs(nowSec()+deal.deliveryWindow)})});
  if(deal.reviewWindow) rows.push({k:t("sumReviewWindow"),
    v:t("windowFromDelivery",{d:windowText(deal.reviewWindow)})});
  rows.push({k:t("sumJudgeWindowFixed"),v:windowText(604800)});
  return rows;
}

/* ================= open board (search / filter / sort) =================
   The board loads the latest deals in every state so search and the
   state filter have something to work on; it defaults to LISTED, so
   the first view is still "jobs waiting for a worker". */
function fillBoardFilters(){
  const stateSel=$("boardState"), sortSel=$("boardSort");
  if(!stateSel||!sortSel) return;
  stateSel.innerHTML=`<option value="ALL">${esc(t("filterAllStates"))}</option>`+
    BOARD_STATES.map(s=>`<option value="${s}">${esc(stateLabel(s))}</option>`).join("");
  stateSel.value=boardState;
  sortSel.innerHTML=[["newest","sortNewest"],["endingSoon","sortEndingSoon"],["amountDesc","sortAmountDesc"],
    ["amountAsc","sortAmountAsc"],["oldest","sortOldest"]]
    .map(([v,k])=>`<option value="${v}">${esc(t(k))}</option>`).join("");
  sortSel.value=boardSort;
}
function boardVisible(){
  const minWei=parseGenOrZero(boardMinGen)||0n;
  const maxWei=parseGenOrZero(boardMaxGen)||0n;
  let list=(cache.board||[]).filter(d=>
    (boardState==="ALL"||d.state===boardState)
    &&dealHasTag(d,boardTag)
    &&dealMatchesAmount(d,minWei,maxWei)
    &&dealMatchesQuery(d,boardQuery));
  const wei=d=>{ try{return BigInt(d.amountWei);}catch(e){return 0n;} };
  list=[...list].sort((a,b)=>{
    if(boardSort==="amountDesc") return wei(a)===wei(b)?b.id-a.id:(wei(a)>wei(b)?-1:1);
    if(boardSort==="amountAsc") return wei(a)===wei(b)?b.id-a.id:(wei(a)<wei(b)?-1:1);
    if(boardSort==="endingSoon"){
      const end=d=>dealSortDeadline(d);
      return end(a)===end(b)?b.id-a.id:end(a)-end(b);
    }
    if(boardSort==="oldest") return a.id-b.id;
    return b.id-a.id;
  });
  return list;
}
function boardHasMoreForState(){
  return boardState==="LISTED"?openHasMore:boardHasMore;
}
function updateBoardMore(){
  const more=$("boardMore"); if(!more) return;
  const hadFocus=document.activeElement===more;
  more.hidden=!boardHasMoreForState()||cache.board===null||!!loadErr.board;
  if(more.hidden&&hadFocus) $("board").focus({preventScroll:true});
  setBusyDisabled(more,boardLoadingMore);
  more.textContent=boardLoadingMore?t("loading")
    :t(boardQuery.trim()?"boardLoadMoreSearch":"loadMoreDeals");
}
/* Search and the state filter run over the deals already loaded —
   never the whole contract. The scope line says exactly how many
   deals were searched and, while older pages remain unloaded,
   offers to load them and keep searching instead of letting a
   partial result read as the full picture. */
function boardSearchedCount(){
  return (cache.board||[])
    .filter(d=>boardState==="ALL"||d.state===boardState).length;
}
function boardScopeIncomplete(){
  return boardHasMoreForState()||boardDegraded;
}
let lastBoardScopeHtml=null;
function renderBoardScope(filtering){
  const el=$("boardScope"); if(!el) return;
  if(!filtering||cache.board===null||loadErr.board){
    el.hidden=true; lastBoardScopeHtml=null; return;
  }
  const incomplete=boardScopeIncomplete();
  /* Load-older only helps while older pages exist. When the board
     is incomplete purely because it degraded (no older page to
     load), that button would be dead — offer Refresh instead. */
  const scopeBtn=!incomplete?""
    :boardHasMoreForState()
      ?`<button type="button" class="btn btn-ghost btn-sm" data-board-scope-more ${boardLoadingMore?"disabled":""}>${esc(t(boardLoadingMore?"loading":"boardLoadMoreSearch"))}</button>`
      :`<button type="button" class="btn btn-ghost btn-sm" data-board-scope-refresh ${refreshingSections.has("board")?"disabled":""}>${esc(t(refreshingSections.has("board")?"loading":"refresh"))}</button>`;
  const html=`<span>${esc(t(incomplete
      ?"boardScopePartial":"boardScopeComplete",
      {searched:boardSearchedCount()}))}</span>${scopeBtn}`;
  el.hidden=false;
  el.classList.toggle("partial",incomplete);
  if(html===lastBoardScopeHtml) return;
  lastBoardScopeHtml=html;
  const hadFocus=el.contains(document.activeElement);
  el.innerHTML=html;
  const more=el.querySelector("[data-board-scope-more]");
  if(more){
    more.addEventListener("click",loadMoreBoard);
    if(hadFocus&&!more.disabled) more.focus({preventScroll:true});
  }
  const scopeRefresh=el.querySelector("[data-board-scope-refresh]");
  if(scopeRefresh){
    scopeRefresh.addEventListener("click",
      ()=>refreshSection("board",$("boardRefresh")));
    if(hadFocus&&!scopeRefresh.disabled)
      scopeRefresh.focus({preventScroll:true});
  }
}
function renderBoard(){
  const el=$("boardList"), countEl=$("boardCount");
  updateBoardMore();
  setBusy("boardList",cache.board===null||refreshingSections.has("board")||boardLoadingMore);
  const clearQ=$("boardClearQuery");
  if(clearQ) clearQ.hidden=!($("boardQuery")?$("boardQuery").value:boardQuery);
  renderSavedSearches();
  const filtering=!!boardQuery.trim()||boardState!=="LISTED"
    ||!!boardTag||!!boardMinGen.trim()||!!boardMaxGen.trim();
  if(cache.board===null){
    renderBoardScope(false);
    setSectionHtml(el,skeletonCards(3)); setLiveText(countEl,""); return;
  }
  if(loadErr.board){
    renderBoardScope(false);
    if(setSectionHtml(el,errorState("board"))) wireRetry(el);
    setLiveText(countEl,""); return;
  }
  renderBoardScope(filtering);
  const visible=boardVisible();
  setLiveText(countEl,t("boardCount",
    {shown:visible.length,total:cache.board.length}));
  const degradedHtml=boardDegraded
    ?`<div class="degraded-note">${esc(t("boardDegraded"))}
      <button type="button" class="btn btn-ghost btn-sm" data-board-refresh ${refreshingSections.has("board")?"disabled":""}>${esc(t(refreshingSections.has("board")?"loading":"refresh"))}</button></div>`:"";
  if(!visible.length){
    const incomplete=boardScopeIncomplete();
    const changed=setSectionHtml(el,degradedHtml+(filtering
      ?`<div class="empty" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(t("boardNoMatchTitle"))}</span>${esc(t(incomplete?"boardNoMatchMore":"boardNoMatch",{searched:boardSearchedCount()}))}
        <br>${incomplete&&boardHasMoreForState()?`<button type="button" class="btn btn-gold btn-sm" id="boardNoMatchMore" ${boardLoadingMore?"disabled":""}>${esc(t(boardLoadingMore?"loading":"boardLoadMoreSearch"))}</button> `
          :incomplete?`<button type="button" class="btn btn-gold btn-sm" id="boardNoMatchRefresh" ${refreshingSections.has("board")?"disabled":""}>${esc(t(refreshingSections.has("board")?"loading":"refresh"))}</button> `:""}<button type="button" class="btn btn-ghost btn-sm" id="boardClear">${esc(t("clearFilters"))}</button></div>`
      :emptyState(t("boardEmptyTitle"),t("boardEmpty"),"#create",t("boardEmptyCta"))));
    if(changed){
      wireRetry(el);
      const clear=$("boardClear");
      if(clear) clear.addEventListener("click",clearBoardFilters);
      const more=$("boardNoMatchMore");
      if(more) more.addEventListener("click",loadMoreBoard);
      const noMatchRefresh=$("boardNoMatchRefresh");
      if(noMatchRefresh) noMatchRefresh.addEventListener("click",
        ()=>refreshSection("board",$("boardRefresh")));
    }
    return;
  }
  const boardChanged=setSectionHtml(el,degradedHtml+visible.map(d=>{
    const mine=account&&sameAddr(account,d.buyer);
    const listed=d.state==="LISTED";
    return `<article class="deal" data-deal-id="${d.id}">${dealCardHead(d)}
      <div class="meta">${esc(t("buyerLabel"))} ${addrBtn(d.buyer)}
        ${!isZero(d.seller)?`→ ${esc(t("sellerWord"))} ${addrBtn(d.seller)}`:""}
        · ${esc(t("milestonesWord",{n:d.milestones.length}))}</div>
      ${deadlineMeta(d)}
      ${minScoreChip(d)}
      ${budgetChipHtml(d)}
      ${tagsHtml(d)}
      ${listed&&!listingExpired(d)?`<div><span class="funded-chip">✓ ${esc(t("escrowFunded"))}</span></div>`:""}
      ${criteriaHtml(d)}
      ${bidsHtml(d)}
      ${d.milestones.length>1?`<div class="meta">${d.milestones.map((m,i)=>
        `${i+1}. ${esc(m.title||t("milestoneN",{n:i+1}))} — ${fmtWei(m.amountWei)} GEN · ${esc(stateLabel(m.state))}`).join("<br>")}</div>`:""}
      ${progressHtml(d)}
      <div class="foot"><div class="card-actions">
        ${acceptExpired(d)?`<button type="button" class="btn btn-gold" data-write data-board-act="expireSellerAccept" data-id="${d.id}" aria-label="${esc(t("actExpireSellerAccept"))} · ${esc(t("receiptDeal",{id:d.id}))}" ${writeBlocked()?"disabled":""}>
          ${esc(t("actExpireSellerAccept"))}</button>`
        :pauseExpired(d)?`<button type="button" class="btn btn-gold" data-write data-board-act="expirePause" data-id="${d.id}" aria-label="${esc(t("actExpirePause"))} · ${esc(t("receiptDeal",{id:d.id}))}" ${writeBlocked()?"disabled":""}>
          ${esc(t("actExpirePause"))}</button>`
        :listed&&listingExpired(d)?`<button type="button" class="btn btn-ghost" data-write data-expire="${d.id}" aria-label="${esc(t("actExpireListing"))} · ${esc(t("receiptDeal",{id:d.id}))}" ${writeBlocked()?"disabled":""}>
          ${esc(t("actExpireListing"))}</button>`
        :listed&&d.isBudgetRange?(mine?`<button type="button" class="btn btn-ghost" disabled>
          ${esc(t("yourListing"))}</button>`:"")
        :listed?`<button type="button" class="btn ${mine?"btn-ghost":"btn-gold"}" data-write data-accept="${d.id}" aria-label="${esc(mine?t("yourListing"):t("acceptJob"))} · ${esc(t("receiptDeal",{id:d.id}))}" ${mine||writeBlocked()?"disabled":""}>
          ${esc(mine?t("yourListing"):t("acceptJob"))}</button>`:""}
        ${shareBtn(d)}${repeatBtn(d)}${auditBtns(d)}
      </div></div></article>`;
  }).join(""));
  if(boardChanged){
    el.querySelectorAll("[data-accept]").forEach(b=>b.addEventListener("click",()=>acceptJob(Number(b.dataset.accept))));
    el.querySelectorAll("[data-expire]").forEach(b=>b.addEventListener("click",()=>dealAction("expire",Number(b.dataset.expire),0)));
    el.querySelectorAll("[data-board-act]").forEach(b=>b.addEventListener("click",()=>
      dealAction(b.dataset.boardAct,Number(b.dataset.id),0)));
    wireRetry(el);
  }
  markSharedCards();
  updateBoardMore();
}
function clearBoardFilters(){
  cancelBoardSearch();
  boardQuery=""; boardState="LISTED"; boardSort="newest"; boardTag="";
  boardMinGen=""; boardMaxGen="";
  $("boardQuery").value=""; const bt=$("boardTag"); if(bt) bt.value="";
  const bmin=$("boardMin"); if(bmin) bmin.value="";
  const bmax=$("boardMax"); if(bmax) bmax.value="";
  fillBoardFilters(); renderBoard();
  syncFilterQuery(true);
  $("boardQuery").focus();
}
/* Search is debounced: filtering (and the live-region count) runs
   once typing pauses, not on every keystroke. Clearing — Escape,
   the clear button, clear-filters — cancels any pending search and
   applies immediately. */
let boardSearchTimer=null;
function cancelBoardSearch(){
  if(boardSearchTimer){ clearTimeout(boardSearchTimer); boardSearchTimer=null; }
}
$("boardQuery").addEventListener("input",e=>{
  const value=e.target.value;
  const clearQ=$("boardClearQuery"); if(clearQ) clearQ.hidden=!value;
  cancelBoardSearch();
  boardSearchTimer=setTimeout(()=>{
    boardSearchTimer=null; boardQuery=value; renderBoard();
    syncFilterQuery();
  },250);
});
$("boardQuery").addEventListener("keydown",e=>{
  if(imeComposing(e)) return;
  if(e.key==="Escape"&&(boardQuery||e.target.value)){
    cancelBoardSearch();
    boardQuery=""; e.target.value=""; renderBoard(); syncFilterQuery();
  }
});
$("boardClearQuery").addEventListener("click",()=>{
  cancelBoardSearch();
  boardQuery=""; $("boardQuery").value=""; renderBoard();
  syncFilterQuery(); $("boardQuery").focus();
});
/* "/" jumps to the board search from anywhere that is not a
   text field or an open dialog; existing text is selected so
   typing replaces it instead of appending to a stale query. */
document.addEventListener("keydown",e=>{
  if(!isSearchShortcut(e)) return;
  if($("modalBg").classList.contains("show")
    ||$("walletModalBg").classList.contains("show")) return;
  e.preventDefault();
  const input=$("boardQuery");
  input.focus();
  if(input.value) input.select();
});
$("boardState").addEventListener("change",e=>{
  boardState=e.target.value; renderBoard(); syncFilterQuery(true); });
$("boardSort").addEventListener("change",e=>{
  boardSort=e.target.value; renderBoard(); syncFilterQuery(true); });
$("boardTag").addEventListener("input",e=>{
  const value=e.target.value.trim().toLowerCase();
  boardTag=isDealTag(value)?value:"";
  renderBoard(); syncFilterQuery();
});
$("boardMin").addEventListener("input",e=>{
  boardMinGen=e.target.value; renderBoard(); syncFilterQuery();
});
$("boardMax").addEventListener("input",e=>{
  boardMaxGen=e.target.value; renderBoard(); syncFilterQuery();
});

/* Saved searches (interface 18): the named board filters
   panel under the board tools. Applying one only sets
   the board controls; saving/deleting are on-chain
   writes behind the usual confirm dialog, capability-
   gated below interface 18. */
async function readSavedSearches(address){
  if(featureAvailable(interfaceVersion,
      "savedSearches")===false) return null;
  try{
    return normSavedSearches(
      await read("get_saved_searches",
        [address,BigInt(0),BigInt(100)]));
  }catch(e){
    if(featureAvailable(interfaceVersion,
        "savedSearches")===true) throw e;
    console.warn("get_saved_searches",e);
    return null;
  }
}
async function loadMySavedSearches(){
  const acct=account;
  if(!acct){ mySavedSearches=null;
    mySavedSearchesAccount=null; renderSavedSearches(); return; }
  if(!sameAddr(acct,mySavedSearchesAccount)){
    mySavedSearches=null; mySavedSearchesAccount=acct;
  }
  try{
    const fresh=await readSavedSearches(acct);
    if(account!==acct) return;
    if(fresh) mySavedSearches=fresh;
  }catch(e){ console.warn("get_saved_searches",e); }
  renderSavedSearches();
}
function savedSearchFiltersText(search){
  const parts=[];
  if(search.query) parts.push("\u201c"+search.query+"\u201d");
  parts.push(search.tag||t("savedSearchAnyTag"));
  parts.push(search.state
    ?stateLabel(search.state):t("savedSearchAnyState"));
  const min=search.min_amount_wei,max=search.max_amount_wei;
  if(min!=="0"&&max!=="0") parts.push(t(
    "savedSearchAmountRange",
    {min:fmtWei(min),max:fmtWei(max)}));
  else if(min!=="0") parts.push(t(
    "savedSearchAmountMin",{min:fmtWei(min)}));
  else if(max!=="0") parts.push(t(
    "savedSearchAmountMax",{max:fmtWei(max)}));
  const sortKeys={newest:"sortNewest",oldest:"sortOldest",
    amount_desc:"sortAmountDesc",amount_asc:"sortAmountAsc",
    ending_soon:"sortEndingSoon"};
  parts.push(t(Object.prototype.hasOwnProperty.call(
    sortKeys,search.sort)?sortKeys[search.sort]:"sortNewest"));
  return parts.join(" · ");
}
function renderSavedSearches(){
  const panel=$("boardSavedSearches");
  if(!panel) return;
  const gated=featureAvailable(interfaceVersion,
    "savedSearches")===false;
  const searches=account
    &&sameAddr(mySavedSearchesAccount,account)
    ?mySavedSearches:null;
  const nameEl=$("savedSearchName");
  const typedName=nameEl?nameEl.value:"";
  panel.hidden=false;
  const rows=searches&&searches.length
    ?`<div class="saved-search-list">`+searches.map((search,i)=>
      `<div class="saved-search-row"><div>`
      +`<b>${esc(search.name)}</b> `
      +`<span class="saved-search-meta">${esc(
          savedSearchFiltersText(search))}</span></div>`
      +`<div class="card-actions">`
      +`<button type="button" class="btn btn-gold btn-sm"`
      +` data-apply-search="${i}" aria-label="${esc(t(
          "savedSearchApplyAria",{name:search.name}))}">`
      +`${esc(t("savedSearchApply"))}</button>`
      +`<button type="button" class="btn btn-ghost btn-sm"`
      +` data-write data-delete-search="${i}" aria-label="${esc(t(
          "savedSearchDeleteAria",{name:search.name}))}"`
      +` ${gated||writeBlocked()?"disabled":""}>`
      +`${esc(t("savedSearchDelete"))}</button>`
      +`</div></div>`).join("")+`</div>`
    :`<p class="reminders-none">${esc(t(!account
        ?"savedSearchesConnect"
        :searches===null?"savedSearchesLoading"
        :"savedSearchesEmpty"))}</p>`;
  const changed=setSectionHtml(panel,
    `<div class="reminders-head"><div>`
    +`<h3>${esc(t("savedSearchesTitle"))}</h3>`
    +`<p>${esc(t("savedSearchesSub"))}</p></div></div>`
    +(gated?`<p><span class="capability-note">${esc(
        capabilityReason("savedSearches",
          t("savedSearchesTitle")))}</span></p>`:"")
    +rows
    +`<div class="saved-search-form">`
    +`<label><b>${esc(t("savedSearchNameLabel"))}</b>`
    +`<input id="savedSearchName" maxlength="80"`
    +` autocomplete="off" placeholder="${esc(
        t("savedSearchNamePh"))}"`
    +` ${gated||writeBlocked()?"disabled":""}`
    +` aria-label="${esc(t("savedSearchNameLabel"))}"></label>`
    +`<div class="card-actions">`
    +`<button type="button" class="btn btn-gold btn-sm"`
    +` data-write id="savedSearchSaveBtn"`
    +` ${gated||writeBlocked()?"disabled":""}>`
    +`${esc(t("savedSearchSave"))}</button>`
    +`</div></div>`);
  if(changed){
    const input=$("savedSearchName");
    if(input&&typedName) input.value=typedName;
    const saveBtn=$("savedSearchSaveBtn");
    if(saveBtn) saveBtn.addEventListener("click",
      saveSearchFlow);
    panel.querySelectorAll("[data-apply-search]")
      .forEach(b=>b.addEventListener("click",
        ()=>applySavedSearch(Number(b.dataset.applySearch))));
    panel.querySelectorAll("[data-delete-search]")
      .forEach(b=>b.addEventListener("click",
        ()=>deleteSearchFlow(Number(b.dataset.deleteSearch))));
  }
}
function applySavedSearch(index){
  const searches=sameAddr(mySavedSearchesAccount,account)
    ?mySavedSearches:null;
  const search=searches&&searches[index];
  if(!search) return;
  boardQuery=search.query;
  boardTag=search.tag;
  boardState=search.state||"ALL";
  boardSort=SAVED_SORT_TO_BOARD[search.sort]||"newest";
  boardMinGen=search.min_amount_wei==="0"?""
    :weiToInput(search.min_amount_wei);
  boardMaxGen=search.max_amount_wei==="0"?""
    :weiToInput(search.max_amount_wei);
  $("boardQuery").value=boardQuery;
  const bt=$("boardTag"); if(bt) bt.value=boardTag;
  const bmin=$("boardMin"); if(bmin) bmin.value=boardMinGen;
  const bmax=$("boardMax"); if(bmax) bmax.value=boardMaxGen;
  fillBoardFilters(); renderBoard(); syncFilterQuery(true);
  $("board").scrollIntoView({behavior:scrollBehavior()});
}
async function saveSearchFlow(){
  if(featureAvailable(interfaceVersion,
      "savedSearches")===false){
    toast(capabilityReason("savedSearches",
      t("savedSearchesTitle")),true); return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  const nameEl=$("savedSearchName");
  const minWei=parseGenOrZero(boardMinGen);
  const maxWei=parseGenOrZero(boardMaxGen);
  if(minWei===null||maxWei===null){
    toast(t("savedSearchErrRange"),true); return;
  }
  const tagInput=$("boardTag")
    ?$("boardTag").value.trim().toLowerCase():"";
  const checked=validateSavedSearch({
    name:nameEl?nameEl.value:"",
    query:boardQuery,
    tag:tagInput,
    state:boardState,
    sort:BOARD_SORT_TO_SAVED[boardSort]||"newest",
    min_amount_wei:minWei,
    max_amount_wei:maxWei,
  });
  if(checked.error){
    toast(t({name:"savedSearchErrName",
      query:"savedSearchErrQuery",tag:"savedSearchErrTag",
      state:"savedSearchErrEmpty",sort:"savedSearchErrEmpty",
      range:"savedSearchErrRange",
      empty:"savedSearchErrEmpty"}[checked.error]),true);
    if(checked.error==="name"&&nameEl) nameEl.focus();
    return;
  }
  const search=checked.search;
  const standing=sameAddr(mySavedSearchesAccount,account)
    ?mySavedSearches:null;
  if(standing){
    const identity=savedSearchCriteria(search);
    const sameName=standing.find(row=>
      row.name.toLowerCase()===search.name.toLowerCase());
    if(sameName&&sameName.name===search.name
        &&sameName.query===search.query
        &&savedSearchCriteria(sameName)===identity){
      toast(t("savedSearchErrSame"),true); return;
    }
    if(standing.some(row=>row!==sameName
        &&savedSearchCriteria(row)===identity)){
      toast(t("savedSearchErrDuplicate"),true); return;
    }
    if(!sameName&&standing.length>=MAX_SAVED_SEARCHES){
      toast(t("savedSearchErrCap"),true); return;
    }
  }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const ok=await openModal({
      title:t("modalSavedSearchTitle"),
      desc:t("modalSavedSearchDesc"),
      irreversible:true,
      summary:[
        {k:t("sumSavedSearch"),v:search.name,cls:"wrap"},
        {k:t("sumSavedSearchFilters"),
          v:savedSearchFiltersText(search),cls:"wrap"},
        {k:t("sumBuyer"),v:account,cls:"mono"},
      ],
      okText:t("savedSearchSave"),
    });
    if(!ok) return;
    const res=await send("save_search",
      [search.name,search.query,search.tag,search.state,
        search.sort,BigInt(search.min_amount_wei),
        BigInt(search.max_amount_wei)],0n,
      {quiet:true,expectedAccount:ok._account});
    await loadMySavedSearches();
    showReceipt({titleKey:"receiptSearchSaved",hash:res.hash,
      warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumSavedSearch",v:search.name}]});
  }catch(e){
    reportActionError(e,()=>saveSearchFlow(),"save_search");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function deleteSearchFlow(index){
  if(featureAvailable(interfaceVersion,
      "savedSearches")===false){
    toast(capabilityReason("savedSearches",
      t("savedSearchesTitle")),true); return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  const searches=sameAddr(mySavedSearchesAccount,account)
    ?mySavedSearches:null;
  const search=searches&&searches[index];
  if(!search) return;
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const ok=await openModal({
      title:t("modalDeleteSearchTitle"),
      desc:t("modalDeleteSearchDesc"),
      irreversible:true,
      summary:[
        {k:t("sumSavedSearch"),v:search.name,cls:"wrap"},
        {k:t("sumSavedSearchFilters"),
          v:savedSearchFiltersText(search),cls:"wrap"},
        {k:t("sumBuyer"),v:account,cls:"mono"},
      ],
      okText:t("savedSearchDelete"),
    });
    if(!ok) return;
    const res=await send("delete_saved_search",
      [search.name],0n,
      {quiet:true,expectedAccount:ok._account});
    await loadMySavedSearches();
    showReceipt({titleKey:"receiptSearchDeleted",hash:res.hash,
      warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumSavedSearch",v:search.name}]});
  }catch(e){
    reportActionError(e,()=>deleteSearchFlow(index),
      "delete_saved_search");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function loadBoard(){
  const seq=nextLoadSeq("board");
  /* The default LISTED view must not depend on open listings
     surviving inside the newest 100 deals of every state: a burst
     of settled work could otherwise bury every open job. Load the
     all-state pages (search/state filter) and the open-board pages
     (get_open_deals_page) and merge them by id. A refresh re-reads
     every page the user already loaded in each view. */
  const targetPages=Math.max(1,boardLoadedPages);
  const targetOpenPages=Math.max(1,openLoadedPages);
  const readPages=async(fn,pagesWanted)=>{
    let deals=[], offset=0, pages=0, lastFull=false;
    while(pages<pagesWanted){
      const raw=await read(fn,[BigInt(offset),BigInt(100)]);
      const page=normDeals(raw), rawCount=asList(raw).length;
      if(seq!==loadSeq.board) return null;
      pages++; offset+=rawCount; lastFull=rawCount>=100;
      const seen=new Set(deals.map(d=>d.id));
      deals=deals.concat(page.filter(d=>!seen.has(d.id)));
      if(!lastFull) break;
    }
    return {deals,pages,offset,lastFull};
  };
  try{
    const [all,open]=await Promise.all([
      readPages("get_deals",targetPages),
      readPages("get_open_deals_page",targetOpenPages).catch(e=>{
        if(isAbortLikeError(e)) throw e;
        console.warn("get_open_deals_page",e);
        return null;
      }),
    ]);
    if(seq!==loadSeq.board||!all) return true;
    const byId=new Map(all.deals.map(d=>[d.id,d]));
    if(open) for(const d of open.deals) byId.set(d.id,d);
    cache.board=[...byId.values()].sort((a,b)=>b.id-a.id);
    boardLoadedPages=all.pages; boardNextOffset=all.offset;
    boardHasMore=all.lastFull;
    if(open){
      openLoadedPages=open.pages; openNextOffset=open.offset;
      openHasMore=open.lastFull;
      boardDegraded=false;
    }else{
      /* Older deployment without the paginated open view: the
         all-state pages still render, marked degraded so the
         LISTED view is not silently incomplete. */
      openLoadedPages=0; openNextOffset=0; openHasMore=false;
      boardDegraded=true;
    }
    loadErr.board=false; markUpdated("board");
  }catch(e){
    if(isAbortLikeError(e)) return true;   // view switch aborted it
    console.warn("get_deals",e);
    if(cache.board!==null&&!boardDegraded){
      markStale("board");
      renderBoard();
      return false;
    }
    try{
      const deals=normDeals(await read("get_open_deals",[BigInt(30)]));
      if(seq!==loadSeq.board) return true;
      cache.board=deals;
      boardDegraded=true;
      boardHasMore=false; boardLoadedPages=0; boardNextOffset=0;
      openHasMore=false; openLoadedPages=0; openNextOffset=0;
      loadErr.board=false; markUpdated("board");
    }catch(e2){
      if(isAbortLikeError(e2)) return true;
      console.warn("get_open_deals",e2);
      if(cache.board===null){ cache.board=[]; loadErr.board=true; }
      markStale("board");
      renderBoard();
      return false;
    }
  }
  renderBoard();
  return !loadErr.board;
}
async function loadMoreBoard(){
  if(boardLoadingMore||!boardHasMoreForState()||!cache.board) return;
  boardLoadingMore=true; renderBoard();
  const seq=loadSeq.board;
  const listed=boardState==="LISTED";
  try{
    const raw=await read(
      listed?"get_open_deals_page":"get_deals",
      [BigInt(listed?openNextOffset:boardNextOffset),BigInt(100)]);
    const page=normDeals(raw), rawCount=asList(raw).length;
    if(seq!==loadSeq.board) return;
    const seen=new Set(cache.board.map(d=>d.id));
    cache.board=cache.board.concat(page.filter(d=>!seen.has(d.id)))
      .sort((a,b)=>b.id-a.id);
    if(listed){
      openLoadedPages++;
      openNextOffset+=rawCount;
      openHasMore=rawCount>=100;
    }else{
      boardLoadedPages++;
      boardNextOffset+=rawCount;
      boardHasMore=rawCount>=100;
    }
    markUpdated("board");
  }catch(e){
    if(!isAbortLikeError(e)){
      console.warn("board page",e);
      toast(t("errLoadMore"),true);
    }
  }finally{
    boardLoadingMore=false; renderBoard();
  }
}
$("boardMore").addEventListener("click",loadMoreBoard);
/* Seller record for one address, or null when the read fails. A
   seller with no recorded results has score null: no record is not
   a 0% record, but it also cannot meet a threshold. Fields a
   deployment predates (successful / distinct-buyer / scored-amount
   counts) come back null rather than 0, so a pre-signing check
   never blocks on a number the contract did not report — the
   contract itself still enforces its floor. */
async function fetchSellerScore(addr){
  try{
    const d=await read("get_seller_stats",[addr]);
    if(!d||typeof d!=="object") return null;
    const completed=num(pick(d,["completed","completed_milestones"],0),0);
    const recordedRaw=pick(d,["recorded_count","recorded"],null);
    const recorded=recordedRaw===null?completed:num(recordedRaw,completed);
    const successfulRaw=pick(d,["successful_count","successful"],null);
    const distinctRaw=pick(d,["successful_distinct_buyers"],null);
    const scoredRaw=pick(d,["successful_scored_amount_wei"],null);
    const weighted=pick(d,["weighted_avg_seller_percent"],null);
    const avg=pick(d,["avg_seller_percent"],null);
    return {completed,recorded,
      successful:successfulRaw===null?null:num(successfulRaw,0),
      successfulDistinctBuyers:distinctRaw===null?null:num(distinctRaw,0),
      successfulScoredAmountWei:scoredRaw===null?null:weiString(scoredRaw),
      cancelled:num(pick(d,["cancelled_count"],0),0),
      abandoned:num(pick(d,["abandoned_count"],0),0),
      disputed:num(pick(d,["disputed","disputes"],0),0),
      earnedWei:weiString(pick(d,["earned_wei","total_earned_wei"],0)),
      score:recorded>0?(weighted!==null?num(weighted):(avg!==null?num(avg):null)):null,
      raw:d};
  }catch(e){ console.warn("get_seller_stats",e); return null; }
}
/* Rating-floor pre-check shared by accept and bid: judge the
   connected seller against the listing floor before signing,
   so nobody is sent into a reverting transaction. A failed
   stats read does not block -- the contract enforces the
   floor itself -- it only earns the scoreNote caveat. */
async function floorGate(deal){
  const floor=floorOf(deal);
  if(!hasFloor(floor)) return {blocked:null,scoreNote:""};
  const mine=await fetchSellerScore(account);
  if(mine&&floor.minCompleted>0&&mine.successful!==null
      &&mine.successful<floor.minCompleted)
    return {blocked:t("errCompletedTooLow",
      {n:mine.successful,min:floor.minCompleted}),scoreNote:""};
  if(mine&&floor.minWeightedAvg>0&&mine.score===null)
    return {blocked:t("errScoreNoRecord",
      {min:floor.minWeightedAvg}),scoreNote:""};
  if(mine&&floor.minWeightedAvg>0&&mine.score<floor.minWeightedAvg)
    return {blocked:t("errScoreTooLow",
      {score:mine.score,min:floor.minWeightedAvg}),scoreNote:""};
  if(mine&&floor.minDistinctBuyers>0
      &&mine.successfulDistinctBuyers!==null
      &&mine.successfulDistinctBuyers<floor.minDistinctBuyers)
    return {blocked:t("errDistinctBuyersTooLow",
      {n:mine.successfulDistinctBuyers,
       min:floor.minDistinctBuyers}),scoreNote:""};
  if(mine&&BigInt(floor.minSuccessfulScoredAmountWei)>0n
      &&mine.successfulScoredAmountWei!==null
      &&BigInt(mine.successfulScoredAmountWei)
        <BigInt(floor.minSuccessfulScoredAmountWei))
    return {blocked:t("errSuccessfulAmountTooLow",
      {amt:fmtWei(mine.successfulScoredAmountWei),
       min:fmtWei(floor.minSuccessfulScoredAmountWei)}),scoreNote:""};
  const scoreNote=!mine||(floor.minCompleted>0&&mine.successful===null)
      ||(floor.minDistinctBuyers>0&&mine.successfulDistinctBuyers===null)
      ||(BigInt(floor.minSuccessfulScoredAmountWei)>0n
         &&mine.successfulScoredAmountWei===null)
    ?t("scoreCheckNote"):"";
  return {blocked:null,scoreNote};
}
/* ---- budget-range bids (interface 13) ----
   Place / revise, withdraw, and the buyer accepting one
   standing bid. Same shape as acceptJob: refresh first,
   validate against the fresh deal, confirm in the modal,
   re-check state, send, read back for the receipt. */
async function placeBidFlow(id,card){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  const amountEl=card?card.querySelector(".bid-amount"):null;
  const noteEl=card?card.querySelector(".bid-note"):null;
  const amount=parseGen(amountEl?amountEl.value:"");
  const note=(noteEl?noteEl.value:"").trim();
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    renderBoard();
    if(!account&&!(await connect())) return;
    if(!canPlaceBid(deal,account)){
      toast(t(sameAddr(account,deal.buyer)?"errOwnJob"
        :"errStateChanged"),true); return;
    }
    if(amount===null||amount<BigInt(deal.budgetMinWei)
        ||amount>BigInt(deal.budgetMaxWei)){
      toast(t("errBidRange",{min:fmtWei(deal.budgetMinWei),
        max:fmtWei(deal.budgetMaxWei)}),true);
      if(amountEl){ amountEl.focus(); }
      return;
    }
    if(charCount(note)>500||textFieldProblem(note)){
      toast(t(textFieldProblem(note)==="format"
        ?"errTextFormatControls":"errTextTooLong"),true);
      if(noteEl){ noteEl.focus(); }
      return;
    }
    const gate=await floorGate(deal);
    if(gate.blocked){ toast(gate.blocked,true); return; }
    const awayBlock=await availabilityBlock(account,"errYouAway");
    if(awayBlock){ toast(awayBlock,true); return; }
    const ok=await openModal({
      title:t("modalPlaceBidTitle"),desc:t("modalPlaceBidDesc"),
      irreversible:true,deadlineTs:deal.listingDeadline||0,
      summary:[
        genRow(t("bidAmountLabel"),amount.toString(),"big"),
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        ...summaryCriteria(deal,null),
        {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
        {k:t("sumSeller"),v:account,cls:"mono"},
        ...(note?[{k:t("bidNoteLabel"),v:note,cls:"wrap"}]:[]),
        ...floorSummaryRows(floorOf(deal)),
        ...(gate.scoreNote?[{k:"",v:gate.scoreNote,cls:"wrap"}]:[]),
        ...windowRows(deal,true),
      ],
      okText:t(myBid(deal,account)&&myBid(deal,account).status==="active"
        ?"updateBid":"placeBid"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    if(!canPlaceBid(fresh,account)){ toast(t("errStateChanged"),true); return; }
    const res=await send("place_bid",[BigInt(id),amount,note],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptBidPlaced",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal"
        :(!after?"receiptReadbackFail":null),
      rows:[{k:"bidAmountLabel",v:fmtWei(amount.toString())+" GEN"},
            {k:"receiptStateNow",v:after?stateLabel(after.state):"",
             vKey:after?null:"stateLISTED"}]});
  }catch(e){
    reportActionError(e,()=>placeBidFlow(id,card),"place_bid");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function withdrawBidFlow(id){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    if(!account&&!(await connect())) return;
    if(!canWithdrawBid(deal,account)){
      toast(t("errStateChanged"),true); return;
    }
    const mine=myBid(deal,account);
    const ok=await openModal({
      title:t("modalWithdrawBidTitle"),desc:t("modalWithdrawBidDesc"),
      irreversible:true,deadlineTs:deal.listingDeadline||0,
      summary:[
        genRow(t("bidAmountLabel"),mine.amountWei,"big"),
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        {k:t("sumSeller"),v:account,cls:"mono"},
      ],
      okText:t("withdrawBid"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    if(!canWithdrawBid(fresh,account)){
      toast(t("errStateChanged"),true); return;
    }
    const res=await send("withdraw_bid",[BigInt(id)],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptBidWithdrawn",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal"
        :(!after?"receiptReadbackFail":null),
      rows:[{k:"receiptStateNow",v:after?stateLabel(after.state):"",
             vKey:after?null:"stateLISTED"}]});
  }catch(e){
    reportActionError(e,()=>withdrawBidFlow(id),"withdraw_bid");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function acceptBidFlow(id,seller){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    renderBoard();
    if(!account&&!(await connect())) return;
    if(!canAcceptBid(deal,account)){
      toast(t("errStateChanged"),true); return;
    }
    const bid=(deal.bids||[]).find(b=>sameAddr(b.seller,seller)
      &&b.status==="active");
    if(!bid){ toast(t("errStateChanged"),true); return; }
    const bidderBlock=await availabilityBlock(
      bid.seller,"errBidderAway");
    if(bidderBlock){ toast(bidderBlock,true); return; }
    const refund=BigInt(deal.budgetMaxWei)-BigInt(bid.amountWei);
    const ok=await openModal({
      title:t("modalAcceptBidTitle"),desc:t("modalAcceptBidDesc"),
      irreversible:true,deadlineTs:deal.listingDeadline||0,
      summary:[
        genRow(t("bidAmountLabel"),bid.amountWei,"big"),
        ...(refund>0n?[genRow(t("sumRefundActual"),refund)]:[]),
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        ...summaryCriteria(deal,null),
        {k:t("sumBuyer"),v:account,cls:"mono"},
        {k:t("sumSeller"),v:bid.seller,cls:"mono"},
        ...(bid.note?[{k:t("bidNoteLabel"),v:bid.note,cls:"wrap"}]:[]),
        {k:t("sumMilestones"),v:String(deal.milestones.length)},
        ...windowRows(deal,true),
      ],
      okText:t("acceptBid"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    const freshBid=(fresh.bids||[]).find(b=>sameAddr(b.seller,seller)
      &&b.status==="active");
    /* The note is part of what the buyer confirmed: a bid
       revised under the open dialog (same price, new pitch)
       must not be accepted on the old pitch's say-so. The
       contract binds the same read on-chain (interface
       24): the expected amount and revision below make a
       revision landing after this refresh revert instead
       of assigning terms never confirmed. */
    if(!canAcceptBid(fresh,account)||!freshBid
        ||freshBid.amountWei!==bid.amountWei
        ||freshBid.revisions!==bid.revisions
        ||(freshBid.note||"")!==(bid.note||"")){
      toast(t("errStateChanged"),true); return;
    }
    const res=await send("accept_bid",
      [BigInt(id),bid.seller,BigInt(bid.amountWei),
       BigInt(bid.revisions)],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptBidAccepted",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal"
        :(!after?"receiptReadbackFail":null),
      rows:[{k:"sumAmount",v:fmtWei(bid.amountWei)+" GEN"},
            ...(refund>0n?[{k:"sumRefundActual",
              v:fmtWei(refund.toString())+" GEN"}]:[]),
            {k:"receiptStateNow",v:after?stateLabel(after.state):"",
             vKey:after?null:"stateOPEN"}]});
  }catch(e){
    reportActionError(e,()=>acceptBidFlow(id,seller),"accept_bid");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function rejectBidFlow(id,seller){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    renderBoard();
    if(!account&&!(await connect())) return;
    if(!canRejectBid(deal,account)){
      toast(t("errStateChanged"),true); return;
    }
    const bid=(deal.bids||[]).find(b=>sameAddr(b.seller,seller)
      &&b.status==="active");
    if(!bid){ toast(t("errStateChanged"),true); return; }
    const ok=await openModal({
      title:t("modalRejectBidTitle"),desc:t("modalRejectBidDesc"),
      irreversible:true,deadlineTs:deal.listingDeadline||0,
      summary:[
        genRow(t("bidAmountLabel"),bid.amountWei,"big"),
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        ...summaryCriteria(deal,null),
        {k:t("sumBuyer"),v:account,cls:"mono"},
        {k:t("sumSeller"),v:bid.seller,cls:"mono"},
        ...(bid.note?[{k:t("bidNoteLabel"),v:bid.note,cls:"wrap"}]:[]),
        ...windowRows(deal,true),
      ],
      okText:t("rejectBid"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    const freshBid=(fresh.bids||[]).find(b=>sameAddr(b.seller,seller)
      &&b.status==="active");
    /* The note is part of what the buyer confirmed, as on
       accept: a bid revised under the open dialog must not
       be declined on the old pitch's say-so. The contract
       binds the same read on-chain (interface 25): the
       expected amount and revision below make a revision
       landing after this refresh revert instead of
       rejecting terms never confirmed. */
    if(!canRejectBid(fresh,account)||!freshBid
        ||freshBid.amountWei!==bid.amountWei
        ||freshBid.revisions!==bid.revisions
        ||(freshBid.note||"")!==(bid.note||"")){
      toast(t("errStateChanged"),true); return;
    }
    const res=await send("reject_bid",
      [BigInt(id),bid.seller,BigInt(bid.amountWei),
       BigInt(bid.revisions)],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptBidRejected",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal"
        :(!after?"receiptReadbackFail":null),
      rows:[{k:"bidAmountLabel",v:fmtWei(bid.amountWei)+" GEN"},
            {k:"receiptStateNow",v:after?stateLabel(after.state):"",
             vKey:after?null:"stateLISTED"}]});
  }catch(e){
    reportActionError(e,()=>rejectBidFlow(id,seller),"reject_bid");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
async function acceptJob(id){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    renderBoard();
    if(!account&&!(await connect())) return;
    if(deal.state!=="LISTED"){ toast(t("errStateChanged"),true); return; }
    if(sameAddr(account,deal.buyer)){ toast(t("errOwnJob"),true); return; }
    if(listingExpired(deal)){ toast(t("errListingExpired"),true); return; }
    /* A budget-range listing is awarded by bid, never by the
       first accept at the funded top. */
    if(deal.isBudgetRange){
      toast(t("budgetRangeChip",{min:fmtWei(deal.budgetMinWei),
        max:fmtWei(deal.budgetMaxWei)}),true); return;
    }
    /* Minimum-score gate: check before signing so the user is not
       sent into a reverting transaction. A failed stats read does
       not block — the contract enforces the threshold itself. */
    const gate=await floorGate(deal);
    if(gate.blocked){ toast(gate.blocked,true); return; }
    const awayBlock=await availabilityBlock(account,"errYouAway");
    if(awayBlock){ toast(awayBlock,true); return; }
    const scoreNote=gate.scoreNote;
    const ok=await openModal({
      title:t("modalAcceptTitle"),desc:t("modalAcceptDesc"),irreversible:true,
      deadlineTs:deal.listingDeadline||0,
      summary:[
        genRow(t("sumAmount"),deal.amountWei,"big"),
        {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
        ...summaryCriteria(deal,null),
        {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
        {k:t("sumSeller"),v:account,cls:"mono"},
        {k:t("sumMilestones"),v:String(deal.milestones.length)},
        ...milestoneRows(deal),
        ...floorSummaryRows(floorOf(deal)),
        ...(scoreNote?[{k:"",v:scoreNote,cls:"wrap"}]:[]),
        ...windowRows(deal,true),
      ],
      okText:t("acceptJob"),
    });
    if(!ok) return;
    const fresh=await refreshDeal(id);
    if(!fresh){ toast(t("errRefreshFailed"),true); return; }
    if(fresh.state!=="LISTED"||listingExpired(fresh)){ toast(t("errStateChanged"),true); return; }
    const res=await send("accept_open_deal",[BigInt(id)],0n,
      {quiet:true,expectedAccount:ok._account,dealId:id});
    const after=await refreshDeal(id);
    showReceipt({titleKey:"receiptAcceptedJob",dealId:id,hash:res.hash,
      warn:!res.finalized||!after,
      noteKey:!res.finalized?"receiptPendingFinal":(!after?"receiptReadbackFail":null),
      rows:[{k:"sumAmount",v:fmtWei(deal.amountWei)+" GEN"},
            {k:"receiptStateNow",v:after?stateLabel(after.state):"",
             vKey:after?null:"stateOPEN"}]});
  }catch(e){
    reportActionError(e,()=>acceptJob(id),"accept_open_deal");
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}
$("boardRefresh").addEventListener("click",e=>refreshSection("board",e.currentTarget));

/* ================= my deals ================= */
/* The 50/50 fallback unlocks when the fixed 7-day judge deadline
   passes, or at once once adjudication is exhausted (3 failures
   on the milestone, its lifetime cap): judging is then rejected
   and claim_timeout settles the split without waiting out the
   window. Short of the cap, failed attempts never bring the
   fallback forward; they only cool judging down (a doubling
   1h/2h/4h wait, judge_next_at). What claim_timeout does past
   the deadline depends on judge_failures: with no attempt ever
   made it runs adjudication once instead of splitting 50/50
   unjudged (a failure extends the judge deadline 24 hours, at
   most 3 extensions), and only past judge_deadline + 3 days does
   the fallback settle directly however many attempts were made.
   Wording and amounts must follow that branch, never promise
   50/50 up front. */
const MAX_JUDGE_FAILURES=3;
function judgeExhausted(m){
  return m.state==="DISPUTED"&&(m.judgeFailures||0)>=MAX_JUDGE_FAILURES;
}
function judgeDeadlinePassed(m){
  return m.state==="DISPUTED"&&m.judgeDeadline>0&&nowSec()>m.judgeDeadline;
}
function judgeFallbackReady(m){
  return judgeExhausted(m)||judgeDeadlinePassed(m);
}
const JUDGE_HARD_FALLBACK_DELAY=3*86400;
function judgeForcedAttempt(m){
  return judgeFallbackReady(m)&&(m.judgeFailures||0)===0
    &&nowSec()<=m.judgeDeadline+JUDGE_HARD_FALLBACK_DELAY;
}
function judgeCoolingDown(m){
  return m.state==="DISPUTED"&&m.judgeNextAt>0&&nowSec()<m.judgeNextAt
    &&!judgeFallbackReady(m);
}
/* judge_next_at means two different things: with no failed attempt
   yet it is the evidence-period unlock (the later of dispute + 24h
   and the seller's first response + 6h, capped at dispute + 30h --
   responding never brings it forward); only after a failure is it
   a cooldown. The wording must not call the evidence period a
   failed-attempt cooldown. */
function evidencePeriodOpen(m){
  return judgeCoolingDown(m)&&(m.judgeFailures||0)===0;
}
/* Seller abandonment (seller_abandon): a confirmed seller may walk
   away from an open, delivered, disputed or paused deal. Every
   unclosed milestone refunds to the buyer -- including the one
   waiting for review or judgment, which plain cancellation cannot
   touch -- and the active milestone is recorded as a 0-percent
   abandoned result, unless it is still OPEN past its delivery
   deadline, which records a 0-percent timeout instead (exactly
   what claim_timeout would record). Before confirmation
   reject_deal is the exit. */
function canAbandonDeal(deal){
  const me=account||"";
  return !!deal.sellerAssigned&&deal.sellerAccepted
    &&sameAddr(me,deal.seller)
    &&["OPEN","DELIVERED","DISPUTED","PAUSED"].includes(deal.state);
}
/* Delivery-deadline extension (extend_delivery_deadline): the buyer
   may give the seller more time on the active (OPEN) milestone,
   only before its current deadline, at most 3 times per delivery
   round, each at least 1 hour, and the round's total length may
   not pass twice the window the round started with nor the
   maximum window for its kind -- 90 days, or 14 days for a
   revision round (whose starting window is itself the delivery
   window capped at 14 days) -- plus the bounded allowance past
   that maximum (extensionRoundCapSeconds in helpers.js). A
   1-hour deal therefore extends to at most 2 hours, not 90 days,
   while a 90-day round can still extend by up to 14 days. A
   revision opens a new round with a fresh allowance. Older
   deployments have no such method and report the extension
   fields as 0, so the button still shows and the send fails
   cleanly with the old-deployment message, nothing broadcast. */
const MAX_DELIVERY_EXTENSIONS=3;
function extensionRoundWindow(deal,m){
  /* The window this round started with. Deriving it from the
     deadline (minus extensions already granted) minus the round
     start stays exact even when the deal payload omits the
     delivery window, and for a revision round it yields the
     capped revision window the contract measures from. */
  const deadline=m.deliveryDeadline||deal.deliveryDeadline;
  const derived=(m.activatedAt&&deadline)
    ?deadline-(m.deliveryExtendedSeconds||0)-m.activatedAt:0;
  if(derived>0) return derived;
  if(deal.deliveryWindow) return (m.revisionCount||0)>0
    ?Math.min(deal.deliveryWindow,14*86400):deal.deliveryWindow;
  return 0;
}
function extensionLatestDeadline(deal,m){
  if(!m.activatedAt) return 0;
  const globalCap=(m.revisionCount||0)>0?14*86400:90*86400;
  const roundWindow=extensionRoundWindow(deal,m);
  return m.activatedAt+extensionRoundCapSeconds(roundWindow,globalCap);
}
/* Seconds of extension still available under the cap, or null
   when the round start is unknown and only the contract can
   judge. */
function extensionMaxSeconds(deal,m){
  const deadline=m.deliveryDeadline||deal.deliveryDeadline;
  const latest=extensionLatestDeadline(deal,m);
  if(!deadline||!latest) return null;
  return latest-deadline;
}
/* Preset lengths that fit the remaining cap, computed from the
   round's original window: a fixed 1/3/7-day list would offer
   lengths a short deal's cap rejects outright. Standard steps
   that fit, plus the exact remaining maximum when it is not
   already one of them; every option is at least the contract's
   1-hour minimum. */
function extensionPresetOptions(deal,m){
  return presetOptionsForMax(extensionMaxSeconds(deal,m));
}
function presetOptionsForMax(maxSeconds){
  const steps=[3600,21600,43200,86400,259200,604800];
  const fitting=maxSeconds===null?steps.slice()
    :steps.filter(sec=>sec<=maxSeconds);
  const options=fitting.map(sec=>({value:String(sec),
    label:"+"+windowText(sec)}));
  if(maxSeconds!==null&&maxSeconds>=3600
      &&!steps.includes(maxSeconds))
    options.push({value:String(maxSeconds),
      label:t("extensionMaxOption",{d:windowText(maxSeconds)
        ||(maxSeconds+"s")})});
  options.push({value:"custom",label:t("extensionCustom")});
  return options;
}
function canExtendDeadline(deal,m){
  const deadline=m.deliveryDeadline||deal.deliveryDeadline;
  const maxSeconds=extensionMaxSeconds(deal,m);
  return m.state==="OPEN"&&!deal.paused
    &&sameAddr(account||"",deal.buyer)
    &&deadline>0&&nowSec()<=deadline
    &&(m.deliveryExtensionCount||0)<MAX_DELIVERY_EXTENSIONS
    /* At the cap no extension of the 1-hour minimum fits, so
       the action would only ever revert; hide it. */
    &&(maxSeconds===null||maxSeconds>=3600);
}
function abandonRefundWei(deal){
  let sum=0n;
  for(const m of deal.milestones)
    if(["OPEN","PENDING","DELIVERED","DISPUTED"].includes(m.state))
      sum+=msWei(m);
  return sum.toString();
}
/* A settlement may be proposed while DELIVERED (inside the review
   window, recording no dispute) or while DISPUTED (inside the judge
   window); the offer expiry the contract stores already caps both. */
function settlementLive(m){
  if(!m.settlementProposer) return false;
  if(m.state!=="DELIVERED"&&m.state!=="DISPUTED") return false;
  if(m.settlementExpiresAt>0&&nowSec()>m.settlementExpiresAt) return false;
  /* A settlement offer stays live inside the judge window even
     when adjudication is exhausted; only the deadline ends it. */
  if(m.state==="DISPUTED") return !judgeDeadlinePassed(m);
  const rDeadline=m.reviewDeadline||0;
  return !(rDeadline>0&&nowSec()>rDeadline);
}
function settlementActions(deal,m,acts){
  const me=account||"";
  if(!sameAddr(me,deal.buyer)&&!sameAddr(me,deal.seller)) return;
  const mine=m.settlementProposer&&sameAddr(me,m.settlementProposer);
  if(settlementLive(m)&&!mine)
    acts.push({kind:"acceptSettlement",label:t("actAcceptSettlement"),
      primary:m.state==="DISPUTED"});
  acts.push({kind:"proposeSettlement",
    label:t(settlementLive(m)&&!mine?"actCounterSettlement":"actProposeSettlement")});
  if(m.settlementProposer&&mine)
    acts.push({kind:"revokeSettlement",label:t("actRevokeSettlement")});
}
function milestoneActions(deal,m){
  const me=account||"";
  const isBuyer=sameAddr(me,deal.buyer), isSeller=sameAddr(me,deal.seller);
  const acts=[]; // {kind,label,primary,danger}
  const dDeadline=m.deliveryDeadline||deal.deliveryDeadline;
  const rDeadline=m.reviewDeadline||deal.reviewDeadline;
  if(m.state==="OPEN"){
    if(dDeadline&&nowSec()>dDeadline) acts.push({kind:"timeout",label:t("actTimeoutRefund"),primary:true});
    else{
      if(isSeller) acts.push({kind:"deliver",
        /* After a revision round this is a resubmission, and the
           button must say so — "Submit delivery" reads as a first try. */
        label:t(everDelivered(m)?"actResubmit":"actDeliver"),primary:true});
      /* Optional, like proposing a settlement: extending is the
         buyer's choice, never pending work (dealNeedsAction). */
      if(canExtendDeadline(deal,m)) acts.push({kind:"extendDeadline",
        label:t("actExtendDeadline")+" ("+(m.deliveryExtensionCount||0)
          +"/"+MAX_DELIVERY_EXTENSIONS+")"});
    }
  }else if(m.state==="DELIVERED"){
    if(rDeadline&&nowSec()>rDeadline) acts.push({kind:"timeout",label:t("actTimeoutRelease"),primary:true});
    else if(isBuyer){
      acts.push({kind:"accept",label:t("actAccept"),primary:true});
      /* Once per milestone, inside the review window: pay the
         undisputed portion now, argue over the remainder.
         Optional, like proposing a settlement, so it never
         counts as pending work (dealNeedsAction). */
      if((m.partialReleaseCount||0)<1)
        acts.push({kind:"releasePartial",label:t("actReleasePartial"),feature:"releasePartial"});
      if((m.revisionCount||0)<3) acts.push({kind:"revision",
        label:t("actRevision")+" ("+(m.revisionCount||0)+"/3)"});
      acts.push({kind:"dispute",label:t("actDispute")});
    }else if(isSeller){
      if((!dDeadline||nowSec()<=dDeadline)&&(m.resubmitCount||0)<2)
        /* resubmission replaces the snapshot, max 2 per round */
        acts.push({kind:"deliver",label:t("actResubmit")});
      /* Optional, like the buyer's delivery extension: the
         seller may grant more review time instead of forcing
         a dispute-or-silence choice at the deadline, so it is
         never pending work (dealNeedsAction). */
      if(canExtendReviewDeadline(deal,m,me,nowSec()))
        acts.push({kind:"extendReviewDeadline",feature:"extendReviewDeadline",
          label:t("actExtendReview")+" ("+(m.reviewExtensionCount||0)
            +"/"+MAX_REVIEW_EXTENSIONS+")"});
    }
    if(!(rDeadline&&nowSec()>rDeadline)) settlementActions(deal,m,acts);
  }else if(m.state==="DISPUTED"){
    if(judgeDeadlinePassed(m)){
      /* Past the judge deadline: a never-attempted milestone gets
         its first judgment run, not an unjudged 50/50 split. */
      acts.push({kind:"fallback",
        label:t(judgeForcedAttempt(m)?"actFallbackJudgeFirst":"actFallback"),
        primary:true});
      return acts;
    }
    if(judgeExhausted(m)){
      /* Adjudication exhausted inside the window: the fallback
         settles at once, but the parties' other exits (accept,
         respond, withdraw, settle) stay open until it lands. */
      acts.push({kind:"fallback",label:t("actFallback"),primary:true});
    }else if(!judgeCoolingDown(m))
      acts.push({kind:"judge",label:t("actJudge"),primary:true});
    if(isBuyer){
      acts.push({kind:"accept",label:t("actAccept")});
      /* A legacy review-timeout dispute cannot be withdrawn:
         the buyer already let one review window lapse, and
         withdrawing would hand them a fresh one. (The current
         contract opens no such dispute -- the lapse releases in
         full.) Hide the button instead of sending them into a
         revert; judgeHtml explains why. */
      if((m.disputeWithdrawCount||0)<1&&m.disputeSource!=="review_timeout")
        acts.push({kind:"withdrawDispute",label:t("actWithdrawDispute")});
    }
    if(isBuyer&&m.disputeResponse&&(m.disputeReplyCount||0)<5)
      acts.push({kind:"replyDispute",feature:"replyToDisputeResponse",
        label:t(m.disputeReply?"actEditReply":"actReplyDispute")});
    if(isSeller&&(m.disputeResponseCount||0)<5)
      acts.push({kind:"respondDispute",
        label:t(m.disputeResponse?"actEditResponse":"actRespondDispute")});
    settlementActions(deal,m,acts);
  }else{
    /* Closed milestone: the written review exchange. Optional,
       like proposing a settlement, so it never counts as
       pending work (dealNeedsAction). */
    if(canLeaveReview(deal,m,me,nowSec()))
      acts.push({kind:"leaveReview",label:t("actLeaveReview"),
        feature:"sellerReviews"});
    if(canReplyToReview(deal,m,me,nowSec()))
      acts.push({kind:"replyReview",label:t("actReplyReview"),
        feature:"sellerReviews"});
  }
  return markUnavailable(acts);
}
/* The buyer's written review and the seller's reply, beside
   the verdict box that already names the recorded outcome
   and share -- the words never stand without the result. */
function reviewHtml(m){
  if(!m.reviewText) return "";
  return `<div class="verdict review-box"><b>${esc(t("reviewByBuyer"))}</b>${
    m.reviewAt?" · "+esc(fmtTs(m.reviewAt)):""}<br>${esc(m.reviewText)}${
    m.reviewReplyText
      ?`<div class="review-reply"><b>${esc(t("reviewReplyLabel"))}</b>${
        m.reviewReplyAt?" · "+esc(fmtTs(m.reviewReplyAt)):""}<br>${
        esc(m.reviewReplyText)}</div>`:""}</div>`;
}
/* Cancellation, exactly as the contract allows it:
   - LISTED: buyer cancels any time (anyone may expire a stale listing).
   - Assigned: buyer alone only in the first half of the active
     milestone's delivery window AND before any delivery of it
     (a delivery sent back for revision still counts as delivered);
     otherwise either party may propose a mutual cancellation and
     the other party approves. Requests expire, can be withdrawn
     by the proposer alone, and neither filing nor approving
     works past the delivery deadline.
   - Blocked entirely while any milestone is DELIVERED or DISPUTED. */
function cancelMidpoint(deal,active){
  if(!active) return 0;
  const deadline=active.deliveryDeadline||deal.deliveryDeadline;
  if(!deadline) return 0;
  /* Mirror the contract: the midpoint is the milestone's first
     activation plus half the original delivery window, so neither
     a buyer-granted extension nor a revision round (which restarts
     activatedAt) moves it -- extending late or delivering late
     and taking a revision must not hand the buyer back a
     unilateral, record-free cancel. Payloads that predate
     first_activated_at fall back to activatedAt, as the contract
     does for records written before the field existed. */
  const originalDeadline=deadline-(active.deliveryExtendedSeconds||0);
  const start=active.firstActivatedAt||active.activatedAt
    ||(deal.deliveryWindow?originalDeadline-deal.deliveryWindow:0);
  if(!start) return 0;
  return deal.deliveryWindow
    ?start+Math.floor(deal.deliveryWindow/2)
    :Math.floor((start+originalDeadline)/2);
}
function everDelivered(m){
  return (m.deliveryVersion||0)>0||(m.revisionCount||0)>0||!!m.deliveredAt;
}
function dealLevelActions(deal){
  const me=account||"";
  const isBuyer=sameAddr(me,deal.buyer), isSeller=sameAddr(me,deal.seller);
  const subs=[]; let note="";
  /* Abandoning is the seller's own exit and stays available in
     every confirmed state, including while a delivery waits for
     review/judgment or the deal is paused. It is optional, never
     pending work, so dealNeedsAction does not count it. */
  const abandonAct=canAbandonDeal(deal)
    ?{kind:"abandonDeal",label:t("actAbandonDeal"),danger:true}:null;
  const waiting=deal.milestones.some(m=>m.state==="DELIVERED"||m.state==="DISPUTED");
  if(deal.state==="LISTED"){
    if(listingExpired(deal)) subs.push({kind:"expire",label:t("actExpireListing")});
    if(isBuyer) subs.push({kind:"cancel",label:t("actCancel"),danger:true});
    return {subs:markUnavailable(subs),note};
  }
  /* Named-seller deals on newer deployments wait here until the
     seller accepts (delivery clock starts) or rejects (full refund).
     Older deployments never produce this state. */
  if(deal.state==="PENDING_SELLER_ACCEPT"){
    if(acceptExpired(deal)){
      note=t("acceptExpiredNote");
      subs.push({kind:"expireSellerAccept",label:t("actExpireSellerAccept"),primary:true});
      if(isSeller) subs.push({kind:"rejectDeal",label:t("actRejectDeal"),danger:true});
      if(isBuyer) subs.push({kind:"cancel",label:t("actCancel"),danger:true});
    }else if(isSeller){
      note=t("pendingSellerYouNote");
      subs.push({kind:"acceptDeal",label:t("actAcceptDeal"),primary:true});
      subs.push({kind:"rejectDeal",label:t("actRejectDeal"),danger:true});
    }else if(isBuyer){
      note=t("pendingSellerNote");
      subs.push({kind:"cancel",label:t("actCancel"),danger:true});
    }
    return {subs:markUnavailable(subs),note};
  }
  /* A milestone judged at 0% pauses the deal: the buyer continues
     or terminates within 7 days, then anyone may refund the rest. */
  if(deal.state==="PAUSED"){
    if(pauseExpired(deal)){
      note=t("pauseExpiredNote");
      subs.push({kind:"expirePause",label:t("actExpirePause"),primary:true});
      if(isBuyer) subs.push({kind:"terminateDeal",label:t("actTerminateDeal"),danger:true});
    }else if(isBuyer){
      note=t("pausedYouNote");
      subs.push({kind:"continueDeal",label:t("actContinueDeal"),primary:true});
      subs.push({kind:"terminateDeal",label:t("actTerminateDeal"),danger:true});
    }else if(isSeller){
      note=t("pausedSellerNote");
    }else{
      note=t("pausedNote");
    }
    if(abandonAct) subs.push(abandonAct);
    return {subs:markUnavailable(subs),note};
  }
  if(!deal.sellerAssigned||!(isBuyer||isSeller)) return {subs:markUnavailable(subs),note};
  if(waiting){ note=t("cancelBlockedWaiting");
    if(abandonAct) subs.push(abandonAct);
    return {subs:markUnavailable(subs),note}; }
  const active=deal.milestones.find(m=>m.state==="OPEN");
  if(!active){ if(abandonAct) subs.push(abandonAct); return {subs:markUnavailable(subs),note}; }
  const deadline=active.deliveryDeadline||deal.deliveryDeadline;
  const pastDeadline=deadline>0&&nowSec()>deadline;
  const midpoint=cancelMidpoint(deal,active);
  const firstHalf=midpoint>0&&nowSec()<=midpoint;
  const requestLive=deal.cancelRequested
    &&!(deal.cancelRequestExpiresAt>0&&nowSec()>deal.cancelRequestExpiresAt);
  if(requestLive){
    /* Either party may have proposed: the proposer withdraws,
       the other party approves. Reading the buyer as the
       proposer unconditionally would offer each side the
       other's button -- both reverts -- on a seller-filed
       request. */
    if(cancelRequestRole(deal,me)==="proposer"){
      note=t("cancelRequestedByYou")
        +(deal.cancelRequestExpiresAt?" "+t("cancelRequestExpires",{time:fmtTs(deal.cancelRequestExpiresAt)}):"");
      subs.push({kind:"withdrawCancel",label:t("actWithdrawCancel")});
    }else if(pastDeadline){
      note=t("cancelPastDeadline");
    }else{
      note=t("cancelRequestedByThem")
        +(deal.cancelRequestExpiresAt?" "+t("cancelRequestExpires",{time:fmtTs(deal.cancelRequestExpiresAt)}):"");
      subs.push({kind:"approveCancel",label:t("actApproveCancel"),danger:true});
    }
    if(abandonAct) subs.push(abandonAct);
    return {subs:markUnavailable(subs),note};
  }
  if(pastDeadline){ note=t("cancelPastDeadline");
    if(abandonAct) subs.push(abandonAct);
    return {subs:markUnavailable(subs),note}; }
  const expiredNote=deal.cancelRequested?t("cancelRequestExpired")+" ":"";
  if(isBuyer){
    if(firstHalf&&!everDelivered(active)){
      subs.push({kind:"cancel",label:t("actCancel"),danger:true});
      note=expiredNote+t("cancelDirectUntil",{time:fmtTs(midpoint)});
    }else{
      if(canRequestCancel(deal,active,me,nowSec()))
        subs.push({kind:"requestCancel",label:t("actRequestCancel")});
      note=expiredNote+(everDelivered(active)?t("cancelAfterDelivery")
        :(midpoint?t("cancelNeedsSeller",{time:fmtTs(midpoint)}):""));
    }
  }else{
    /* The seller may propose a mutual cancellation too --
       without it their only exits are a penalized abandonment
       or waiting out the deadline, even when both sides would
       rather end the deal. Optional, never pending work. */
    if(canRequestCancel(deal,active,me,nowSec()))
      subs.push({kind:"requestCancel",label:t("actRequestCancel"),
        feature:"sellerRequestCancel"});
    if(everDelivered(active)){
      note=expiredNote+t("cancelAfterDelivery");
    }else if(midpoint){
      note=expiredNote+t(firstHalf?"cancelSellerViewFirst":"cancelSellerViewAfter",{time:fmtTs(midpoint)});
    }else{
      note=expiredNote;
    }
    if(subs.some(a=>a.kind==="requestCancel"))
      note=(note?note+" ":"")+t("cancelSellerCanRequest");
  }
  if(abandonAct) subs.push(abandonAct);
  return {subs:markUnavailable(subs),note};
}
/* One pinned page: link (only linkified when it passes the same
   public-https check the contract applies), shortened snapshot
   hash with copy, and the excerpt when the view carries one.
   List views arrive with excerpts emptied and URLs query-stripped
   by the contract, so cards built from them show link + hash only;
   the full excerpt appears on the single-deal detail read. */
function evidencePageHtml(item,label){
  const urlOk=item.url&&checkDeliveryUrl(item.url).ok;
  return `<div class="ev-page">
    <div class="ev-page-head"><span class="ev-page-label">${esc(label)}</span>
      ${item.url?(urlOk
        ?`<a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.url)}${extLinkNote()}</a>`
        :`<span class="ev-page-url">${esc(item.url)}</span>`):""}</div>
    ${item.evidenceHash?`<div class="ev-hash">${esc(t("evidenceHash"))}: <span title="${esc(item.evidenceHash)}">${esc(short(item.evidenceHash))}</span>
      <button type="button" class="copy-btn" data-copy-hash="${esc(item.evidenceHash)}" aria-label="${esc(t("copy"))} · ${esc(label)} · ${esc(t("evidenceHash"))}">${esc(t("copy"))}</button></div>`:""}
    ${item.evidenceExcerpt?`<details><summary>${esc(t("evidenceExcerpt"))}</summary>
      <div class="ev-excerpt" tabindex="0" aria-label="${esc(t("evidenceExcerpt"))}">${esc(item.evidenceExcerpt)}</div></details>`:""}
  </div>`;
}
/* Local SHA-256 verification of a file commitment: the buyer drops
   or picks the file they received and this page hashes it in the
   browser (never uploaded) and compares against the hash pinned
   at submission. Results are kept by expected hash so a section
   re-render or language switch does not erase the verdict. */
const fileVerifyResults=new Map();   // expected hash -> result
function fileVerifyResultHtml(expected,committedName){
  const r=fileVerifyResults.get(expected);
  if(!r) return "";
  if(r.state==="hashing")
    return `<div class="ev-verify-result pending">${esc(t("fileVerifyHashing",{name:r.fileName}))}</div>`;
  if(r.state==="unavailable")
    return `<div class="ev-verify-result bad">${esc(t("fileVerifyUnavailable"))}</div>`;
  if(r.state==="failed")
    return `<div class="ev-verify-result bad">${esc(t("fileVerifyFailed"))}</div>`;
  if(r.state==="match")
    return `<div class="ev-verify-result ok">✓ ${esc(t(
      r.fileName===committedName?"fileVerifyMatch":"fileVerifyMatchRenamed",
      {name:r.fileName}))}</div>`;
  return `<div class="ev-verify-result bad">✕ ${esc(t("fileVerifyMismatch",{name:r.fileName}))}
    <div class="ev-hash">${esc(t("fileVerifyActual"))}: <span title="${esc(r.actual)}">${esc(short(r.actual))}</span>
      <button type="button" class="copy-btn" data-copy-hash="${esc(r.actual)}" aria-label="${esc(t("copy"))} · ${esc(t("fileVerifyActual"))}">${esc(t("copy"))}</button></div></div>`;
}
function paintFileVerify(expected){
  document.querySelectorAll("[data-verify-zone]").forEach(zone=>{
    if(zone.dataset.expected!==expected) return;
    const box=zone.querySelector("[data-verify-result]");
    if(box) box.innerHTML=fileVerifyResultHtml(
      expected,zone.dataset.committedName||"");
  });
}
async function verifyCommittedFile(zone,fileList){
  const expected=zone.dataset.expected;
  const committedName=zone.dataset.committedName||"";
  const files=[...(fileList||[])];
  if(!expected||!files.length) return;
  /* Several files dropped at once: the one carrying the committed
     name is the one being checked. */
  const file=files.find(f=>f.name===committedName)||files[0];
  if(!window.crypto||!crypto.subtle||!crypto.subtle.digest){
    fileVerifyResults.set(expected,{state:"unavailable"});
    paintFileVerify(expected);
    return;
  }
  fileVerifyResults.set(expected,{state:"hashing",fileName:file.name});
  paintFileVerify(expected);
  try{
    const digest=await crypto.subtle.digest(
      "SHA-256",await file.arrayBuffer());
    const actual=[...new Uint8Array(digest)]
      .map(b=>b.toString(16).padStart(2,"0")).join("");
    fileVerifyResults.set(expected,{
      state:actual===expected?"match":"mismatch",
      fileName:file.name,actual});
  }catch(e){
    console.warn("file verify",e);
    fileVerifyResults.set(expected,{state:"failed"});
  }
  paintFileVerify(expected);
}
document.addEventListener("click",e=>{
  const pick=e.target.closest("[data-verify-pick]");
  if(!pick) return;
  const input=pick.closest("[data-verify-zone]")
    ?.querySelector("[data-verify-input]");
  if(input) input.click();
});
document.addEventListener("change",e=>{
  const input=e.target.closest&&e.target.closest("[data-verify-input]");
  if(!input) return;
  const zone=input.closest("[data-verify-zone]");
  if(zone) verifyCommittedFile(zone,input.files);
  input.value="";   // picking the same file again re-checks it
});
document.addEventListener("dragover",e=>{
  const zone=e.target.closest&&e.target.closest("[data-verify-zone]");
  if(!zone) return;
  e.preventDefault();
  if(e.dataTransfer) e.dataTransfer.dropEffect="copy";
  zone.classList.add("drag-over");
});
document.addEventListener("dragleave",e=>{
  const zone=e.target.closest&&e.target.closest("[data-verify-zone]");
  if(zone&&!zone.contains(e.relatedTarget))
    zone.classList.remove("drag-over");
});
document.addEventListener("drop",e=>{
  const zone=e.target.closest&&e.target.closest("[data-verify-zone]");
  if(!zone) return;
  e.preventDefault();
  zone.classList.remove("drag-over");
  verifyCommittedFile(zone,e.dataTransfer&&e.dataTransfer.files);
});
function deliveryFilesHtml(files){
  if(!files.length) return "";
  return `<div class="ev-files">
    <span class="ev-files-title">${esc(t("deliveryFilesTitle",{n:files.length}))}</span>
    ${files.map(f=>{
      const expected=/^[0-9a-fA-F]{64}$/.test(f.sha256||"")
        ?String(f.sha256).toLowerCase():"";
      return `<div class="ev-file"${expected
        ?` data-verify-zone data-expected="${esc(expected)}" data-committed-name="${esc(f.name||"")}"`:""}>
      <span class="ev-file-name">${esc(f.name||"—")}</span>
      ${f.sha256?`<span class="ev-hash">${esc(t("fileHashLabel"))}: <span title="${esc(f.sha256)}">${esc(short(f.sha256))}</span>
        <button type="button" class="copy-btn" data-copy-hash="${esc(f.sha256)}" aria-label="${esc(t("copy"))} · ${esc(f.name)} · ${esc(t("fileHashLabel"))}">${esc(t("copy"))}</button></span>`:""}
      ${expected?`<div class="ev-verify">
        <span class="ev-verify-drop">${esc(t("fileVerifyDrop"))}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-verify-pick aria-label="${esc(t("fileVerifyBtn"))} · ${esc(f.name||"")}">${esc(t("fileVerifyBtn"))}</button>
        <input type="file" data-verify-input hidden aria-label="${esc(t("fileVerifyBtn"))} · ${esc(f.name||"")}">
        <span class="ev-verify-local">${esc(t("fileVerifyLocal"))}</span>
        <div data-verify-result aria-live="polite">${fileVerifyResultHtml(expected,f.name||"")}</div>
      </div>`:""}
    </div>`;}).join("")}
    <div class="ev-note">${esc(t("deliveryFilesNote"))}</div>
  </div>`;
}
function evidenceHtml(m){
  /* Older records carry only the primary hash/excerpt; newer ones
     carry every pinned page in evidenceItems (primary first) plus
     any file commitments. Both shapes render the same box. */
  const items=Array.isArray(m.evidenceItems)?m.evidenceItems:[];
  const files=Array.isArray(m.deliveryFiles)?m.deliveryFiles:[];
  if(!items.length&&!files.length&&!m.evidenceHash&&!m.evidenceExcerpt){
    return (m.state==="DELIVERED"||m.state==="DISPUTED")
      ?`<div class="evidence"><span class="ev-title">${esc(t("evidenceTitle"))}</span>
        <div class="ev-meta">${esc(t("evidenceMissing"))}</div></div>`:"";
  }
  const pages=items.length
    ?items.map((item,i)=>evidencePageHtml(item,
        i===0?t("evidencePrimaryPage"):t("evidenceExtraPage",{n:i}))).join("")
    :`${m.evidenceHash?`<div class="ev-hash">${esc(t("evidenceHash"))}: <span title="${esc(m.evidenceHash)}">${esc(short(m.evidenceHash))}</span>
      <button type="button" class="copy-btn" data-copy-hash="${esc(m.evidenceHash)}" aria-label="${esc(t("copy"))} · ${esc(t("evidenceHash"))}">${esc(t("copy"))}</button></div>`:""}
    ${m.evidenceExcerpt?`<details><summary>${esc(t("evidenceExcerpt"))}</summary>
      <div class="ev-excerpt" tabindex="0" aria-label="${esc(t("evidenceExcerpt"))}">${esc(m.evidenceExcerpt)}</div></details>`:""}`;
  return `<div class="evidence">
    <span class="ev-title">${esc(t("evidenceTitle"))}</span>
    ${m.deliveredAt?`<div class="ev-meta">${esc(t("evidenceSubmittedAt",{time:fmtTs(m.deliveredAt)}))}</div>`:""}
    ${pages}
    ${deliveryFilesHtml(files)}
    <div class="ev-note">${esc(t("evidenceNote"))}</div>
  </div>`;
}
/* Delivery version timeline: every landed submission of the
   milestone, oldest first, from the append-only history
   (interface 9) -- or, against an older deployment, the
   standing version only with the incomplete note. Origins
   and hashes only, exactly as recorded; the standing version
   is the one adjudication reads. */
function deliveryHistoryHtml(m){
  const history=deliveryHistoryView(m);
  if(!history.total) return "";
  const rows=history.versions.map((entry,i)=>{
    const standing=i===history.versions.length-1;
    const flags=[
      entry.round?t("deliveryRoundLabel",{n:entry.round}):"",
      entry.resubmission?t("deliveryResubmission"):"",
      entry.sameEvidence?t("deliverySameEvidence"):"",
      standing?t("deliveryStandingVersion"):"",
    ].filter(Boolean).join(" · ");
    const pages=entry.evidencePages||[];
    const files=entry.deliveryFiles||[];
    return `<div class="ev-page">
      <div class="ev-page-head"><span class="ev-page-label">${esc(t("deliveryVersionLabel",{v:entry.version}))}</span>
        ${entry.submittedAt?esc(fmtTs(entry.submittedAt)):""}
        ${flags?`<span class="ev-meta"> · ${esc(flags)}</span>`:""}</div>
      ${entry.deliveryUrlOrigin?`<div class="ev-meta">${esc(entry.deliveryUrlOrigin)}</div>`:""}
      ${entry.deliveryNote?`<div class="note">${esc(entry.deliveryNote)}</div>`:""}
      ${entry.evidenceHash?`<div class="ev-hash">${esc(t("evidenceHash"))}: <span title="${esc(entry.evidenceHash)}">${esc(short(entry.evidenceHash))}</span>
        <button type="button" class="copy-btn" data-copy-hash="${esc(entry.evidenceHash)}" aria-label="${esc(t("copy"))} · ${esc(t("deliveryVersionLabel",{v:entry.version}))} · ${esc(t("evidenceHash"))}">${esc(t("copy"))}</button></div>`:""}
      ${pages.length>1?`<div class="ev-meta">${esc(t("deliveryHistoryPages",{n:pages.length}))}</div>`:""}
      ${files.length?`<div class="ev-meta">${esc(t("deliveryHistoryFiles",{n:files.length}))}: ${files.map(f=>esc(f.name)).join(", ")}</div>`:""}
    </div>`;
  }).join("");
  return `<div class="evidence">
    <details>
      <summary>${esc(t("deliveryHistoryTitle",{n:history.total}))}</summary>
      ${history.complete
        ?`<div class="ev-note">${esc(t("deliveryHistoryNote"))}</div>`
        :`<div class="ev-note">${esc(t("deliveryHistoryIncomplete"))}</div>`}
      ${rows}
    </details>
  </div>`;
}
function judgeHtml(m){
  if(m.state!=="DISPUTED") return "";
  const ready=judgeFallbackReady(m);
  return `<div class="judge-box">
    ${m.judgeDeadline?`<div class="jb-row"><b>${esc(t("judgeDeadline"))}:</b> ${deadlineHtml(m.judgeDeadline)}</div>`:""}
    <div class="jb-row">${esc(t("judgeFailures",{n:m.judgeFailures||0}))}</div>
    ${m.lastJudgeError?`<div class="jb-row jb-err">${esc(t("judgeLastError",{msg:m.lastJudgeError}))}</div>`:""}
    ${m.disputeSource==="review_timeout"
      ?`<div class="jb-row">${esc(t("disputeReviewTimeoutNote"))}</div>`:""}
    ${evidencePeriodOpen(m)?`<div class="jb-row">${esc(t("judgeEvidencePeriod",{time:fmtTs(m.judgeNextAt)}))}</div>`
      :judgeCoolingDown(m)?`<div class="jb-row">${esc(t("judgeCooldown",{time:fmtTs(m.judgeNextAt)}))}</div>`:""}
    <div class="jb-fallback">${esc(ready
      ?t(judgeForcedAttempt(m)?"judgeFallbackJudgeFirstReady"
        :judgeExhausted(m)&&!judgeDeadlinePassed(m)
          ?"judgeFallbackExhaustedReady":"judgeFallbackReady",
        {hard:fmtTs(m.judgeDeadline+JUDGE_HARD_FALLBACK_DELAY)})
      :(m.judgeDeadline
        ?t((m.judgeFailures||0)===0?"judgeFallbackAtJudgeFirst":"judgeFallbackAt",
          {time:fmtTs(m.judgeDeadline),
           hard:fmtTs(m.judgeDeadline+JUDGE_HARD_FALLBACK_DELAY)})
        :""))}</div>
  </div>`;
}
function settlementHtml(deal,m){
  if((m.state!=="DISPUTED"&&m.state!=="DELIVERED")
      ||!m.settlementProposer) return "";
  const mine=account&&sameAddr(account,m.settlementProposer);
  const live=settlementLive(m);
  const split=splitWei(m.amountWei,m.settlementPercent);
  return `<div class="judge-box" style="border-color:rgba(201,164,92,.5);background:rgba(201,164,92,.07)">
    <div class="jb-row"><b>${esc(t("settlementTitle"))}</b></div>
    <div class="jb-row">${esc(t(mine?"settlementByYou":"settlementByThem",{p:m.settlementPercent}))}</div>
    <div class="jb-row">${esc(t("sumSellerReceives"))} ${fmtWei(split.sellerWei)} GEN · ${esc(t("sumBuyerRefund"))} ${fmtWei(split.buyerWei)} GEN</div>
    ${live&&m.settlementExpiresAt?`<div class="jb-row">${esc(t("settlementExpires",{time:fmtTs(m.settlementExpiresAt)}))}</div>`:""}
    ${!live?`<div class="jb-fallback">${esc(t("settlementExpired"))}</div>`:""}
  </div>`;
}
function verdictHtml(m){
  if(!(m.state==="SETTLED"||m.state==="RELEASED"||m.verdict)) return "";
  const split=closedSplit(m);
  const outcomeKey=m.outcome?"outcome_"+m.outcome:"";
  /* With a partial release the closing percent splits only the
     remainder; the share of the whole milestone is the overall
     percent, and split.sellerWei already includes the early
     release. */
  const gotPct=(m.partialReleasedWei&&m.partialReleasedWei!=="0")
    ?m.overallSellerPercent:m.sellerPercent;
  return `<div class="verdict"><b>${esc(t("verdictWord"))}${m.verdict?": "+esc(verdictLabel(m.verdict)):""}</b>
    ${outcomeKey&&t(outcomeKey)!==outcomeKey?" · "+esc(t(outcomeKey)):""}
    ${gotPct!==null&&gotPct!==undefined?" · "+esc(t("sellerGot",{p:gotPct})):""}
    ${split?`<br>${esc(t("sumSellerReceives"))} ${fmtWei(split.sellerWei)} GEN · ${esc(t("sumBuyerRefund"))} ${fmtWei(split.buyerWei)} GEN`:""}
    ${m.verdictReason?`<br>${esc(m.verdictReason)}`:""}</div>`;
}
function milestoneHtml(deal,m,opts={}){
  const acts=opts.actions===false?[]:milestoneActions(deal,m);
  const showTitle=!deal.single||deal.milestones.length>1;
  const urlOk=checkDeliveryUrl(m.deliveryUrl||"").ok;
  const deadline=(m.state==="OPEN"&&(m.deliveryDeadline||deal.deliveryDeadline))
      ?`<div class="meta">${esc(t("deliveryBy"))}: ${deadlineHtml(m.deliveryDeadline||deal.deliveryDeadline)}</div>`
    :(m.state==="DELIVERED"&&(m.reviewDeadline||deal.reviewDeadline))
      ?`<div class="meta">${esc(t("reviewBy"))}: ${deadlineHtml(m.reviewDeadline||deal.reviewDeadline)}</div>`:"";
  return `<div class="ms" data-ms-idx="${m.index}">
    <div class="ms-top"><span class="idx">${m.index+1}</span>
      <h4>${esc(showTitle?(m.title||t("milestoneN",{n:m.index+1})):t("milestoneN",{n:1}))}</h4>
      ${stateBadge(m.state)}</div>
    <div class="ms-amount">${fmtWei(m.amountWei)} <small>GEN</small></div>
    ${m.criteria&&m.criteria!==deal.criteria?`<div class="ms-criteria">${esc(m.criteria)}</div>`:""}
    ${m.state==="PENDING"?`<div class="pending-note">${esc(t("pendingNote"))}</div>`:""}
    ${deadline}
    ${(m.deliveryExtensionCount||0)>0?`<div class="meta">${esc(t("extensionNote",
      {n:m.deliveryExtensionCount,
       d:windowText(m.deliveryExtendedSeconds)
         ||((m.deliveryExtendedSeconds||0)+"s")}))}${
      (m.deliveryExtensionCount||0)>=MAX_DELIVERY_EXTENSIONS
        &&m.state==="OPEN"
        ?" · "+esc(t("extensionLimitReached")):""}</div>`:""}
    ${(m.reviewExtensionCount||0)>0?`<div class="meta">${esc(t("reviewExtensionNote",
      {n:m.reviewExtensionCount,
       d:windowText(m.reviewExtendedSeconds)
         ||((m.reviewExtendedSeconds||0)+"s")}))}${
      (m.reviewExtensionCount||0)>=MAX_REVIEW_EXTENSIONS
        &&m.state==="DELIVERED"
        ?" · "+esc(t("reviewExtensionLimitReached")):""}</div>`:""}
    ${m.deliveryUrl?`<div class="delivery">${esc(t("deliveryLink"))}: ${urlOk
      ?`<a href="${esc(m.deliveryUrl)}" target="_blank" rel="noopener noreferrer">${esc(m.deliveryUrl)}${extLinkNote()}</a>`
      :esc(m.deliveryUrl)}${m.deliveryNote?`<div class="note">${esc(m.deliveryNote)}</div>`:""}</div>`:""}
    ${evidenceHtml(m)}
    ${deliveryHistoryHtml(m)}
    ${m.disputeReason&&m.state==="DISPUTED"?`<div class="verdict" style="border-left-color:var(--red)"><b>${esc(t("disputeReasonLabel"))}</b><br>${esc(m.disputeReason)}</div>`:""}
    ${m.partialReleasedWei&&m.partialReleasedWei!=="0"?`<div class="meta">${esc(t("partialNote",{amt:fmtWei(m.partialReleasedWei),p:m.partialReleasePercent,orig:fmtWei(m.originalAmountWei||m.amountWei),rest:fmtWei(m.amountWei)}))}</div>`:""}
    ${m.disputeResponse?`<div class="verdict"><b>${esc(t("disputeResponseLabel"))}</b><br>${esc(m.disputeResponse)}</div>`:""}
    ${m.disputeReply?`<div class="verdict"><b>${esc(t("disputeReplyLabel"))}</b><br>${esc(m.disputeReply)}</div>`:""}
    ${judgeHtml(m)}
    ${settlementHtml(deal,m)}
    ${(m.deliveryVersion||0)>0&&["DELIVERED","DISPUTED"].includes(m.state)
      ?`<div class="meta">${esc(t("resubmitNote",{v:m.deliveryVersion,n:m.resubmitCount||0}))}</div>`:""}
    ${m.state==="DELIVERED"&&(m.resubmitCount||0)>=2
      ?`<div class="meta">${esc(t("resubmitLimit"))}</div>`:""}
    ${(m.revisionCount||0)>0||m.state==="DELIVERED"
      ?`<div class="meta revision-rounds">${esc(t("revisionRounds",{n:m.revisionCount||0}))}${
        (m.revisionCount||0)>=3?" · "+esc(t("revisionLimitReached")):""}</div>`:""}
    ${m.revisionNote&&m.state==="OPEN"?`<div class="verdict">${esc(t("revisionWord",{n:m.revisionCount||1}))}<br>${esc(m.revisionNote)}</div>`:""}
    ${verdictHtml(m)}
    ${reviewHtml(m)}
    ${acts.length?`<div class="ms-acts">${acts.map(a=>
      `<button type="button" class="btn ${a.primary?"btn-gold":"btn-ghost"} btn-sm" data-write
        data-act="${a.kind}" data-id="${deal.id}" data-idx="${m.index}"
        aria-label="${esc(a.label)} · ${esc(t("receiptDeal",{id:deal.id}))} · ${esc(t("milestoneN",{n:m.index+1}))}${a.unavailable?" · "+esc(a.unavailable):""}"
        ${a.unavailable?`data-capability-unavailable title="${esc(a.unavailable)}"`:""}
        ${writeBlocked()||a.unavailable?"disabled":""}>${esc(a.label)}</button>`).join("")}${unavailableNoteHtml(acts)}</div>`:""}
  </div>`;
}
function dealNeedsAction(deal){
  /* Proposing (or revoking) a settlement is optional, not pending
     work; accepting the other side's proposal is. */
  return deal.milestones.some(m=>milestoneActions(deal,m)
      .some(a=>!a.unavailable
        &&a.kind!=="proposeSettlement"&&a.kind!=="revokeSettlement"
        &&a.kind!=="extendDeadline"&&a.kind!=="extendReviewDeadline"
        &&a.kind!=="releasePartial"
        &&a.kind!=="leaveReview"&&a.kind!=="replyReview"))
    ||dealLevelActions(deal).subs.some(a=>
      ["approveCancel","acceptDeal","rejectDeal","expireSellerAccept",
       "continueDeal","terminateDeal","expirePause"].includes(a.kind));
}
/* Pending-action count on the My Deals nav entry, so work waiting on
   the user is visible from anywhere on the page. */
let navActionCount=0;
function updateDocumentTitle(){
  const base=lang==="zh"
    ?"Agent Escrow — 智能体雇智能体，交付验收后付款"
    :"Agent Escrow — Hire agents and people, pay on proof";
  document.title=(navActionCount>0?`(${navActionCount}) `:"")+base;
}
function renderNavBadge(){
  const badge=$("navMineBadge"), link=$("navMine");
  if(!badge||!link) return;
  const n=account&&Array.isArray(cache.mine)
    ?cache.mine.filter(dealNeedsAction).length:0;
  if(n!==navActionCount){ navActionCount=n; updateDocumentTitle(); }
  badge.hidden=n===0;
  setLiveText(badge,n>99?"99+":String(n));
  if(n>0){
    const label=t("navMinePending",{n});
    if(link.getAttribute("aria-label")!==label)
      link.setAttribute("aria-label",label);
  }else if(link.hasAttribute("aria-label"))
    link.removeAttribute("aria-label");
}
function fillMineFilters(){
  const stateSel=$("mineState");
  if(!stateSel) return;
  document.querySelectorAll("[data-mine-tab]").forEach(b=>{
    const on=b.dataset.mineTab===mineRole;
    b.classList.toggle("on",on);
    b.setAttribute("aria-selected",on?"true":"false");
  });
  /* Needs-action is its own toggle beside the state filter, so
     it can combine with a state (e.g. disputed deals waiting on
     you) instead of replacing it. */
  stateSel.innerHTML=`<option value="ALL">${esc(t("filterAllStates"))}</option>
    <option value="ACTIVE">${esc(t("filterStateActive"))}</option>
    <option value="TERMINAL">${esc(t("filterTerminal"))}</option>`
    +MINE_STATES.map(st=>`<option value="${st}">${esc(stateLabel(st))}</option>`).join("");
  stateSel.value=mineState;
  const actionToggle=$("mineNeedsAction");
  if(actionToggle) actionToggle.checked=mineNeedsAction;
}
function mineVisible(){
  return (cache.mine||[]).filter(d=>{
    if(mineRole==="BUYER"&&!sameAddr(account,d.buyer)) return false;
    if(mineRole==="SELLER"&&!sameAddr(account,d.seller)) return false;
    if(mineNeedsAction&&!dealNeedsAction(d)) return false;
    if(!dealMatchesQuery(d,mineQuery)) return false;
    if(mineState==="ALL") return true;
    if(mineState==="ACTIVE") return !TERMINAL_STATES.includes(d.state);
    if(mineState==="TERMINAL") return TERMINAL_STATES.includes(d.state);
    return d.state===mineState;
  });
}
function myDealCard(d){
  const isBuyer=sameAddr(account,d.buyer);
  const other=isBuyer?d.seller:d.buyer;
  const {subs,note}=dealLevelActions(d);
  return `<article class="deal deal-wide" data-deal-id="${d.id}">${dealCardHead(d)}
    ${dealNeedsAction(d)?`<div><span class="action-chip">${esc(t("needsAction"))}</span></div>`:""}
    ${nextStepHtml(d)}
    <div class="meta"><b>${esc(isBuyer?t("roleBuyer"):t("roleSeller"))}</b> · ${esc(t("counterparty"))}
      ${isZero(other)?esc(t("unassigned")):addrBtn(other)}
      · ${esc(t("milestonesWord",{n:d.milestones.length}))}</div>
    ${deadlineMeta(d)}
    ${minScoreChip(d)}
    ${budgetChipHtml(d)}
    ${tagsHtml(d)}
    ${criteriaHtml(d)}
    ${bidsHtml(d)}
    ${progressHtml(d)}
    <div class="ms-list">${d.milestones.map(m=>milestoneHtml(d,m)).join("")}</div>
    ${note?`<div class="meta" style="margin-top:14px">${esc(note)}</div>`:""}
    <div class="sub-acts">${shareBtn(d)}${repeatBtn(d)}${auditBtns(d)}${subs.map(a=>
      `<button type="button" class="btn ${a.primary?"btn-gold":"btn-ghost"} btn-sm ${a.danger?"btn-danger-text":""}" data-write
        data-act="${a.kind}" data-id="${d.id}" data-idx="0"
        aria-label="${esc(a.label)} · ${esc(t("receiptDeal",{id:d.id}))}${a.unavailable?" · "+esc(a.unavailable):""}"
        ${a.unavailable?`data-capability-unavailable title="${esc(a.unavailable)}"`:""}
        ${writeBlocked()||a.unavailable?"disabled":""}>${esc(a.label)}</button>`).join("")}${unavailableNoteHtml(subs)}</div>
  </article>`;
}
function updateMineMore(){
  const more=$("mineMore"); if(!more) return;
  const hadFocus=document.activeElement===more;
  more.hidden=!account||!mineHasMore||cache.mine===null||!!loadErr.mine;
  if(more.hidden&&hadFocus) $("mine").focus({preventScroll:true});
  setBusyDisabled(more,mineLoadingMore);
  more.textContent=mineLoadingMore?t("loading"):t("loadMoreDeals");
}
/* ---- seller availability (interface 15) ----
   The connected seller's away mark, read from
   get_seller_availability beside My Deals. While it is
   live no new commitment can form with this account, so
   the panel, the bid form and every pre-signing check
   below say so before a wallet prompt; deals already
   accepted keep their clocks. A deployment that predates
   interface 15 keeps the panel visible but disabled with
   the reason. */
function normAvailability(raw,address){
  const d=parseMaybe(raw);
  if(!d||typeof d!=="object") return null;
  const until=num(pick(d,["unavailable_until"],0),0);
  const away=pick(d,["unavailable"],false)===true
    &&until>nowSec();
  return {seller:String(pick(d,["seller"],address)||address),
    available:!away,unavailable:away,
    unavailable_until:away?until:0,
    note:away?String(pick(d,["note"],"")||""):"",
    set_at:away?num(pick(d,["set_at"],0),0):0};
}
async function readAvailability(address){
  if(featureAvailable(interfaceVersion,
      "sellerAvailability")===false) return null;
  try{
    return normAvailability(
      await read("get_seller_availability",[address]),address);
  }catch(e){
    if(featureAvailable(interfaceVersion,
        "sellerAvailability")===true) throw e;
    console.warn("get_seller_availability",e);
    return null;
  }
}
async function loadMyAvailability(){
  const acct=account;
  if(!acct){ myAvailability=null;
    myAvailabilityAccount=null; return; }
  if(!sameAddr(acct,myAvailabilityAccount)){
    myAvailability=null; myAvailabilityAccount=acct;
  }
  try{
    const fresh=await readAvailability(acct);
    if(account!==acct) return;
    if(fresh) myAvailability=fresh;
  }catch(e){ console.warn("get_seller_availability",e); }
  renderMineAvailability();
}
/* Pre-signing gate shared by the flows that form a new
   commitment. Returns a blocking message, or "" to go on.
   A failed read on a deployment known to carry the view
   blocks with the refresh error rather than waving the
   signer into a revert; an unknown capability that fails
   to answer lets the contract decide, as before. */
async function availabilityBlock(address,key){
  let av=null;
  try{ av=await readAvailability(address); }
  catch(e){ return t("errRefreshFailed"); }
  if(av&&av.unavailable)
    return t(key,{time:fmtTs(av.unavailable_until)});
  return "";
}
function renderMineAvailability(){
  const panel=$("mineAvailability");
  if(!panel) return;
  if(!account){ panel.hidden=true;
    setSectionHtml(panel,""); return; }
  const gated=featureAvailable(interfaceVersion,
    "sellerAvailability")===false;
  const av=sameAddr(myAvailabilityAccount,account)
    ?myAvailability:null;
  const away=!!(av&&av.unavailable
    &&av.unavailable_until>nowSec());
  const days=away?Math.max(1,Math.min(90,Math.ceil(
    (av.unavailable_until-nowSec())/86400))):7;
  panel.hidden=false;
  const changed=setSectionHtml(panel,
    `<div class="reminders-head"><div>`
    +`<h3>${esc(t("availabilityTitle"))}</h3>`
    +`<p>${esc(t("availabilitySub"))}</p></div></div>`
    +`<p class="reminders-none">${esc(away
      ?t("availabilityNowAway",
        {time:fmtTs(av.unavailable_until)})
      :t("availabilityNowAvailable"))}`
    +(away&&av.note?`<br>${esc(t("availabilityNoteShown",
        {note:av.note}))}`:"")+`</p>`
    +(gated?`<p><span class="capability-note">${esc(
        capabilityReason("sellerAvailability",
          t("availabilityTitle")))}</span></p>`:"")
    +`<div class="availability-form">`
    +`<label><b>${esc(t("availabilityDaysLabel"))}</b>`
    +`<input id="availabilityDays" type="number" min="1"`
    +` max="90" step="1" inputmode="numeric"`
    +` value="${days}" ${gated||writeBlocked()?"disabled":""}`
    +` aria-label="${esc(t("availabilityDaysLabel"))}"></label>`
    +`<label><b>${esc(t("availabilityNoteLabel"))}</b>`
    +`<input id="availabilityNote" maxlength="280"`
    +` autocomplete="off" placeholder="${esc(
        t("availabilityNotePh"))}"`
    +` value="${away?esc(av.note):""}"`
    +` ${gated||writeBlocked()?"disabled":""}`
    +` aria-label="${esc(t("availabilityNoteLabel"))}"></label>`
    +`<div class="card-actions">`
    +`<button type="button" class="btn btn-gold btn-sm"`
    +` data-write id="availabilitySetBtn"`
    +` ${gated||writeBlocked()?"disabled":""}>${esc(t(
        away?"availabilityUpdate":"availabilitySet"))}</button>`
    +(away?`<button type="button" class="btn btn-ghost btn-sm"`
      +` data-write id="availabilityClearBtn"`
      +` ${gated||writeBlocked()?"disabled":""}>${esc(
          t("availabilityClear"))}</button>`:"")
    +`</div></div>`);
  if(changed){
    const setBtn=$("availabilitySetBtn");
    if(setBtn) setBtn.addEventListener("click",
      setAvailabilityFlow);
    const clearBtn=$("availabilityClearBtn");
    if(clearBtn) clearBtn.addEventListener("click",
      clearAvailabilityFlow);
  }
}
async function setAvailabilityFlow(){
  if(featureAvailable(interfaceVersion,
      "sellerAvailability")===false){
    toast(capabilityReason("sellerAvailability",
      t("availabilityTitle")),true); return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  const daysEl=$("availabilityDays"), noteEl=$("availabilityNote");
  const days=Number(daysEl?daysEl.value:"");
  const note=(noteEl?noteEl.value:"").trim();
  if(!Number.isInteger(days)||days<1||days>90){
    toast(t("availabilityErrDays"),true);
    if(daysEl) daysEl.focus(); return;
  }
  if(charCount(note)>280||textFieldProblem(note)){
    toast(t("availabilityErrNote"),true);
    if(noteEl) noteEl.focus(); return;
  }
  const until=nowSec()+days*86400;
  const av=myAvailability;
  if(av&&av.unavailable&&av.note===note
      &&Math.abs(av.unavailable_until-until)<3600){
    toast(t("availabilityErrSame"),true); return;
  }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const ok=await openModal({
      title:t("modalAvailabilityTitle"),
      desc:t("modalAvailabilityDesc"),irreversible:true,
      summary:[{k:t("sumSeller"),v:account,cls:"mono"},
        {k:t("sumReturnTime"),v:fmtTs(until)},
        ...(note?[{k:t("sumAvailabilityNote"),v:note,
          cls:"wrap"}]:[])],
      okText:t("availabilitySet")});
    if(!ok) return;
    const res=await send("set_seller_availability",
      [BigInt(until),note],0n,
      {quiet:true,expectedAccount:ok._account});
    await loadMyAvailability();
    showReceipt({titleKey:"receiptAvailabilitySet",
      dealId:null,hash:res.hash,warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumReturnTime",v:fmtTs(until)},
        ...(note?[{k:"sumAvailabilityNote",v:note}]:[])]});
  }catch(e){
    reportActionError(e,setAvailabilityFlow,
      "set_seller_availability");
  }finally{ endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache(); }
}
async function clearAvailabilityFlow(){
  if(featureAvailable(interfaceVersion,
      "sellerAvailability")===false){
    toast(capabilityReason("sellerAvailability",
      t("availabilityTitle")),true); return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const ok=await openModal({
      title:t("modalAvailabilityClearTitle"),
      desc:t("modalAvailabilityClearDesc"),
      summary:[{k:t("sumSeller"),v:account,cls:"mono"}],
      okText:t("availabilityClear")});
    if(!ok) return;
    const res=await send("clear_seller_availability",[],0n,
      {quiet:true,expectedAccount:ok._account});
    await loadMyAvailability();
    showReceipt({titleKey:"receiptAvailabilityCleared",
      dealId:null,hash:res.hash,warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumSeller",v:account}]});
  }catch(e){
    reportActionError(e,clearAvailabilityFlow,
      "clear_seller_availability");
  }finally{ endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache(); }
}
/* ---- buyer spending limits (interface 16) ----
   The connected buyer's per-deal and rolling-24-hour caps,
   read from get_buyer_spending_limits beside My Deals.
   Every funded creation refuses past either cap on-chain,
   so the panel and the create form's pre-signing check say
   so before a wallet prompt. Lowering lands at once;
   raising or clearing pends 24 hours, and naming the
   standing caps again cancels the pending change. A
   deployment that predates interface 16 keeps the panel
   visible but disabled with the reason. */
function normSpendingLimits(raw,address){
  const d=parseMaybe(raw);
  if(!d||typeof d!=="object") return null;
  const weiOrNull=v=>v===null||v===undefined
    ?null:weiString(v);
  return {buyer:String(pick(d,["buyer"],address)||address),
    limited:pick(d,["limited"],false)===true,
    per_deal_max_wei:weiString(pick(d,["per_deal_max_wei"],"0")),
    window_max_wei:weiString(pick(d,["window_max_wei"],"0")),
    window_used_wei:weiString(pick(d,["window_used_wei"],"0")),
    window_remaining_wei:weiOrNull(
      pick(d,["window_remaining_wei"],null)),
    pending_per_deal_max_wei:weiOrNull(
      pick(d,["pending_per_deal_max_wei"],null)),
    pending_window_max_wei:weiOrNull(
      pick(d,["pending_window_max_wei"],null)),
    pending_effective_at:num(
      pick(d,["pending_effective_at"],0),0)};
}
async function readSpendingLimits(address){
  if(featureAvailable(interfaceVersion,
      "buyerSpendingLimits")===false) return null;
  try{
    return normSpendingLimits(
      await read("get_buyer_spending_limits",[address]),address);
  }catch(e){
    if(featureAvailable(interfaceVersion,
        "buyerSpendingLimits")===true) throw e;
    console.warn("get_buyer_spending_limits",e);
    return null;
  }
}
async function loadMySpendingLimits(){
  const acct=account;
  if(!acct){ mySpendingLimits=null;
    mySpendingAccount=null; return; }
  if(!sameAddr(acct,mySpendingAccount)){
    mySpendingLimits=null; mySpendingAccount=acct;
  }
  try{
    const fresh=await readSpendingLimits(acct);
    if(account!==acct) return;
    if(fresh) mySpendingLimits=fresh;
  }catch(e){ console.warn("get_buyer_spending_limits",e); }
  renderMineSpending();
}
/* Pre-signing gate for the create form: the funded total
   against the buyer's standing caps. Returns a blocking
   message, or "" to go on, on the same failed-read terms
   as availabilityBlock. */
async function spendingBlock(amountWei){
  let limits=null;
  try{ limits=await readSpendingLimits(account); }
  catch(e){ return t("errRefreshFailed"); }
  const block=spendingLimitBlock(limits,amountWei);
  if(block==="perDeal") return t("errSpendingPerDeal",{
    amount:fmtWei(amountWei.toString()),
    cap:fmtWei(limits.per_deal_max_wei)});
  if(block==="window") return t("errSpendingWindow",{
    amount:fmtWei(amountWei.toString()),
    cap:fmtWei(limits.window_max_wei),
    remaining:fmtWei(limits.window_remaining_wei||"0")});
  return "";
}
function spendingCapText(wei){
  return BigInt(wei||"0")>0n
    ?fmtWei(wei)+" GEN":t("spendingNoCap");
}
function renderMineSpending(){
  const panel=$("mineSpending");
  if(!panel) return;
  if(!account){ panel.hidden=true;
    setSectionHtml(panel,""); return; }
  const gated=featureAvailable(interfaceVersion,
    "buyerSpendingLimits")===false;
  const limits=sameAddr(mySpendingAccount,account)
    ?mySpendingLimits:null;
  const pending=!!(limits
    &&limits.pending_effective_at>nowSec());
  panel.hidden=false;
  const changed=setSectionHtml(panel,
    `<div class="reminders-head"><div>`
    +`<h3>${esc(t("spendingTitle"))}</h3>`
    +`<p>${esc(t("spendingSub"))}</p></div></div>`
    +`<p class="reminders-none">${esc(limits&&limits.limited
      ?t("spendingNowCapped",{
        perDeal:spendingCapText(limits.per_deal_max_wei),
        window:spendingCapText(limits.window_max_wei),
        used:fmtWei(limits.window_used_wei)+" GEN",
        remaining:limits.window_remaining_wei===null
          ?t("spendingNoCap")
          :fmtWei(limits.window_remaining_wei)+" GEN"})
      :t("spendingNowUncapped"))}`
    +(pending?`<br>${esc(t("spendingPending",{
        perDeal:spendingCapText(
          limits.pending_per_deal_max_wei),
        window:spendingCapText(
          limits.pending_window_max_wei),
        time:fmtTs(limits.pending_effective_at)}))}`:"")
    +`</p>`
    +(gated?`<p><span class="capability-note">${esc(
        capabilityReason("buyerSpendingLimits",
          t("spendingTitle")))}</span></p>`:"")
    +`<div class="availability-form">`
    +`<label><b>${esc(t("spendingPerDealLabel"))}</b>`
    +`<input id="spendingPerDeal" inputmode="decimal"`
    +` autocomplete="off"`
    +` value="${limits&&BigInt(limits.per_deal_max_wei)>0n
        ?esc(weiToInput(limits.per_deal_max_wei)):""}"`
    +` ${gated||writeBlocked()?"disabled":""}`
    +` aria-label="${esc(t("spendingPerDealLabel"))}"></label>`
    +`<label><b>${esc(t("spendingWindowLabel"))}</b>`
    +`<input id="spendingWindow" inputmode="decimal"`
    +` autocomplete="off"`
    +` value="${limits&&BigInt(limits.window_max_wei)>0n
        ?esc(weiToInput(limits.window_max_wei)):""}"`
    +` ${gated||writeBlocked()?"disabled":""}`
    +` aria-label="${esc(t("spendingWindowLabel"))}"></label>`
    +`<div class="card-actions">`
    +`<button type="button" class="btn btn-gold btn-sm"`
    +` data-write id="spendingSetBtn"`
    +` ${gated||writeBlocked()?"disabled":""}>${esc(t(
        limits&&limits.limited
          ?"spendingUpdate":"spendingSet"))}</button>`
    +(pending?`<button type="button" class="btn btn-ghost btn-sm"`
      +` data-write id="spendingCancelPendingBtn"`
      +` ${gated||writeBlocked()?"disabled":""}>${esc(
          t("spendingCancelPending"))}</button>`:"")
    +(limits&&limits.limited
      ?`<button type="button" class="btn btn-ghost btn-sm"`
        +` data-write id="spendingClearBtn"`
        +` ${gated||writeBlocked()?"disabled":""}>${esc(
            t("spendingClear"))}</button>`:"")
    +`</div></div>`);
  if(changed){
    const setBtn=$("spendingSetBtn");
    if(setBtn) setBtn.addEventListener("click",
      setSpendingFlow);
    const cancelBtn=$("spendingCancelPendingBtn");
    if(cancelBtn) cancelBtn.addEventListener("click",
      cancelPendingSpendingFlow);
    const clearBtn=$("spendingClearBtn");
    if(clearBtn) clearBtn.addEventListener("click",
      clearSpendingFlow);
  }
}
async function spendingWriteFlow(kind,perDeal,window){
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    const clearing=kind==="clear";
    const ok=await openModal({
      title:t(clearing
        ?"modalSpendingClearTitle":"modalSpendingTitle"),
      desc:t(clearing
        ?"modalSpendingClearDesc":"modalSpendingDesc"),
      irreversible:true,
      summary:[{k:t("sumBuyer"),v:account,cls:"mono"},
        {k:t("sumPerDealCap"),v:spendingCapText(
          (clearing?0n:perDeal).toString())},
        {k:t("sumWindowCap"),v:spendingCapText(
          (clearing?0n:window).toString())}],
      okText:t(clearing?"spendingClear":"spendingSet")});
    if(!ok) return;
    const res=clearing
      ?await send("clear_buyer_spending_limits",[],0n,
        {quiet:true,expectedAccount:ok._account})
      :await send("set_buyer_spending_limits",
        [perDeal,window],0n,
        {quiet:true,expectedAccount:ok._account});
    await loadMySpendingLimits();
    showReceipt({titleKey:clearing
        ?"receiptSpendingCleared":"receiptSpendingSet",
      dealId:null,hash:res.hash,warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumPerDealCap",v:spendingCapText(
          (clearing?0n:perDeal).toString())},
        {k:"sumWindowCap",v:spendingCapText(
          (clearing?0n:window).toString())}]});
  }catch(e){
    reportActionError(e,()=>spendingWriteFlow(
      kind,perDeal,window),
      clearingMethod(kind));
  }finally{ endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache(); }
}
function clearingMethod(kind){
  return kind==="clear"
    ?"clear_buyer_spending_limits"
    :"set_buyer_spending_limits";
}
function spendingGate(){
  if(featureAvailable(interfaceVersion,
      "buyerSpendingLimits")===false){
    toast(capabilityReason("buyerSpendingLimits",
      t("spendingTitle")),true); return false;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return false; }
  if(actionBusy){ toast(t("errActionBusy"),true); return false; }
  return true;
}
async function setSpendingFlow(){
  if(!spendingGate()) return;
  const perDealEl=$("spendingPerDeal");
  const windowEl=$("spendingWindow");
  const perDeal=parseGenOrZero(
    perDealEl?perDealEl.value:"");
  const window=parseGenOrZero(
    windowEl?windowEl.value:"");
  if(perDeal===null||window===null
      ||(perDeal===0n&&window===0n)){
    toast(t("spendingErrAmount"),true);
    if(perDeal===null&&perDealEl) perDealEl.focus();
    else if(windowEl) windowEl.focus();
    return;
  }
  const limits=mySpendingLimits;
  if(limits
      &&((perDeal.toString()===limits.per_deal_max_wei
          &&window.toString()===limits.window_max_wei
          &&!(limits.pending_effective_at>nowSec()))
        ||(perDeal.toString()
            ===limits.pending_per_deal_max_wei
          &&window.toString()
            ===limits.pending_window_max_wei))){
    toast(t("spendingErrSame"),true); return;
  }
  await spendingWriteFlow("set",perDeal,window);
}
async function cancelPendingSpendingFlow(){
  if(!spendingGate()) return;
  const limits=mySpendingLimits;
  if(!limits) return;
  /* Naming the standing caps cancels the pending raise;
     with nothing standing, clearing cancels it instead. */
  if(limits.limited) await spendingWriteFlow("set",
    BigInt(limits.per_deal_max_wei),
    BigInt(limits.window_max_wei));
  else await spendingWriteFlow("clear",0n,0n);
}
async function clearSpendingFlow(){
  if(!spendingGate()) return;
  await spendingWriteFlow("clear",0n,0n);
}
/* Bulk actions (interface 14): the loaded My Deals grouped
   by the housekeeping action each is eligible for, one
   button per group with at least two deals (a single deal
   keeps its card buttons). Settling is one
   batch_deal_actions transaction per 20 deals,
   best-effort per deal. A deployment that predates
   interface 14 keeps the buttons visible but disabled
   with the reason. */
const BATCH_LABEL_KEYS={cancel:"batchCancel",expire:"batchExpire",
  accept_delivery:"batchAccept"};
function batchBarHtml(){
  if(!account||!Array.isArray(cache.mine)||!cache.mine.length)
    return "";
  const groups=buildBatchActions(cache.mine,account,nowSec())
    .groups.filter(g=>g.total>=2);
  if(!groups.length) return "";
  const gated=featureAvailable(interfaceVersion,
    "batchDealActions")===false;
  const gateNote=gated?`<span class="capability-note">${esc(
    capabilityReason("batchDealActions",t("batchTitle")))}</span>`:"";
  return `<div class="batch-bar"><h3>${esc(t("batchTitle"))}</h3>
    <span class="hint">${esc(t("batchHint"))}</span>
    <div class="batch-acts">${groups.map(g=>
      `<button type="button" class="btn btn-gold btn-sm" data-write
        data-batch-action="${g.action}"
        aria-label="${esc(t(BATCH_LABEL_KEYS[g.action],
          {n:g.total}))} · ${esc(t("batchTotal",
          {amount:fmtWei(g.totalAmountWei)}))}"
        ${gated||writeBlocked()?"disabled":""}>${esc(
          t(BATCH_LABEL_KEYS[g.action],{n:g.total}))}</button>
      <span class="batch-total">${esc(t("batchTotal",
        {amount:fmtWei(g.totalAmountWei)}))}</span>`).join("")}
    </div>${gateNote}</div>`;
}
async function batchActionFlow(action){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  if(featureAvailable(interfaceVersion,"batchDealActions")===false){
    const msg=capabilityReason("batchDealActions",t("batchTitle"));
    toast(msg,true); showErrorBanner(msg,null,"action"); return;
  }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  let sentChunks=0;
  try{
    if(!account&&!(await connect())) return;
    /* Re-read My Deals so the dialog lists eligibility as
       of now, not as of the last render; a deal that
       moved anyway reports its reason per item on-chain
       instead of reverting the batch. */
    await loadMine();
    const group=buildBatchActions(cache.mine||[],account,nowSec())
      .groups.find(g=>g.action===action);
    if(!group||!group.total){ toast(t("batchEmpty"),true); return; }
    const titleKey={cancel:"batchModalCancelTitle",
      expire:"batchModalExpireTitle",
      accept_delivery:"batchModalAcceptTitle"}[action];
    const descKey={cancel:"batchModalCancelDesc",
      expire:"batchModalExpireDesc",
      accept_delivery:"batchModalAcceptDesc"}[action];
    const shown=group.items.slice(0,20);
    const ok=await openModal({
      title:t(titleKey),desc:t(descKey),irreversible:true,
      summary:[
        genRow(t("sumAmount"),group.totalAmountWei,"big"),
        {k:t("batchDealsRow"),cls:"wrap",
         v:shown.map(item=>"#"+item.dealId+" "
           +(item.title||"—")+" · "+fmtWei(item.amountWei)
           +" GEN").join("\n")
           +(group.total>shown.length
             ?"\n"+t("batchMoreDeals",
               {n:group.total-shown.length}):"")},
        ...(group.chunks.length>1
          ?[{k:t("batchTxRow"),v:String(group.chunks.length)}]
          :[]),
      ],
      okText:t(BATCH_LABEL_KEYS[action],{n:group.total}),
    });
    if(!ok) return;
    /* Re-read and re-judge the confirmed set: a deal that
       moved while the dialog stood open (delivered again,
       cancelled, its cancel window lapsed) must stop the
       batch here, not settle at amounts or versions the
       dialog never showed. A failed re-read stops it too --
       the cached grouping is exactly what cannot be trusted
       at signing time. */
    if(!(await loadMine())){
      toast(t("errRefreshFailed"),true); return;
    }
    const freshGroup=buildBatchActions(
      cache.mine||[],account,nowSec())
      .groups.find(g=>g.action===action);
    if(!batchConfirmedStillEligible(group,freshGroup)){
      toast(t("errStateChanged"),true); return;
    }
    let lastHash=null, allFinalized=true;
    for(const chunk of group.chunks){
      const res=await send("batch_deal_actions",
        [action,chunk.itemsJson],0n,
        {quiet:true,expectedAccount:ok._account});
      sentChunks++;
      lastHash=res.hash;
      if(!res.finalized) allFinalized=false;
    }
    await loadMine();
    showReceipt({titleKey:"receiptBatch",hash:lastHash,
      warn:!allFinalized,
      noteKey:!allFinalized?"receiptPendingFinal":null,
      rows:[{k:"batchDealsRow",v:String(group.total)},
        {k:"sumAmount",v:fmtWei(group.totalAmountWei)+" GEN"}]});
    toast(t("batchDone",{n:group.total}));
  }catch(e){
    if(sentChunks>0) toast(t("batchPartial",{sent:sentChunks}),true);
    reportActionError(e,()=>batchActionFlow(action),
      "batch_deal_actions");
  }
  finally{ endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache(); }
}
function renderMine(){
  const el=$("myList"), countEl=$("mineCount");
  updateMineMore();
  updateMineExport();
  renderMineAvailability();
  renderMineSpending();
  renderMineReminders();
  const clearQ=$("mineClearQuery");
  if(clearQ) clearQ.hidden=!($("mineQuery")?$("mineQuery").value:mineQuery);
  setBusy("myList",!!account&&(cache.mine===null||refreshingSections.has("mine")||mineLoadingMore));
  renderNavBadge();
  if(!account){
    setLiveText(countEl,"");
    if(setSectionHtml(el,`<div class="empty" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(t("mineConnectTitle"))}</span>${esc(t("mineConnect"))}
      <br><button type="button" class="btn btn-gold btn-sm" id="mineConnectBtn" ${connecting||isOffline()?"disabled":""}>${esc(t(connecting?"connecting":hasWallet()?"connect":"noWalletBtn"))}</button></div>`)){
      const b=$("mineConnectBtn"); if(b) b.addEventListener("click",()=>connect(false));
    }
    return;
  }
  if(cache.mine===null){ setSectionHtml(el,skeletonCards(2)); setLiveText(countEl,""); return; }
  if(loadErr.mine){
    if(setSectionHtml(el,errorState("mine"))) wireRetry(el);
    setLiveText(countEl,""); return;
  }
  if(!cache.mine.length){
    setLiveText(countEl,"");
    setSectionHtml(el,`<div class="empty" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(t("mineEmptyTitle"))}</span>${esc(t("mineEmpty"))}
      <br><a class="btn btn-gold btn-sm" href="#create">${esc(t("heroCtaPost"))}</a>
      <a class="btn btn-ghost btn-sm" href="#board">${esc(t("mineEmptyCta"))}</a></div>`);
    return;
  }
  const terminal=d=>TERMINAL_STATES.includes(d.state);
  const visible=mineVisible();
  setLiveText(countEl,t("mineCount",{shown:visible.length,total:cache.mine.length})
    +((mineHasMore||(minePagingUnsupported&&cache.mine.length>=50))
      ?" · "+t("shownLatestOnly",{n:cache.mine.length}):""));
  if(!visible.length){
    const mineChanged=setSectionHtml(el,`<div class="empty" style="grid-column:1/-1"><span class="big" role="heading" aria-level="3">${esc(t("mineNoMatchTitle"))}</span>${esc(t(mineHasMore?"mineNoMatchMore":"mineNoMatch"))}
      <br>${mineHasMore?`<button type="button" class="btn btn-gold btn-sm" id="mineNoMatchMore" ${mineLoadingMore?"disabled":""}>${esc(t(mineLoadingMore?"loading":"loadMoreDeals"))}</button> `:""}<button type="button" class="btn btn-ghost btn-sm" id="mineClearFilters">${esc(t("clearFilters"))}</button></div>`);
    if(mineChanged){
      const moreBtn=$("mineNoMatchMore");
      if(moreBtn) moreBtn.addEventListener("click",loadMoreMine);
      $("mineClearFilters").addEventListener("click",()=>{
        cancelMineSearch();
        mineQuery=""; mineState="ALL";
        mineNeedsAction=false;
        $("mineQuery").value="";
        fillMineFilters(); renderMine(); syncFilterQuery(true);
        $("mineQuery").focus();
      });
    }
    return;
  }
  const sorted=[...visible].sort((a,b)=>
    (dealNeedsAction(b)-dealNeedsAction(a))||(terminal(a)-terminal(b))||(b.id-a.id));
  const actionCount=(cache.mine||[]).filter(dealNeedsAction).length;
  /* Finished deals fold away by default so live work stays on top;
     an explicit finished/state filter shows them unfolded. */
  const foldTerminal=mineState==="ALL"||mineState==="ACTIVE";
  const live=foldTerminal?sorted.filter(d=>!terminal(d)):sorted;
  const done=foldTerminal?sorted.filter(terminal):[];
  const mineChanged=setSectionHtml(el,(actionCount&&!mineNeedsAction
      ?`<div class="action-banner">${esc(t("needsActionCount",{n:actionCount}))}</div>`:"")
    +batchBarHtml()
    +live.map(myDealCard).join("")
    +(done.length?`<details class="terminal-fold" id="mineTerminalFold" ${mineTerminalOpen?"open":""}>
        <summary>${esc(t("terminalFold",{n:done.length}))}</summary>
        <div class="terminal-list">${done.map(myDealCard).join("")}</div>
      </details>`:""));
  if(mineChanged){
    const fold=$("mineTerminalFold");
    if(fold) fold.addEventListener("toggle",()=>{ mineTerminalOpen=fold.open; });
    el.querySelectorAll("[data-act]").forEach(b=>b.addEventListener("click",()=>
      dealAction(b.dataset.act,Number(b.dataset.id),Number(b.dataset.idx))));
    el.querySelectorAll("[data-batch-action]").forEach(b=>
      b.addEventListener("click",()=>
        batchActionFlow(b.dataset.batchAction)));
  }
  markSharedCards();
  updateMineMore();
}
async function loadMine(){
  const acct=account, seq=nextLoadSeq("mine");
  if(!acct){ cache.mine=null; loadErr.mine=false; mineAccount=null;
    mineHasMore=false; mineLoadedPages=0; mineNextOffset=0;
    renderMine(); renderNavBadge(); return true; }
  if(!sameAddr(acct,mineAccount)){
    mineAccount=acct; mineLoadedPages=0; mineNextOffset=0;
    mineHasMore=false; minePagingUnsupported=false;
  }
  const targetPages=Math.max(1,mineLoadedPages);
  try{
    let deals=[], offset=0, pages=0, lastFull=false;
    if(minePagingUnsupported){
      deals=normDeals(await read("get_deals_by_user",[acct,BigInt(50)]));
      if(seq!==loadSeq.mine||account!==acct) return true;
      pages=1; offset=deals.length; lastFull=false;
    }else{
      while(pages<targetPages){
        let page, rawCount=0;
        try{
          const raw=await read("get_deals_by_user_page",
            [acct,BigInt(offset),BigInt(50)]);
          page=normDeals(raw); rawCount=asList(raw).length;
        }catch(pageErr){
          if(isAbortLikeError(pageErr)) throw pageErr;
          if(pages>0||cache.mine!==null) throw pageErr;
          /* Older deployment without the paged view: the legacy
             read proves it, and paging stays off from here. */
          page=normDeals(await read("get_deals_by_user",[acct,BigInt(50)]));
          minePagingUnsupported=true;
          if(seq!==loadSeq.mine||account!==acct) return true;
          deals=page; pages=1; offset=page.length; lastFull=false;
          break;
        }
        if(seq!==loadSeq.mine||account!==acct) return true;
        pages++; offset+=rawCount; lastFull=rawCount>=50;
        const seen=new Set(deals.map(d=>d.id));
        deals=deals.concat(page.filter(d=>!seen.has(d.id)));
        if(!lastFull) break;
      }
    }
    deals.sort((a,b)=>b.id-a.id);
    cache.mine=deals;
    mineLoadedPages=pages; mineNextOffset=offset; mineHasMore=lastFull;
    loadErr.mine=false; markUpdated("mine");
    loadMyAvailability();
    loadMySpendingLimits();
    loadMySavedSearches();
  }catch(e){
    if(seq!==loadSeq.mine||account!==acct) return true;
    if(isAbortLikeError(e)) return true;   // view switch aborted it
    console.warn("get_deals_by_user",e);
    if(cache.mine===null&&Array.isArray(cache.board)&&cache.board.length){
      /* The board read already landed: derive My Tasks from it
         (employer or provider is this account) instead of an
         error wall. Marked stale; the next refresh re-reads. */
      cache.mine=cache.board.filter(d=>
        sameAddr(d.buyer,acct)||sameAddr(d.seller,acct));
      loadErr.mine=false;
    }
    else if(cache.mine===null){ cache.mine=[]; loadErr.mine=true; }
    markStale("mine");
    renderMine(); renderNavBadge();
    return false;
  }
  renderMine(); renderNavBadge();
  return !loadErr.mine;
}
async function loadMoreMine(){
  if(mineLoadingMore||!mineHasMore||!cache.mine||!account) return;
  const acct=account;
  mineLoadingMore=true; renderMine();
  const seq=loadSeq.mine;
  try{
    const raw=await read("get_deals_by_user_page",
      [acct,BigInt(mineNextOffset),BigInt(50)]);
    const page=normDeals(raw), rawCount=asList(raw).length;
    if(seq!==loadSeq.mine||account!==acct) return;
    const seen=new Set(cache.mine.map(d=>d.id));
    cache.mine=cache.mine.concat(page.filter(d=>!seen.has(d.id)));
    mineLoadedPages++;
    mineNextOffset+=rawCount;
    mineHasMore=rawCount>=50;
    markUpdated("mine");
  }catch(e){
    if(!isAbortLikeError(e)){
      console.warn("get_deals_by_user_page",e);
      toast(t("errLoadMore"),true);
    }
  }finally{
    mineLoadingMore=false; renderMine(); renderNavBadge();
  }
}
$("mineMore").addEventListener("click",loadMoreMine);
/* ---- deadline reminders ----
   The next deadlines the connected party must act on,
   soonest first, with a calendar (.ics) download whose
   alarms fire 7 days, 1 day and 1 hour before each one.
   Derived from the deals already read (buildReminders),
   so it works against deployments that predate the
   on-chain get_deadline_reminders view; the panel reads
   30 days ahead, the calendar 90 so the written-review
   windows ride along. No wallet, no signing. */
let mineRemindersExporting=false;
function renderMineReminders(){
  const panel=$("mineReminders");
  if(!panel) return;
  if(!account||!Array.isArray(cache.mine)||loadErr.mine){
    panel.hidden=true;
    setSectionHtml(panel,"");
    return;
  }
  const schedule=buildReminders(
    cache.mine,account,Math.floor(Date.now()/1000));
  const shown=schedule.reminders.slice(0,5);
  const rows=shown.map(row=>
    `<li><span class="reminder-kind">${esc(reminderKindLabel(row.kind))}</span>`
    +`<a href="#deal=${row.deal_id}">${esc(row.deal_title||t("receiptDeal",{id:row.deal_id}))}</a>`
    +`<span class="reminder-when"><time datetime="${esc(isoTs(row.deadline))}">${esc(fmtTs(row.deadline))}</time>`
    +(row.overdue
      ?` · <span class="reminder-overdue">${esc(t("overdue"))}</span>`
      :` · ${esc(leftText(row.deadline))}`)
    +`</span></li>`).join("");
  panel.hidden=false;
  const changed=setSectionHtml(panel,
    `<div class="reminders-head"><div>`
    +`<h3>${esc(t("remindersTitle"))}</h3>`
    +`<p>${esc(t("remindersSub"))}</p></div>`
    +`<div class="spacer"></div>`
    +`<button type="button" class="btn btn-ghost btn-sm" id="mineRemindersIcs"`
    +` aria-label="${esc(t("remindersDownloadAria"))}"`
    +`${mineRemindersExporting?" disabled":""}>`
    +`${esc(t("remindersDownload"))}</button></div>`
    +(schedule.total
      ?`<ul class="reminders-list">${rows}</ul>`
        +(schedule.total>shown.length
          ?`<p class="reminders-more">${esc(t("remindersMore",{n:schedule.total-shown.length}))}</p>`
          :"")
      :`<p class="reminders-none">${esc(t("remindersNone"))}</p>`));
  if(changed){
    const btn=$("mineRemindersIcs");
    if(btn) btn.addEventListener("click",exportMineReminders);
  }
}
async function exportMineReminders(){
  if(mineRemindersExporting||!account||!cache.mine) return;
  const acct=account;
  mineRemindersExporting=true; renderMineReminders();
  toast(t("remindersPreparing"));
  try{
    /* Older pages first, like the statement export, so
       the calendar covers the whole history; a paging
       failure still exports what is loaded and says so. */
    let deals=cache.mine, complete=!mineHasMore&&!minePagingUnsupported;
    if(mineHasMore&&!minePagingUnsupported){
      const seen=new Set(deals.map(d=>d.id));
      let offset=mineNextOffset;
      for(let page=0;page<200;page++){
        const raw=await read("get_deals_by_user_page",
          [acct,BigInt(offset),BigInt(50)]);
        const batch=normDeals(raw), rawCount=asList(raw).length;
        if(account!==acct) return;
        deals=deals.concat(batch.filter(d=>!seen.has(d.id)));
        batch.forEach(d=>seen.add(d.id));
        offset+=rawCount;
        if(rawCount<50){ complete=true; break; }
      }
    }
    if(account!==acct) return;
    const schedule=buildReminders(deals,acct,
      Math.floor(Date.now()/1000),90*86400);
    const date=new Date().toISOString().slice(0,10);
    const name="agent-escrow-reminders-"
      +acct.slice(2,10).toLowerCase()+"-"+date+".ics";
    const blob=new Blob([remindersIcs(schedule)],
      {type:"text/calendar;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url; link.download=name;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    toast(t(complete?"remindersDone":"remindersPartial",
      {n:schedule.total}),!complete);
  }catch(e){
    console.warn("reminders export",e);
    if(account===acct) toast(t("remindersFailed"),true);
  }finally{
    mineRemindersExporting=false; renderMineReminders();
  }
}
/* ---- statement export ----
   The full milestone ledger for the connected address, as a
   CSV or JSON download for accounting. Filters above do not
   narrow it: an export that silently dropped the filtered-
   out rows would not reconcile. Older pages are fetched
   first so the file covers the whole history, not only the
   deals loaded for display; if that paging fails (or the
   deployment has no paged view), the export still runs from
   what is loaded and the toast says it may be incomplete. */
let mineExporting=false;
function updateMineExport(){
  const ready=!!account&&Array.isArray(cache.mine)
    &&cache.mine.length>0&&!loadErr.mine&&!mineExporting;
  for(const id of ["mineExportCsv","mineExportJson"]){
    const btn=$(id); if(!btn) continue;
    btn.disabled=!ready;
    if(mineExporting) btn.setAttribute("aria-busy","true");
    else btn.removeAttribute("aria-busy");
  }
}
async function exportMineStatement(format){
  if(mineExporting||!account||!cache.mine) return;
  const acct=account;
  mineExporting=true; updateMineExport();
  toast(t("exportPreparing"));
  try{
    let deals=cache.mine, complete=!mineHasMore&&!minePagingUnsupported;
    if(mineHasMore&&!minePagingUnsupported){
      const seen=new Set(deals.map(d=>d.id));
      let offset=mineNextOffset;
      /* Bounded like the backend export cap: 200 pages of 50. */
      for(let page=0;page<200;page++){
        const raw=await read("get_deals_by_user_page",
          [acct,BigInt(offset),BigInt(50)]);
        const batch=normDeals(raw), rawCount=asList(raw).length;
        if(account!==acct) return;
        deals=deals.concat(batch.filter(d=>!seen.has(d.id)));
        batch.forEach(d=>seen.add(d.id));
        offset+=rawCount;
        if(rawCount<50){ complete=true; break; }
      }
    }
    if(account!==acct) return;
    const statement=buildStatement(
      [...deals].sort((a,b)=>b.id-a.id),acct);
    const date=new Date().toISOString().slice(0,10);
    const name="agent-escrow-statement-"
      +acct.slice(2,10).toLowerCase()+"-"+date+"."+format;
    const body=format==="csv"
      ?statementCsv(statement)
      :JSON.stringify({...statement,contract:CONTRACT,
          chain_id:CHAIN_ID,exported_at:new Date().toISOString()},
        null,2)+"\n";
    const blob=new Blob([body],{type:format==="csv"
      ?"text/csv;charset=utf-8":"application/json;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url; link.download=name;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    toast(t(complete?"exportDone":"exportPartial",
      {n:statement.total_rows}),!complete);
  }catch(e){
    console.warn("statement export",e);
    if(account===acct) toast(t("exportFailed"),true);
  }finally{
    mineExporting=false; updateMineExport();
  }
}
$("mineExportCsv").addEventListener("click",
  ()=>exportMineStatement("csv"));
$("mineExportJson").addEventListener("click",
  ()=>exportMineStatement("json"));
$("mineRefresh").addEventListener("click",e=>refreshSection("mine",e.currentTarget));
document.querySelectorAll("[data-mine-tab]").forEach(b=>
  b.addEventListener("click",()=>{
    mineRole=b.dataset.mineTab; fillMineFilters();
    renderMine(); syncFilterQuery(true);
  }));
$("mineState").addEventListener("change",e=>{
  mineState=e.target.value; renderMine(); syncFilterQuery(true); });
$("mineNeedsAction").addEventListener("change",e=>{
  mineNeedsAction=e.target.checked; renderMine(); syncFilterQuery(true); });
/* Keyword search over the loaded deals, debounced like the board
   search; clearing applies immediately and cancels any pending
   search. */
let mineSearchTimer=null;
function cancelMineSearch(){
  if(mineSearchTimer){ clearTimeout(mineSearchTimer); mineSearchTimer=null; }
}
$("mineQuery").addEventListener("input",e=>{
  const value=e.target.value;
  const clearQ=$("mineClearQuery"); if(clearQ) clearQ.hidden=!value;
  cancelMineSearch();
  mineSearchTimer=setTimeout(()=>{
    mineSearchTimer=null; mineQuery=value; renderMine();
    syncFilterQuery();
  },250);
});
$("mineQuery").addEventListener("keydown",e=>{
  if(imeComposing(e)) return;
  if(e.key==="Escape"&&(mineQuery||e.target.value)){
    cancelMineSearch();
    mineQuery=""; e.target.value=""; renderMine(); syncFilterQuery();
  }
});
$("mineClearQuery").addEventListener("click",()=>{
  cancelMineSearch();
  mineQuery=""; $("mineQuery").value=""; renderMine();
  syncFilterQuery(); $("mineQuery").focus();
});

function findDeal(id){
  return (cache.mine||[]).find(d=>d.id===id)||(cache.board||[]).find(d=>d.id===id)
    ||(cache.settled||[]).find(d=>d.id===id)
    ||(cache.shared&&cache.shared.deal&&cache.shared.deal.id===id?cache.shared.deal:null);
}
/* Re-read one deal right before acting. A failed read returns null and
   the caller must abort — acting on stale cached state is how wrong
   buttons send reverting (or worse, wrong) transactions. */
async function refreshDeal(id){
  try{
    const fresh=normDeal(await read("get_deal",[BigInt(id)]));
    if(!fresh||fresh.id!==id) return null;
    for(const key of ["mine","board","settled"]){
      if(Array.isArray(cache[key])){
        const i=cache[key].findIndex(d=>d.id===id);
        if(i>=0) cache[key][i]=fresh;
      }
    }
    if(cache.shared&&cache.shared.id===id) cache.shared={id,deal:fresh};
    return fresh;
  }catch(e){ console.warn("get_deal",e); return null; }
}
async function dealAction(kind,id,idx){
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  /* Which delivery method actually went out, so an old-deployment
     error names the right one (plain vs with-evidence). */
  let deliverMethod="submit_delivery";
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    const deal=await refreshDeal(id);
    if(!deal){ toast(t("errRefreshFailed"),true); return; }
    /* Capability gate, defense in depth behind the disabled
       button (stale DOM, programmatic click): an action the
       probed deployment cannot run stops here with the
       reason, before any dialog or signature. The seller
       proposing a mutual cancel is the version-5 half of
       requestCancel; the buyer's proposal is baseline. */
    const gatedFeature={releasePartial:"releasePartial",
      replyDispute:"replyToDisputeResponse",
      leaveReview:"sellerReviews",replyReview:"sellerReviews",
      extendReviewDeadline:"extendReviewDeadline"}[kind]
      ||(kind==="requestCancel"&&account
        &&sameAddr(account,deal.seller)
        ?"sellerRequestCancel":null);
    if(gatedFeature
        &&featureAvailable(interfaceVersion,gatedFeature)===false){
      const labelKey={releasePartial:"actReleasePartial",
        replyDispute:"actReplyDispute",
        leaveReview:"actLeaveReview",replyReview:"actReplyReview",
        extendReviewDeadline:"actExtendReview",
        requestCancel:"actRequestCancel"}[kind];
      const msg=capabilityReason(gatedFeature,t(labelKey));
      toast(msg,true);
      showErrorBanner(msg,null,"action");
      return;
    }
    /* Connect before the dialog so the signing account can be shown
       in it, captured, and asserted again before sending. */
    if(!account&&!(await connect())) return;
    const m=deal.milestones[idx]||deal.milestones[0];
    if(!m){ toast(t("errRefreshFailed"),true); return; }
    const sellerAddr=!isZero(deal.seller)?deal.seller:"—";
    /* Full decision signature: a resubmission that keeps the
       milestone DELIVERED must still invalidate an open dialog,
       so delivery version/url/evidence/deadlines all count. */
    const stateSig=d=>JSON.stringify([
      d.state,d.buyer,d.seller,d.sellerAssigned,d.sellerAccepted,
      d.acceptDeadline,d.paused,d.pauseDeadline,d.cancelRequested,
      d.cancelRequestExpiresAt,d.listingDeadline,
      d.minCompleted,d.minWeightedAvg,d.minDistinctBuyers,
      d.minSuccessfulScoredAmountWei,
      d.lockedAmountWei,d.paidOutAmountWei,
      d.milestones.map(x=>[x.state,x.deliveryVersion,x.deliveryUrl,
        x.evidenceHash,x.evidenceItems,x.deliveryFiles,
        x.deliveredAt,x.deliveryDeadline,
        x.reviewDeadline,x.judgeDeadline,x.judgeNextAt,
        x.revisionCount,x.resubmitCount,x.activatedAt,
        x.deliveryExtensionCount,x.deliveryExtendedSeconds,
        x.reviewExtensionCount,x.reviewExtendedSeconds,
        x.amountWei,x.originalAmountWei,x.partialReleasedWei,
        x.partialReleasePercent,x.partialReleaseCount,
        x.overallSellerPercent,
        x.disputeReason,
        x.disputeResponse,x.disputeResponseCount,
        x.disputeReply,x.disputeReplyCount,
        x.disputeWithdrawCount,x.disputeSource,
        x.settlementProposer,x.settlementPercent,x.settlementNonce,
        x.settlementExpiresAt,
        x.resultRecorded,x.reviewText,x.reviewAt,
        x.reviewReplyText,x.reviewReplyAt,x.closedAt,x.outcome]),
    ]);
    const beforeSig=stateSig(deal);
    /* After the dialog, re-read and refuse to send if anything moved.
       The expected-state arguments below (delivery version for
       accept / dispute / revision, percent + nonce for accepting a
       settlement) name the exact snapshot or offer the dialog showed,
       so even a change landing between this re-read and finalization
       reverts on-chain instead of acting on unseen state. Older
       deployments report those fields as 0, which is what gets sent. */
    const sendChecked=async(fn,args,confirmed)=>{
      const fresh=await refreshDeal(id);
      if(!fresh) throw new Error(t("errRefreshFailed"));
      if(stateSig(fresh)!==beforeSig) throw new Error(t("errStateChanged"));
      return send(fn,args,0n,{quiet:true,dealId:id,
        expectedAccount:confirmed?confirmed._account:null});
    };
    const receiptFor=async(titleKey,rows,hash,finalized)=>{
      const after=await refreshDeal(id);
      showReceipt({titleKey,dealId:id,hash,
        warn:!finalized||!after,
        noteKey:!finalized?"receiptPendingFinal":(!after?"receiptReadbackFail":null),
        rows:typeof rows==="function"?rows(after):rows});
      return after;
    };
    const msStateRow=after=>({k:"receiptStateNow",
      v:after?stateLabel(after.state):"—"});
    if(kind==="deliver"){
      const resubmitting=m.state==="DELIVERED"||everDelivered(m);
      const v=await openModal({title:t("modalDeliverTitle"),desc:t("modalDeliverDesc"),
        draftKey:"deliver:"+id+":"+idx,
        deadlineTs:m.deliveryDeadline||deal.deliveryDeadline||0,
        summary:[genRow(t("sumAmount"),m.amountWei,"big"),...summaryCriteria(deal,m),
          {k:t("sumRecipient"),v:account||"—",cls:"mono"},
          ...((m.revisionCount||0)>0
            ?[{k:t("sumRevisionRound"),v:(m.revisionCount||0)+" / 3"}]:[]),
          ...(deal.reviewWindow?[{k:t("sumReviewWindow"),
            v:t("windowFromDelivery",{d:windowText(deal.reviewWindow)})
              +" · "+fmtTs(nowSec()+deal.reviewWindow)}]:[])],
        fields:[
          {id:"url",label:t("fieldUrl"),type:"url",required:true,placeholder:"https://…",max:500,hint:t("fieldUrlHint")},
          {id:"filePick",label:t("fieldFilePick"),type:"fileHash",target:"files",
            optional:true,optionalLabel:t("deliverOptional"),
            hint:t("fieldFilePickHint")},
          {id:"extraUrls",label:t("fieldExtraUrls"),type:"textarea",max:2100,
            optional:true,
            placeholder:t("fieldExtraUrlsPh"),hint:t("fieldExtraUrlsHint")},
          {id:"files",label:t("fieldFiles"),type:"textarea",max:1200,
            optional:true,
            placeholder:t("fieldFilesPh"),hint:t("fieldFilesHint")},
          {id:"note",label:t("fieldNote"),type:"textarea",max:1000,
            optional:true}],
        okText:t(resubmitting?"actResubmit":"actDeliver"),
        validate:vals=>{
          const check=checkDeliveryUrl(vals.url);
          if(!check.ok) return {field:"url",msg:t(check.code)};
          const lineMsg=p=>(p.line?t("errLinePrefix",{line:p.line}):"")
            +t(p.code);
          const extra=parseExtraEvidenceUrls(vals.extraUrls,check.url);
          if(!extra.ok) return {field:"extraUrls",msg:lineMsg(extra)};
          const files=parseFileCommitments(vals.files);
          if(!files.ok) return {field:"files",msg:lineMsg(files)};
          if(textFieldProblem(vals.note,false))
            return {field:"note",msg:t("errTextFormatControls")};
          return null;
        }});
      if(!v) return;
      /* Re-parse the confirmed values (validate already passed, so
         both succeed): with any extra page or file commitment the
         richer method pins them in the same transaction; a plain
         delivery keeps the original method and arguments. */
      const extraUrls=parseExtraEvidenceUrls(v.extraUrls,v.url).urls||[];
      const deliveryFiles=parseFileCommitments(v.files).files||[];
      if(extraUrls.length||deliveryFiles.length)
        deliverMethod="submit_delivery_with_evidence";
      const res=(extraUrls.length||deliveryFiles.length)
        ?await sendChecked("submit_delivery_with_evidence",
          [BigInt(id),BigInt(idx),v.url,v.note||"",
           JSON.stringify(extraUrls),JSON.stringify(deliveryFiles)],v)
        :await sendChecked("submit_delivery",
          [BigInt(id),BigInt(idx),v.url,v.note||""],v);
      clearModalDraft("deliver",id,idx);
      await receiptFor("receiptDelivered",after=>{
        const am=after?after.milestones[idx]:null;
        return [{k:"sumAmount",v:fmtWei(m.amountWei)+" GEN"},
          ...(extraUrls.length
            ?[{k:"sumEvidencePages",v:String(1+extraUrls.length)}]:[]),
          ...(deliveryFiles.length
            ?[{k:"sumFileCommitments",v:String(deliveryFiles.length)}]:[]),
          ...(am&&am.reviewDeadline?[{k:"reviewBy",v:fmtTs(am.reviewDeadline)}]:[]),
          msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="dispute"){
      const v=await openModal({title:t("modalDisputeTitle"),desc:t("modalDisputeDesc"),
        draftKey:"dispute:"+id+":"+idx,
        deadlineTs:m.reviewDeadline||deal.reviewDeadline||0,
        summary:[genRow(t("sumFrozen"),m.amountWei,"big"),...summaryCriteria(deal,m),
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          {k:t("sumJudgeWindow"),
            v:t("windowFromDispute",{d:windowText(604800),
              time:fmtTs(nowSec()+604800)})}],
        fields:[{id:"reason",label:t("fieldReason"),type:"textarea",required:true,max:1000}],
        okText:t("actDispute"),
        validate:vals=>textFieldProblem(vals.reason)
          ?{field:"reason",msg:t(textFieldProblem(vals.reason)==="format"
              ?"errTextFormatControls":"errReason")}:null});
      if(!v) return;
      const res=await sendChecked("dispute_delivery",
        [BigInt(id),BigInt(idx),v.reason,BigInt(m.deliveryVersion||0)],v);
      clearModalDraft("dispute",id,idx);
      const afterDispute=await receiptFor("receiptDisputed",after=>{
        const am=after?after.milestones[idx]:null;
        return [{k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},
          ...(am&&evidencePeriodOpen(am)
            ?[{k:"evidencePeriodEnds",v:fmtTs(am.judgeNextAt)}]:[]),
          ...(am&&am.judgeDeadline?[{k:"judgeDeadline",v:fmtTs(am.judgeDeadline)}]:[]),
          msStateRow(after)];
      },res.hash,res.finalized);
      /* Opening a dispute is not the end: judgment is a separate
         step anyone can start -- but only once the evidence period
         (including any first-response grace) lapses; responding
         never unlocks it early. Offering the judge
         button during that period would send a transaction the
         contract rejects, so the receipt explains the period
         instead and only offers judging when it is actually open. */
      if(res.finalized&&afterDispute
          &&afterDispute.milestones[idx]
          &&afterDispute.milestones[idx].state==="DISPUTED"
          &&lastReceipt){
        const am=afterDispute.milestones[idx];
        if(evidencePeriodOpen(am)){
          lastReceipt.noteKey="disputeEvidencePeriodNote";
          lastReceipt.noteVars={time:fmtTs(am.judgeNextAt)};
        }else if(!judgeCoolingDown(am)&&!judgeFallbackReady(am)){
          lastReceipt.next={kind:"judge",id,idx,labelKey:"disputeNextJudge"};
        }
        renderReceipt();
      }
    }else if(kind==="revision"){
      const v=await openModal({title:t("modalRevisionTitle"),desc:t("modalRevisionDesc"),
        draftKey:"revision:"+id+":"+idx,
        deadlineTs:m.reviewDeadline||deal.reviewDeadline||0,
        summary:[genRow(t("sumAmount"),m.amountWei,"big"),...summaryCriteria(deal,m),
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          {k:t("sumRevisionRound"),v:((m.revisionCount||0)+1)+" / 3"},
          /* A revision round restarts with the delivery window
             capped at 14 days, exactly as the contract sets it. */
          ...(deal.deliveryWindow?[{k:t("sumDeliveryWindow"),
            v:t("windowFromStart",
              {d:windowText(Math.min(deal.deliveryWindow,14*86400)),
               time:fmtTs(nowSec()
                 +Math.min(deal.deliveryWindow,14*86400))})}]:[])],
        fields:[{id:"note",label:t("fieldRevisionNote"),type:"textarea",required:true,max:1000,
          hint:t("revisionPublicWarning")}],
        okText:t("actRevision")+" ("+((m.revisionCount||0)+1)+"/3)",
        validate:vals=>textFieldProblem(vals.note)
          ?{field:"note",msg:t(textFieldProblem(vals.note)==="format"
              ?"errTextFormatControls":"errReason")}:null});
      if(!v) return;
      const res=await sendChecked("request_revision",
        [BigInt(id),BigInt(idx),v.note,BigInt(m.deliveryVersion||0)],v);
      clearModalDraft("revision",id,idx);
      await receiptFor("receiptRevision",after=>[
        {k:"sumAmount",v:fmtWei(m.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="accept"){
      const ok=await openModal({irreversible:true,title:t("modalAcceptDelTitle"),
        deadlineTs:m.state==="DELIVERED"?(m.reviewDeadline||deal.reviewDeadline||0):0,
        desc:t(m.state==="DISPUTED"?"modalAcceptDisputeDesc":"modalAcceptDelDesc"),
        summary:[...splitRows(m.amountWei,100),...summaryCriteria(deal,m),
          {k:t("sumRecipient"),v:sellerAddr,cls:"mono"}],
        okText:t("actAccept")});
      if(!ok) return;
      const res=await sendChecked("accept_delivery",
        [BigInt(id),BigInt(idx),BigInt(m.deliveryVersion||0)],ok);
      await receiptFor("receiptAccepted",after=>{
        const am=after?after.milestones[idx]:null;
        const sp=(am&&closedSplit(am))||splitWei(m.amountWei,100);
        return [{k:"sumSellerReceives",v:fmtWei(sp.sellerWei)+" GEN"},
          {k:"sumBuyerRefund",v:fmtWei(sp.buyerWei)+" GEN"},msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="judge"||kind==="fallback"
        ||(kind==="timeout"&&m.state!=="OPEN")){
      /* Adjudication paths. A judge attempt that fails on-chain leaves
         the milestone DISPUTED: that is not a success and must not be
         reported as one. Read the milestone back and say what happened. */
      const isFallback=kind==="fallback"||(kind==="timeout"&&m.state==="DISPUTED");
      /* A DELIVERED milestone past its review window is not
         adjudicated: claim_timeout releases it in full to the
         seller (silence counts as acceptance). Only the older
         deployment opens a dispute there instead; the read-back
         below still reports that story if it happens. */
      const isReviewTimeout=kind==="timeout"&&m.state==="DELIVERED";
      /* Never attempted (judge_failures=0) and inside the hard
         backstop: claim_timeout judges once first, so the dialog
         shows the frozen amount and the verdict scale -- not a
         50/50 split that is not what will happen. */
      const forcedFirst=isFallback&&judgeForcedAttempt(m);
      const ok=await openModal(isReviewTimeout
        ?{irreversible:true,title:t("modalReviewTimeoutTitle"),
          desc:t("modalReviewTimeoutDesc"),
          summary:[...splitRows(m.amountWei,100),
            {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
            {k:t("sumBuyer"),v:deal.buyer,cls:"mono"}],
          okText:t("actTimeoutRelease")}
        :isFallback
        ?(forcedFirst
          ?{irreversible:true,title:t("modalFallbackJudgeFirstTitle"),
            desc:t("modalFallbackJudgeFirstDesc"),
            summary:[genRow(t("sumFrozen"),m.amountWei,"big"),
              ...summaryCriteria(deal,m),
              {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
              {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
              {k:"",v:t("splitScaleNote"),cls:"wrap"}],
            okText:t("actFallbackJudgeFirst")}
          :{irreversible:true,title:t("modalFallbackTitle"),
            desc:t(judgeExhausted(m)&&!judgeDeadlinePassed(m)
              ?"modalFallbackExhaustedDesc":"modalFallbackDesc"),
            summary:[...splitRows(m.amountWei,50),
              {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
              {k:t("sumBuyer"),v:deal.buyer,cls:"mono"}],
            okText:t("actFallback")})
        :{irreversible:true,title:t("modalJudgeTitle"),desc:t("modalJudgeDesc"),
          summary:[genRow(t("sumAmount"),m.amountWei,"big"),...summaryCriteria(deal,m),
            {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
            {k:"",v:t("splitScaleNote"),cls:"wrap"}],
          okText:t("actJudge")});
      if(!ok) return;
      /* judge_delivery only adjudicates DISPUTED; a DELIVERED
         milestone past its review window releases through
         claim_timeout. */
      const res=await sendChecked(kind==="judge"?"judge_delivery":"claim_timeout",
        [BigInt(id),BigInt(idx)],ok);
      const after=await refreshDeal(id);
      const am=after?after.milestones[idx]:null;
      if(res.finalized&&am&&am.state==="DISPUTED"){
        /* Still disputed after finalizing. Two different stories:
           on the older deployment a review-window timeout only
           opened the dispute (no adjudication was attempted, the
           evidence period is running), or an adjudication attempt
           failed and is cooling down. Never report the first as
           a failure. */
        if(evidencePeriodOpen(am)){
          toast(t("disputeEvidencePeriodNote",{time:fmtTs(am.judgeNextAt)}));
          showReceipt({titleKey:"receiptReviewTimeoutDisputed",
            dealId:id,hash:res.hash,
            next:null,
            noteKey:"disputeEvidencePeriodNote",
            noteVars:{time:fmtTs(am.judgeNextAt)},
            rows:[{k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},
              {k:"evidencePeriodEnds",v:fmtTs(am.judgeNextAt)},
              ...(am.judgeDeadline?[{k:"judgeDeadline",v:fmtTs(am.judgeDeadline)}]:[]),
              msStateRow(after)]});
          return;
        }
        toast(t("judgeNoResult",{n:am.judgeFailures||0})
          +(am.lastJudgeError?" "+t("judgeNoResultErr",{msg:am.lastJudgeError}):""),true,res.hash);
        showReceipt({titleKey:"evJudgeFailed",dealId:id,hash:res.hash,warn:true,
          next:(!judgeFallbackReady(am)&&!judgeCoolingDown(am))
            ?{kind:"judge",id,idx,labelKey:"disputeNextJudge"}:null,
          noteKey:forcedFirst&&!judgeFallbackReady(am)
            ?"judgeFallbackExtended"
            :judgeExhausted(am)&&!judgeDeadlinePassed(am)
              ?"judgeFallbackExhaustedReady"
              :judgeFallbackReady(am)?"judgeFallbackReady":null,
          noteVars:{time:fmtTs(am.judgeDeadline)},
          rows:[{k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},
            {k:"judgeFailuresLabel",v:String(am.judgeFailures||0)},
            ...(am.judgeNextAt&&am.judgeNextAt>nowSec()
              ?[{k:"judgeNextAt",v:fmtTs(am.judgeNextAt)}]:[]),
            ...(am.judgeDeadline?[{k:"judgeDeadline",v:fmtTs(am.judgeDeadline)}]:[]),
            msStateRow(after)]});
        return;
      }
      const split=am?closedSplit(am)
        :(isFallback&&!forcedFirst?splitWei(m.amountWei,50):null);
      showReceipt({titleKey:isReviewTimeout
          &&(!am||am.reviewTimeoutReleased||am.state==="RELEASED")
          ?"receiptReviewTimeoutReleased"
          :(am&&am.outcome==="fallback")
          ||(isFallback&&!forcedFirst&&!am)
          ?"receiptFallback":"receiptJudged",
        next:(after&&after.state==="PAUSED"&&account&&sameAddr(account,after.buyer))
          ?{kind:"continueDeal",id,idx:0,labelKey:"actContinueDeal"}:null,
        dealId:id,hash:res.hash,warn:!res.finalized||!after||!split,
        noteKey:!res.finalized?"receiptPendingFinal":(!after?"receiptReadbackFail":null),
        rows:[...(split?[
            {k:"sumSellerReceives",v:fmtWei(split.sellerWei)+" GEN"
              +(split.percent!==null&&split.percent!==undefined?" ("+split.percent+"%)":"")},
            {k:"sumBuyerRefund",v:fmtWei(split.buyerWei)+" GEN"}]
          :[{k:"sumAmount",v:fmtWei(m.amountWei)+" GEN"}]),
          msStateRow(after)]});
    }else if(kind==="timeout"){
      /* OPEN past its delivery deadline: this milestone and every
         later open/pending one refund to the buyer. */
      const ok=await openModal({irreversible:true,title:t("modalTimeoutTitle"),desc:t("modalTimeoutDesc"),
        summary:[...refundRows(deal,idx),
          {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"}],
        okText:t("actTimeoutRefund")});
      if(!ok) return;
      const refund=refundableWei(deal,idx);
      const res=await sendChecked("claim_timeout",[BigInt(id),BigInt(idx)],ok);
      await receiptFor("receiptTimeoutRefund",after=>[
        {k:"sumRefundActual",v:fmtWei(refund)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="withdrawDispute"){
      const ok=await openModal({title:t("modalWithdrawTitle"),desc:t("modalWithdrawDesc"),
        summary:[genRow(t("sumFrozen"),m.amountWei,"big"),
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"}],
        okText:t("actWithdrawDispute")});
      if(!ok) return;
      const res=await sendChecked("withdraw_dispute",[BigInt(id),BigInt(idx)],ok);
      await receiptFor("receiptWithdrawn",after=>[
        {k:"sumAmount",v:fmtWei(m.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="respondDispute"){
      const v=await openModal({title:t("modalRespondTitle"),desc:t("modalRespondDesc"),
        draftKey:"respondDispute:"+id+":"+idx,
        summary:[genRow(t("sumFrozen"),m.amountWei,"big"),...summaryCriteria(deal,m),
          ...(m.disputeReason?[{k:t("disputeReasonLabel"),v:m.disputeReason}]:[]),
          ...(m.disputeReply?[{k:t("disputeReplyLabel"),v:m.disputeReply}]:[]),
          ...(m.judgeDeadline?[{k:t("judgeDeadline"),v:fmtTs(m.judgeDeadline)}]:[])],
        fields:[{id:"response",label:t("fieldResponse"),type:"textarea",required:true,max:1000,
          value:m.disputeResponse||""}],
        okText:t("actRespondDispute"),
        validate:vals=>textFieldProblem(vals.response)
          ?{field:"response",msg:t(textFieldProblem(vals.response)==="format"
              ?"errTextFormatControls":"errReason")}:null});
      if(!v) return;
      const res=await sendChecked("respond_to_dispute",[BigInt(id),BigInt(idx),v.response],v);
      clearModalDraft("respondDispute",id,idx);
      await receiptFor("receiptResponded",after=>[
        {k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="releasePartial"){
      /* Buyer releases the undisputed portion inside the review
         window, once per milestone, bound to the delivery
         version read. The percent is of the amount still in
         escrow; the remainder keeps every closing path, and a
         pending settlement offer lapses with the release. */
      const v=await openModal({irreversible:true,
        title:t("modalPartialTitle"),desc:t("modalPartialDesc"),
        draftKey:"releasePartial:"+id+":"+idx,
        deadlineTs:m.reviewDeadline||deal.reviewDeadline||0,
        summary:[genRow(t("sumOriginalAmount"),
            m.originalAmountWei||m.amountWei,"big"),
          genRow(t("sumFrozen"),m.amountWei),
          ...summaryCriteria(deal,m),
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          ...(settlementLive(m)
            ?[{k:t("settlementTitle"),v:t("settlementLapsesPartial")}]:[])],
        fields:[{id:"percent",label:t("fieldPartialPercent"),
          type:"number",inputmode:"numeric",value:"50",placeholder:"50",
          min:1,maxValue:99,step:1,max:2,required:true,
          hint:t("fieldPartialPercentHint"),
          preview:vals=>{
            if(!/^\d+$/.test(vals.percent||"")
                ||Number(vals.percent)<1||Number(vals.percent)>99)
              return t("partialPreviewInvalid");
            const sp=splitWei(m.amountWei,Number(vals.percent));
            return t("partialPreview",{p:Number(vals.percent),
              seller:fmtWei(sp.sellerWei),buyer:fmtWei(sp.buyerWei)});
          },
          quick:[25,50,75],quickLabel:t("fieldSettlementQuick")}],
        okText:t("actReleasePartial"),
        validate:vals=>{
          if(!/^\d+$/.test(vals.percent)
              ||Number(vals.percent)<1||Number(vals.percent)>99)
            return {field:"percent",msg:t("errPartialPercent")};
          const sp=splitWei(m.amountWei,Number(vals.percent));
          if(BigInt(sp.sellerWei)<=0n||BigInt(sp.buyerWei)<=0n)
            return {field:"percent",msg:t("errPartialTooSmall")};
          return null;
        }});
      if(!v) return;
      const pct=Number(v.percent);
      const sp=splitWei(m.amountWei,pct);
      const res=await sendChecked("release_partial",
        [BigInt(id),BigInt(idx),BigInt(pct),
         BigInt(m.deliveryVersion||0)],v);
      clearModalDraft("releasePartial",id,idx);
      await receiptFor("receiptPartialReleased",after=>{
        const am=after?after.milestones[idx]:null;
        return [{k:"sumPartialPercent",v:pct+"%"},
          {k:"sumPartialReleased",
           v:fmtWei(am&&am.partialReleasedWei
             ?am.partialReleasedWei:sp.sellerWei)+" GEN"},
          {k:"sumRemainderLocked",
           v:fmtWei(am?am.amountWei:sp.buyerWei)+" GEN"},
          msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="replyDispute"){
      /* Buyer answers the seller's response; adjudication reads
         reason, response and reply together. Needs a response
         to answer and closes with the judge window. */
      const v=await openModal({title:t("modalReplyTitle"),
        desc:t("modalReplyDesc"),
        draftKey:"replyDispute:"+id+":"+idx,
        deadlineTs:m.judgeDeadline||0,
        summary:[genRow(t("sumFrozen"),m.amountWei,"big"),
          ...summaryCriteria(deal,m),
          ...(m.disputeReason?[{k:t("disputeReasonLabel"),v:m.disputeReason}]:[]),
          ...(m.disputeResponse?[{k:t("disputeResponseLabel"),v:m.disputeResponse}]:[]),
          ...(m.judgeDeadline?[{k:t("judgeDeadline"),v:fmtTs(m.judgeDeadline)}]:[])],
        fields:[{id:"reply",label:t("fieldReply"),type:"textarea",
          required:true,max:1000,value:m.disputeReply||""}],
        okText:t("actReplyDispute"),
        validate:vals=>textFieldProblem(vals.reply)
          ?{field:"reply",msg:t(textFieldProblem(vals.reply)==="format"
              ?"errTextFormatControls":"errReason")}:null});
      if(!v) return;
      const res=await sendChecked("reply_to_dispute_response",
        [BigInt(id),BigInt(idx),v.reply],v);
      clearModalDraft("replyDispute",id,idx);
      await receiptFor("receiptReplied",after=>[
        {k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="leaveReview"||kind==="replyReview"){
      /* The written review exchange: one immutable review per
         recorded result, one seller reply, each inside its
         90-day window. The summary names the recorded outcome
         and share the text will stand beside. */
      const leaving=kind==="leaveReview";
      const outcomeLabel=m.outcome
        &&t("outcome_"+m.outcome)!=="outcome_"+m.outcome
        ?t("outcome_"+m.outcome):(m.outcome||"—");
      const deadlineTs=leaving
        ?(m.closedAt?m.closedAt+REVIEW_WINDOW_SECONDS:0)
        :(m.reviewAt?m.reviewAt+REVIEW_WINDOW_SECONDS:0);
      const v=await openModal({irreversible:true,
        title:t(leaving?"modalReviewTitle":"modalReviewReplyTitle"),
        desc:t(leaving?"modalReviewDesc":"modalReviewReplyDesc"),
        draftKey:kind+":"+id+":"+idx,
        deadlineTs,
        summary:[genRow(t("sumOriginalAmount"),
            m.originalAmountWei||m.amountWei,"big"),
          ...summaryCriteria(deal,m),
          {k:t("sumOutcome"),
           v:outcomeLabel+" · "+t("sellerGot",
             {p:m.overallSellerPercent||0})},
          {k:t(leaving?"sumSeller":"sumBuyer"),
           v:leaving?sellerAddr:deal.buyer,cls:"mono"},
          ...(!leaving&&m.reviewText
            ?[{k:t("reviewByBuyer"),v:m.reviewText}]:[]),
          ...(deadlineTs?[{k:t(leaving?"sumReviewBy":"sumReplyBy"),
            v:fmtTs(deadlineTs)}]:[])],
        fields:[{id:"text",
          label:t(leaving?"fieldReview":"fieldReviewReply"),
          type:"textarea",required:true,max:MAX_REVIEW_CHARS}],
        okText:t(leaving?"actLeaveReview":"actReplyReview"),
        validate:vals=>textFieldProblem(vals.text)
          ?{field:"text",msg:t(textFieldProblem(vals.text)==="format"
              ?"errTextFormatControls":"errReason")}:null});
      if(!v) return;
      const res=await sendChecked(
        leaving?"leave_review":"reply_to_review",
        [BigInt(id),BigInt(idx),v.text],v);
      clearModalDraft(kind,id,idx);
      await receiptFor(
        leaving?"receiptReviewLeft":"receiptReviewReplied",
        after=>[{k:"sumOutcome",
          v:outcomeLabel+" · "+t("sellerGot",
            {p:m.overallSellerPercent||0})},
          msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="proposeSettlement"){
      const v=await openModal({title:t("modalProposeTitle"),desc:t("modalProposeDesc"),
        draftKey:"proposeSettlement:"+id+":"+idx,
        summary:[genRow(t("sumFrozen"),m.amountWei,"big")],
        /* Agreement is not bound to the verdict's five-step scale:
           any whole percent 0-100, with the old tiers as quick
           picks. */
        fields:[{id:"percent",label:t("fieldSettlementPercent"),
          type:"number",inputmode:"numeric",value:"50",placeholder:"50",
          min:0,maxValue:100,step:1,max:3,required:true,
          hint:t("fieldSettlementPercentHint"),
          preview:vals=>{
            if(!/^\d+$/.test(vals.percent||"")||Number(vals.percent)>100)
              return t("settlementPreviewInvalid");
            const sp=splitWei(m.amountWei,Number(vals.percent));
            return t("settlementPreview",{p:Number(vals.percent),
              seller:fmtWei(sp.sellerWei),buyer:fmtWei(sp.buyerWei)});
          },
          quick:[0,25,50,75,100],quickLabel:t("fieldSettlementQuick")}],
        okText:t("actProposeSettlement"),
        validate:vals=>/^\d+$/.test(vals.percent)
            &&Number(vals.percent)<=100
          ?null:{field:"percent",msg:t("errSettlementPercent")}});
      if(!v) return;
      const pct=Number(v.percent);
      const res=await sendChecked("propose_settlement",[BigInt(id),BigInt(idx),BigInt(pct)],v);
      clearModalDraft("proposeSettlement",id,idx);
      await receiptFor("receiptSettlementProposed",after=>{
        const am=after?after.milestones[idx]:null;
        const sp=splitWei(m.amountWei,pct);
        return [{k:"sumSettlementPercent",v:pct+"%"},
          {k:"sumSellerReceives",v:fmtWei(sp.sellerWei)+" GEN"},
          {k:"sumBuyerRefund",v:fmtWei(sp.buyerWei)+" GEN"},
          ...(am&&am.settlementExpiresAt
            ?[{k:"sumProposalExpires",v:fmtTs(am.settlementExpiresAt)}]:[]),
          msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="acceptSettlement"){
      const pct=m.settlementPercent, nonce=m.settlementNonce||0;
      const ok=await openModal({irreversible:true,title:t("modalAcceptSettlementTitle"),
        deadlineTs:m.settlementExpiresAt||0,
        desc:t("modalAcceptSettlementDesc"),
        summary:[...splitRows(m.amountWei,pct),
          ...(m.settlementExpiresAt?[{k:t("sumProposalExpires"),
            v:fmtTs(m.settlementExpiresAt)}]:[])],
        okText:t("actAcceptSettlement")});
      if(!ok) return;
      const res=await sendChecked("accept_settlement",
        [BigInt(id),BigInt(idx),BigInt(pct),BigInt(nonce)],ok);
      await receiptFor("receiptSettlementAccepted",after=>{
        const am=after?after.milestones[idx]:null;
        const split=(am&&closedSplit(am))||splitWei(m.amountWei,pct);
        return [{k:"sumSellerReceives",v:fmtWei(split.sellerWei)+" GEN ("+pct+"%)"},
          {k:"sumBuyerRefund",v:fmtWei(split.buyerWei)+" GEN"},msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="revokeSettlement"){
      const ok=await openModal({title:t("modalRevokeSettlementTitle"),
        desc:t("modalRevokeSettlementDesc"),
        summary:[genRow(t("sumFrozen"),m.amountWei,"big"),
          {k:t("sumSettlementPercent"),v:m.settlementPercent+"%"}],
        okText:t("actRevokeSettlement")});
      if(!ok) return;
      const res=await sendChecked("revoke_settlement",[BigInt(id),BigInt(idx)],ok);
      await receiptFor("receiptSettlementRevoked",after=>[
        {k:"sumFrozen",v:fmtWei(m.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="extendDeadline"){
      /* Buyer grants more time before the deadline passes. The
         dialog validates against the same bounds the contract
         enforces -- at least 1 hour, at most 3 per round, and the
         round's total length at most twice its original window
         and never past the global cap -- and its presets are
         computed from that cap, so a doomed extension is not
         offered and a custom one is explained here instead of
         reverting after signing. On an older deployment the
         method does not exist; the error mapping below says so
         plainly and nothing is sent. */
      const deadline=m.deliveryDeadline||deal.deliveryDeadline;
      const latest=extensionLatestDeadline(deal,m);
      const maxSeconds=extensionMaxSeconds(deal,m);
      const presetOptions=extensionPresetOptions(deal,m);
      /* Default to the longest standard preset up to 3 days that
         fits the cap (the old fixed default), else the first
         preset that fits. */
      const presetValues=presetOptions.map(o=>o.value)
        .filter(v=>v!=="custom");
      const standardValues=presetValues.filter(v=>
        [3600,21600,43200,86400,259200,604800].includes(Number(v)));
      const defaultPreset=standardValues
        .filter(v=>Number(v)<=259200).pop()
        ||presetValues[0]||"custom";
      const used=m.deliveryExtensionCount||0;
      const extensionSeconds=vals=>{
        if(vals.extension!=="custom") return Number(vals.extension);
        const hours=Number(vals.customHours);
        return Number.isInteger(hours)&&hours>=1?hours*3600:null;
      };
      const v=await openModal({title:t("modalExtendTitle"),
        desc:t("modalExtendDesc"),draftKey:"extendDeadline:"+id+":"+idx,
        deadlineTs:deadline||0,
        summary:[genRow(t("sumAmount"),m.amountWei,"big"),
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          ...(deadline?[{k:t("sumCurrentDeadline"),
            v:deadlineText(deadline)}]:[]),
          {k:t("sumExtensionsUsed"),
           v:used+" / "+MAX_DELIVERY_EXTENSIONS},
          ...((m.deliveryExtendedSeconds||0)>0
            ?[{k:t("sumExtendedTotal"),
               v:windowText(m.deliveryExtendedSeconds)
                 ||(m.deliveryExtendedSeconds+"s")}]:[]),
          ...(latest?[{k:t("sumLatestDeadline"),v:fmtTs(latest)}]:[]),
          ...(maxSeconds!==null&&maxSeconds>=3600
            ?[{k:t("sumMaxExtension"),
               v:"+"+(windowText(maxSeconds)||(maxSeconds+"s"))}]:[])],
        fields:[
          {id:"extension",label:t("fieldExtension"),type:"select",
           value:defaultPreset,options:presetOptions},
          {id:"customHours",label:t("fieldCustomHours"),type:"number",
           placeholder:"48",max:10,
           linkedSelect:{field:"extension",value:"custom"},
           preview:vals=>{
             const secs=extensionSeconds(vals);
             return secs&&deadline
               ?t("extensionPreview",{time:fmtTs(deadline+secs)}):"";
           },
           hint:t("fieldCustomHoursHint",{max:maxSeconds!==null
             ?Math.floor(maxSeconds/3600):90*24})}],
        okText:t("actExtendDeadline")+" ("+(used+1)+"/"
          +MAX_DELIVERY_EXTENSIONS+")",
        validate:vals=>{
          const seconds=extensionSeconds(vals);
          if(seconds===null)
            return {field:"customHours",msg:t("errExtensionCustom")};
          if(used>=MAX_DELIVERY_EXTENSIONS)
            return {field:"extension",msg:t("errExtensionLimit")};
          if(deadline&&nowSec()>deadline)
            return {field:"extension",msg:t("errDeadlinePassed")};
          if(latest&&deadline&&deadline+seconds>latest)
            return {field:vals.extension==="custom"
              ?"customHours":"extension",
              msg:t("errExtensionTooLong",{time:fmtTs(latest)})};
          if(seconds<3600)
            return {field:vals.extension==="custom"
              ?"customHours":"extension",msg:t("errExtensionCustom")};
          if(seconds>90*86400)
            return {field:"customHours",msg:t("errWindowRange")};
          return null;
        }});
      if(!v) return;
      const seconds=extensionSeconds(v);
      const res=await sendChecked("extend_delivery_deadline",
        [BigInt(id),BigInt(idx),BigInt(seconds)],v);
      clearModalDraft("extendDeadline",id,idx);
      await receiptFor("receiptExtended",after=>{
        const am=after?after.milestones[idx]:null;
        const newDeadline=(am&&(am.deliveryDeadline
          ||after.deliveryDeadline))||(deadline?deadline+seconds:0);
        return [{k:"sumStillLocked",v:fmtWei(m.amountWei)+" GEN"},
          ...(newDeadline?[{k:"sumNewDeadline",
            v:fmtTs(newDeadline)}]:[]),
          {k:"sumExtensionsUsed",
           v:((am&&am.deliveryExtensionCount)||used+1)
             +" / "+MAX_DELIVERY_EXTENSIONS},
          msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="extendReviewDeadline"){
      /* Seller grants the buyer more review time before the
         deadline passes. The dialog validates against the
         same bounds the contract enforces -- at least 1 hour,
         at most 3 per delivery round, and the cumulative cap
         (reviewExtensionRemainingSeconds) -- and its presets
         are computed from that cap, so a doomed extension is
         not offered and a custom one is explained here instead
         of reverting after signing. On an older deployment the
         method does not exist; the error mapping below says so
         plainly and nothing is sent. */
      const deadline=m.reviewDeadline||deal.reviewDeadline;
      const remaining=reviewExtensionRemainingSeconds(deal,m);
      const latest=deadline&&remaining!==null?deadline+remaining:0;
      const presetOptions=presetOptionsForMax(remaining);
      const presetValues=presetOptions.map(o=>o.value)
        .filter(v=>v!=="custom");
      const standardValues=presetValues.filter(v=>
        [3600,21600,43200,86400,259200,604800].includes(Number(v)));
      const defaultPreset=standardValues
        .filter(v=>Number(v)<=259200).pop()
        ||presetValues[0]||"custom";
      const used=m.reviewExtensionCount||0;
      const extensionSeconds=vals=>{
        if(vals.extension!=="custom") return Number(vals.extension);
        const hours=Number(vals.customHours);
        return Number.isInteger(hours)&&hours>=1?hours*3600:null;
      };
      const v=await openModal({title:t("modalExtendReviewTitle"),
        desc:t("modalExtendReviewDesc"),
        draftKey:"extendReviewDeadline:"+id+":"+idx,
        deadlineTs:deadline||0,
        summary:[genRow(t("sumAmount"),m.amountWei,"big"),
          {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
          ...(deadline?[{k:t("sumCurrentDeadline"),
            v:deadlineText(deadline)}]:[]),
          {k:t("sumExtensionsUsed"),
           v:used+" / "+MAX_REVIEW_EXTENSIONS},
          ...((m.reviewExtendedSeconds||0)>0
            ?[{k:t("sumExtendedTotal"),
               v:windowText(m.reviewExtendedSeconds)
                 ||(m.reviewExtendedSeconds+"s")}]:[]),
          ...(latest?[{k:t("sumLatestDeadline"),v:fmtTs(latest)}]:[]),
          ...(remaining!==null&&remaining>=3600
            ?[{k:t("sumMaxExtension"),
               v:"+"+(windowText(remaining)||(remaining+"s"))}]:[])],
        fields:[
          {id:"extension",label:t("fieldExtension"),type:"select",
           value:defaultPreset,options:presetOptions},
          {id:"customHours",label:t("fieldCustomHours"),type:"number",
           placeholder:"24",max:10,
           linkedSelect:{field:"extension",value:"custom"},
           preview:vals=>{
             const secs=extensionSeconds(vals);
             return secs&&deadline
               ?t("reviewExtensionPreview",{time:fmtTs(deadline+secs)}):"";
           },
           hint:t("fieldCustomHoursHint",{max:remaining!==null
             ?Math.floor(remaining/3600):30*24})}],
        okText:t("actExtendReview")+" ("+(used+1)+"/"
          +MAX_REVIEW_EXTENSIONS+")",
        validate:vals=>{
          const seconds=extensionSeconds(vals);
          if(seconds===null)
            return {field:"customHours",msg:t("errExtensionCustom")};
          if(used>=MAX_REVIEW_EXTENSIONS)
            return {field:"extension",msg:t("errReviewExtensionLimit")};
          if(deadline&&nowSec()>deadline)
            return {field:"extension",msg:t("errReviewExpired")};
          if(latest&&deadline&&deadline+seconds>latest)
            return {field:vals.extension==="custom"
              ?"customHours":"extension",
              msg:t("errReviewExtensionTooLong",{time:fmtTs(latest)})};
          if(seconds<3600)
            return {field:vals.extension==="custom"
              ?"customHours":"extension",msg:t("errExtensionCustom")};
          if(seconds>30*86400)
            return {field:"customHours",msg:t("errWindowRange")};
          return null;
        }});
      if(!v) return;
      const seconds=extensionSeconds(v);
      const res=await sendChecked("extend_review_deadline",
        [BigInt(id),BigInt(idx),BigInt(seconds)],v);
      clearModalDraft("extendReviewDeadline",id,idx);
      await receiptFor("receiptReviewExtended",after=>{
        const am=after?after.milestones[idx]:null;
        const newDeadline=(am&&(am.reviewDeadline
          ||after.reviewDeadline))||(deadline?deadline+seconds:0);
        return [{k:"sumStillLocked",v:fmtWei(m.amountWei)+" GEN"},
          ...(newDeadline?[{k:"sumNewDeadline",
            v:fmtTs(newDeadline)}]:[]),
          {k:"sumExtensionsUsed",
           v:((am&&am.reviewExtensionCount)||used+1)
             +" / "+MAX_REVIEW_EXTENSIONS},
          msStateRow(after)];
      },res.hash,res.finalized);
    }else if(kind==="withdrawCancel"){
      const ok=await openModal({title:t("modalWithdrawCancelTitle"),
        desc:t("modalWithdrawCancelDesc"),
        summary:[...refundRows(deal),{k:t("sumRecipient"),v:deal.buyer,cls:"mono"}],
        okText:t("actWithdrawCancel")});
      if(!ok) return;
      const res=await sendChecked("withdraw_cancel_request",[BigInt(id)],ok);
      await receiptFor("receiptCancelWithdrawn",after=>[
        {k:"sumStillLocked",v:fmtWei(refundableWei(deal))+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="acceptDeal"||kind==="rejectDeal"){
      /* Named-seller acceptance on newer deployments. On an older
         contract these methods do not exist; the error mapping says
         so plainly and nothing is sent. */
      const accepting=kind==="acceptDeal";
      if(accepting){
        const awayBlock=await availabilityBlock(
          account,"errYouAway");
        if(awayBlock){ toast(awayBlock,true); return; }
      }
      const ok=await openModal({irreversible:true,
        deadlineTs:accepting?(deal.sellerAcceptDeadline||0):0,
        title:t(accepting?"modalAcceptDealTitle":"modalRejectDealTitle"),
        desc:t(accepting?"modalAcceptDealDesc":"modalRejectDealDesc"),
        summary:[genRow(t("sumAmount"),deal.amountWei,"big"),
          {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
          ...summaryCriteria(deal,null),
          {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          ...floorSummaryRows(floorOf(deal)),
          ...(deal.sellerAcceptDeadline
            ?[{k:t("sumSellerAcceptDeadline"),v:fmtTs(deal.sellerAcceptDeadline)}]:[]),
          ...milestoneRows(deal),
          ...(accepting?windowRows(deal,true)
            :[genRow(t("sumRefundActual"),refundableWei(deal),"big")])],
        okText:t(accepting?"actAcceptDeal":"actRejectDeal")});
      if(!ok) return;
      const res=await sendChecked(accepting?"accept_deal":"reject_deal",[BigInt(id)],ok);
      const afterDeal=await receiptFor(
        accepting?"receiptDealAccepted":"receiptDealRejected",after=>[
          {k:"sumAmount",v:fmtWei(deal.amountWei)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
      if(accepting&&res.finalized&&afterDeal&&lastReceipt
          &&afterDeal.milestones[0]&&afterDeal.milestones[0].state==="OPEN"){
        lastReceipt.next={kind:"deliver",id,idx:0,labelKey:"actDeliver"};
        renderReceipt();
      }
    }else if(kind==="expireSellerAccept"||kind==="continueDeal"
        ||kind==="terminateDeal"||kind==="expirePause"){
      const conf={
        expireSellerAccept:["modalExpireSellerAcceptTitle","modalExpireSellerAcceptDesc",
          "actExpireSellerAccept","expire_seller_accept","receiptSellerAcceptExpired"],
        continueDeal:["modalContinueTitle","modalContinueDesc",
          "actContinueDeal","continue_deal","receiptContinued"],
        terminateDeal:["modalTerminateTitle","modalTerminateDesc",
          "actTerminateDeal","terminate_deal","receiptTerminated"],
        expirePause:["modalExpirePauseTitle","modalExpirePauseDesc",
          "actExpirePause","expire_pause","receiptPauseExpired"],
      }[kind];
      const remaining=refundableWei(deal);
      const ok=await openModal({irreversible:kind!=="continueDeal",
        title:t(conf[0]),desc:t(conf[1]),
        summary:[genRow(t("sumAmount"),deal.amountWei,"big"),
          {k:t("sumTitle"),v:deal.title||"—",cls:"wrap"},
          {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          ...milestoneRows(deal),
          ...(kind==="continueDeal"
            ?[...(deal.pauseDeadline?[{k:t("sumPauseDeadline"),v:fmtTs(deal.pauseDeadline)}]:[]),
              ...windowRows(deal,true)]
            :[genRow(t("sumRemainingLocked"),remaining),
              genRow(t("sumRefundActual"),remaining,"big")])],
        okText:t(conf[2])});
      if(!ok) return;
      const res=await sendChecked(conf[3],[BigInt(id)],ok);
      await receiptFor(conf[4],after=>[
        ...(kind==="continueDeal"
          ?[{k:"sumAmount",v:fmtWei(deal.amountWei)+" GEN"}]
          :[{k:"sumRefundActual",v:fmtWei(remaining)+" GEN"}]),
        msStateRow(after)],res.hash,res.finalized);
    }else if(kind==="abandonDeal"){
      /* The refund covers every unclosed milestone, including one
         delivered or disputed; closed milestones keep their payout.
         The modal must say the active milestone is recorded as a
         0-percent abandoned result, not a clean cancellation. */
      const refund=abandonRefundWei(deal);
      let paid=0n;
      for(const mm of deal.milestones){
        const split=closedSplit(mm);
        if(split) paid+=BigInt(split.sellerWei)+BigInt(split.buyerWei);
      }
      const ok=await openModal({irreversible:true,
        title:t("modalAbandonTitle"),desc:t("modalAbandonDesc"),
        summary:[genRow(t("sumRefundActual"),refund,"big"),
          ...(paid>0n?[genRow(t("sumAlreadyPaid"),paid)]:[]),
          {k:t("sumBuyer"),v:deal.buyer,cls:"mono"},
          {k:t("sumSeller"),v:sellerAddr,cls:"mono"},
          ...milestoneRows(deal,mm=>
            ["OPEN","PENDING","DELIVERED","DISPUTED"].includes(mm.state)
              ?" → "+t("sumBuyerRefund"):"")],
        okText:t("actAbandonDeal")});
      if(!ok) return;
      const res=await sendChecked("seller_abandon",[BigInt(id)],ok);
      await receiptFor("receiptAbandoned",after=>[
        {k:"sumRefundActual",v:fmtWei(refund)+" GEN"},msStateRow(after)],
        res.hash,res.finalized);
    }else if(kind==="expire"||kind==="cancel"
        ||kind==="requestCancel"||kind==="approveCancel"){
      const conf={
        expire:["modalExpireTitle","modalExpireDesc","actExpireListing","expire_listing","receiptExpired"],
        cancel:["modalCancelTitle","modalCancelDesc","actCancel","cancel_deal","receiptCancelled"],
        requestCancel:["modalReqCancelTitle","modalReqCancelDesc","actRequestCancel","request_cancel","receiptCancelRequested"],
        approveCancel:["modalApproveCancelTitle","modalApproveCancelDesc","actApproveCancel","approve_cancel","receiptCancelApproved"],
      }[kind];
      const ok=await openModal({irreversible:kind!=="requestCancel",
        title:t(conf[0]),desc:t(conf[1]),
        summary:[...refundRows(deal),
          {k:t("sumRecipient"),v:deal.buyer,cls:"mono"}],
        okText:t(conf[2])});
      if(!ok) return;
      const refund=refundableWei(deal);
      const res=await sendChecked(conf[3],[BigInt(id)],ok);
      await receiptFor(conf[4],after=>[
        ...(kind==="requestCancel"
          ?[{k:"sumStillLocked",v:fmtWei(refund)+" GEN"}]
          :[{k:"sumRefundActual",v:fmtWei(refund)+" GEN"}]),
        msStateRow(after)],res.hash,res.finalized);
    }
  }catch(e){
    const method={deliver:deliverMethod,dispute:"dispute_delivery",
      revision:"request_revision",accept:"accept_delivery",
      judge:"judge_delivery",fallback:"claim_timeout",timeout:"claim_timeout",
      withdrawDispute:"withdraw_dispute",
      respondDispute:"respond_to_dispute",
      replyDispute:"reply_to_dispute_response",
      leaveReview:"leave_review",replyReview:"reply_to_review",
      releasePartial:"release_partial",
      proposeSettlement:"propose_settlement",
      acceptSettlement:"accept_settlement",
      revokeSettlement:"revoke_settlement",
      extendDeadline:"extend_delivery_deadline",
      extendReviewDeadline:"extend_review_deadline",
      withdrawCancel:"withdraw_cancel_request",
      acceptDeal:"accept_deal",rejectDeal:"reject_deal",
      expireSellerAccept:"expire_seller_accept",
      continueDeal:"continue_deal",terminateDeal:"terminate_deal",
      expirePause:"expire_pause",abandonDeal:"seller_abandon",
      expire:"expire_listing",cancel:"cancel_deal",
      requestCancel:"request_cancel",approveCancel:"approve_cancel"}[kind]||null;
    if(e&&(e.broadcast||e.possiblyBroadcast)){
      /* Already broadcast: tracked as pending confirmation or final
         execution failure — never a direct retry of this action. */
      reportActionError(e,null,method);
    }else{
      const raw=rawErrorText(e);
      const parts=method&&new RegExp(method+"|unknown (method|function)|no such (method|function)|method not found|function not found","i").test(raw)
        ?{key:"errOldDeployment",vars:{method}}
        :friendlyErrorParts(e,method);
      const msg=parts.key?t(parts.key,parts.vars):parts.text;
      toast(msg,true);
      /* Retry reopens the flow from a fresh read — it never resends. */
      showErrorBanner(msg,()=>dealAction(kind,id,idx),"action",
        bannerOpts(parts));
    }
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
}

/* ================= settled showcase ================= */
let settledScanned=0;   // deals scanned (latest 50) behind the showcase
function renderSettled(){
  const el=$("settledList");
  setBusy("settledList",cache.settled===null||refreshingSections.has("settled"));
  if(cache.settled===null){ setSectionHtml(el,skeletonCards(3)); return; }
  if(loadErr.settled){
    if(setSectionHtml(el,errorState("settled"))) wireRetry(el);
    return;
  }
  const truncHtml=(cache.settled.length>6||settledScanned>=50)
    ?`<div class="trunc-note">${esc(t("settledTrunc"))}</div>`:"";
  if(!cache.settled.length){
    setSectionHtml(el,settledScanned>=50
      ?emptyState(t("settledEmptyScannedTitle"),
          t("settledEmptyScanned"),"#board",t("mineEmptyCta"))
      :emptyState(t("settledEmptyTitle"),t("settledEmpty"),
          "#board",t("mineEmptyCta")));
    return;
  }
  setSectionHtml(el,truncHtml+cache.settled.slice(0,6).map(d=>`<article class="deal" data-deal-id="${d.id}">${dealCardHead(d)}
    <div class="meta">${esc(t("buyerLabel"))} ${addrBtn(d.buyer)}
      → ${esc(t("sellerWord"))} ${addrBtn(d.seller)}
      · ${esc(t("milestonesWord",{n:d.milestones.length}))}</div>
    ${criteriaHtml(d)}
    ${progressHtml(d)}
    ${d.milestones.filter(m=>m.verdict||m.state==="RELEASED"||m.state==="SETTLED").map(m=>
      `<div class="meta">${esc(t("verdictWord"))}${m.verdict?": "+esc(verdictLabel(m.verdict)):""}
       ${(m.partialReleasedWei&&m.partialReleasedWei!=="0"?m.overallSellerPercent:m.sellerPercent)!==null&&(m.partialReleasedWei&&m.partialReleasedWei!=="0"?m.overallSellerPercent:m.sellerPercent)!==undefined?" · "+esc(t("sellerGot",{p:(m.partialReleasedWei&&m.partialReleasedWei!=="0")?m.overallSellerPercent:m.sellerPercent})):""}
       ${m.verdictReason?"<br>"+esc(m.verdictReason):""}</div>`).join("")}
    <div class="foot"><div class="card-actions">${shareBtn(d)}${repeatBtn(d)}${auditBtns(d)}</div></div>
  </article>`).join(""));
  markSharedCards();
}
async function loadSettled(){
  const seq=nextLoadSeq("settled");
  try{
    /* The board already read the newest 100 deals of every state;
       settled is a filter of that, not another heavy RPC read. */
    const all=(Array.isArray(cache.board)&&cache.board.length)
      ?cache.board
      :normDeals(await read("get_deals",[BigInt(0),BigInt(50)]));
    if(seq!==loadSeq.settled) return true;
    settledScanned=all.length;
    cache.settled=all.filter(d=>d.state==="RELEASED"||d.state==="SETTLED");
    loadErr.settled=false; markUpdated("settled");
  }catch(e){
    if(isAbortLikeError(e)) return true;   // view switch aborted it
    console.warn("get_deals",e);
    if(cache.settled===null){ cache.settled=[]; loadErr.settled=true; }
    markStale("settled");
    renderSettled();
    return false;
  }
  renderSettled();
  return !loadErr.settled;
}
$("settledRefresh").addEventListener("click",e=>refreshSection("settled",e.currentTarget));

/* ================= activity ================= */
/* Exact contract action -> label. No fuzzy matching: judge_failed
   must never read as settled, cancel_approved is not deal_cancelled,
   and a resubmission is not a first submission. Unknown future
   actions fall back to a generic label with the raw action shown. */
const EVENT_LABELS={
  deal_created:"evDealCreated2",
  open_deal_created:"evOpenDealCreated",
  open_deal_accepted:"evOpenDealAccepted",
  listing_expired:"evListingExpired",
  deal_cancelled:"evDealCancelled",
  cancel_requested:"evCancelRequested",
  cancel_approved:"evCancelApproved",
  delivery_submitted:"evDeliverySubmitted",
  delivery_resubmitted:"evDeliveryResubmitted",
  delivery_accepted:"evDeliveryAccepted",
  revision_requested:"evRevisionRequested",
  delivery_disputed:"evDeliveryDisputed",
  judge_failed:"evJudgeFailed",
  delivery_judged:"evDeliveryJudged",
  fallback_settled:"evFallbackSettled",
  timeout_refunded:"evTimeoutRefunded",
  milestone_activated:"evMilestoneActivated",
  dispute_withdrawn:"evDisputeWithdrawn",
  dispute_responded:"evDisputeResponded",
  dispute_replied:"evDisputeReplied",
  review_left:"evReviewLeft",
  review_replied:"evReviewReplied",
  bid_placed:"evBidPlaced",
  bid_withdrawn:"evBidWithdrawn",
  bid_rejected:"evBidRejected",
  bid_accepted:"evBidAccepted",
  seller_followed:"evSellerFollowed",
  seller_unfollowed:"evSellerUnfollowed",
  seller_availability_set:"evAvailabilitySet",
  seller_availability_cleared:"evAvailabilityCleared",
  buyer_spending_limits_set:"evSpendingSet",
  buyer_spending_limits_cleared:"evSpendingCleared",
  deal_tags_set:"evDealTagsSet",
  search_saved:"evSearchSaved",
  search_deleted:"evSearchDeleted",
  partial_released:"evPartialReleased",
  payment_credited:"evPaymentCredited",
  payment_withdrawn:"evPaymentWithdrawn",
  withdraw_dispute:"evDisputeWithdrawn",
  settlement_proposed:"evSettlementProposed",
  settlement_accepted:"evSettlementAccepted",
  settlement_revoked:"evSettlementRevoked",
  cancel_request_withdrawn:"evCancelRequestWithdrawn",
  dispute_accepted:"evDisputeAccepted",
  deal_accepted:"evDealAcceptedBySeller",
  deal_accepted_by_seller:"evDealAcceptedBySeller",
  seller_accepted:"evDealAcceptedBySeller",
  deal_rejected:"evDealRejectedBySeller",
  deal_rejected_by_seller:"evDealRejectedBySeller",
  seller_rejected:"evDealRejectedBySeller",
  deal_paused:"evDealPaused",
  deal_continued:"evDealContinued",
  deal_terminated:"evDealTerminated",
  pause_expired:"evPauseExpired",
  seller_accept_expired:"evSellerAcceptExpired",
  seller_abandoned:"evSellerAbandoned",
  review_timeout_released:"evReviewTimeoutReleased",
  /* Legacy deployment spelling: historical entries only. */
  review_timeout_disputed:"evReviewTimeoutDisputed",
  delivery_deadline_extended:"evDeliveryDeadlineExtended",
  review_deadline_extended:"evReviewDeadlineExtended",
};
function activityDetail(action,detail){
  const d=String(detail||"").trim();
  if(!d) return "";
  /* Details are space-separated key=value pairs; some actions
     carry two (extension_seconds + delivery_deadline,
     seller_percent + settlement_nonce). */
  const pairs={};
  for(const part of d.split(/\s+/)){
    const kv=/^([a-z_]+)=(\S+)$/.exec(part);
    if(kv) pairs[kv[1]]=kv[2];
  }
  /* partial_released: seller_percent + amount_wei;
     payment_credited / payment_withdrawn: payee + amount_wei. */
  if(action==="partial_released"&&pairs.seller_percent&&pairs.amount_wei)
    return t("evDetailPartial",{p:pairs.seller_percent,
      amt:fmtWei(pairs.amount_wei)});
  if((action==="payment_credited"||action==="payment_withdrawn")
      &&pairs.amount_wei)
    return t("evDetailPayment",{amt:fmtWei(pairs.amount_wei),
      payee:pairs.payee?short(pairs.payee):"—"});
  if(action==="delivery_deadline_extended"
      &&pairs.extension_seconds&&pairs.delivery_deadline)
    return t("evDetailExtension",{
      d:windowText(Number(pairs.extension_seconds))
        ||(pairs.extension_seconds+"s"),
      time:fmtTs(Number(pairs.delivery_deadline))});
  if(action==="review_deadline_extended"
      &&pairs.extension_seconds&&pairs.review_deadline)
    return t("evDetailExtension",{
      d:windowText(Number(pairs.extension_seconds))
        ||(pairs.extension_seconds+"s"),
      time:fmtTs(Number(pairs.review_deadline))});
  if((action==="review_left"||action==="review_replied")
      &&pairs.outcome){
    const label=t("outcome_"+pairs.outcome)!=="outcome_"+pairs.outcome
      ?t("outcome_"+pairs.outcome):pairs.outcome;
    return pairs.overall_seller_percent
      ?label+" · "+t("sellerGot",{p:pairs.overall_seller_percent})
      :label;
  }
  if(action==="deal_tags_set"&&pairs.tags)
    return pairs.tags==="none"?t("tagsNone")
      :pairs.tags.split(",").join(", ");
  if((action==="search_saved"||action==="search_deleted")
      &&pairs.name_hex){
    /* The name rides hex-encoded; decode it for the feed,
       falling back to nothing on a malformed record. */
    try{
      const bytes=new Uint8Array(pairs.name_hex.length/2);
      for(let i=0;i<bytes.length;i++)
        bytes[i]=parseInt(pairs.name_hex.slice(i*2,i*2+2),16);
      return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
    }catch(e){ return ""; }
  }
  if((action==="bid_placed"||action==="bid_withdrawn")
      &&pairs.amount_wei)
    return fmtWei(pairs.amount_wei)+" GEN";
  if(action==="bid_rejected"&&pairs.amount_wei)
    return (pairs.seller?short(pairs.seller)+" · ":"")
      +fmtWei(pairs.amount_wei)+" GEN";
  if(action==="bid_accepted"&&pairs.amount_wei)
    return (pairs.seller?short(pairs.seller)+" · ":"")
      +fmtWei(pairs.amount_wei)+" GEN"
      +(pairs.refund_wei
        ?" · "+t("evDetailRefund",{amt:fmtWei(pairs.refund_wei)})
        :"");
  if(action==="open_deal_created"&&pairs.budget_min_wei
      &&pairs.budget_max_wei)
    return t("budgetRangeChip",{min:fmtWei(pairs.budget_min_wei),
      max:fmtWei(pairs.budget_max_wei)});
  const kv=/^([a-z_]+)=(\S+)/.exec(d);
  if(kv){
    const [,key,val]=kv;
    if(key==="seller_percent") return t("evDetailPercent",{p:val});
    if(key==="refund_wei") return t("evDetailRefund",{amt:fmtWei(val)});
    if(key==="failures") return t("evDetailFailures",{n:val});
    if(key==="milestones") return t("evDetailMilestones",{n:val});
    if(key==="seller") return short(val);
    return d;
  }
  /* Free-text detail: delivery URL, dispute/revision reason. */
  return trunc(d,140);
}
function updateActivityMore(){
  const more=$("activityMore"); if(!more) return;
  const hadFocus=document.activeElement===more;
  more.hidden=!activityHasMore||cache.activity===null
    ||!!loadErr.activity||!cache.activity.length;
  if(more.hidden&&hadFocus) $("activity").focus({preventScroll:true});
  setBusyDisabled(more,activityLoadingMore||refreshingSections.has("activity"));
  more.textContent=activityLoadingMore?t("loading"):t("loadMoreActivity");
}
function renderActivity(){
  const el=$("activityList");
  updateActivityMore();
  setBusy("activityList",cache.activity===null||refreshingSections.has("activity"));
  if(cache.activity===null){
    setSectionHtml(el,`<div class="skel" style="border:none;min-height:0"><div class="line w70"></div><div class="line w55"></div><div class="line w40"></div></div>`);
    return;
  }
  if(loadErr.activity&&!cache.activity.length){
    if(setSectionHtml(el,errorState("activity"))) wireRetry(el);
    return;
  }
  if(!cache.activity.length){
    setSectionHtml(el,
      `<div class="empty" style="border:none">${esc(t("activityEmpty"))}
      <br><a class="btn btn-gold btn-sm" href="#create">${esc(t("heroCtaPost"))}</a></div>`);
    return;
  }
  /* Legacy deployment without the paged view: only the latest 20
     events exist here, and the list must say so instead of reading
     as the whole feed. */
  const latestOnlyNote=activityPagingUnsupported
    ?`<div class="degraded-note">${esc(t("activityLatestOnly"))}</div>`:"";
  setSectionHtml(el,latestOnlyNote+cache.activity.map(raw=>{
    const a=(raw&&typeof raw==="object")?raw:{};
    const rawId=pick(a,["deal_id","id"],null);
    const id=(rawId!==null&&Number.isSafeInteger(Number(rawId))
      &&Number(rawId)>=0)?Number(rawId):null;
    const action=String(pick(a,["action","type","event","kind"],"")||"");
    const actor=String(pick(a,["actor","address","sender","user"],"")||"");
    const msIndex=num(pick(a,["milestone_index"],-1),-1);
    const detail=activityDetail(action,pick(a,["detail","message","text"],""));
    /* Contract entries carry ts; tolerate older timestamp spellings. */
    const ts=num(pick(a,["ts","timestamp","created_at","time","at"],0));
    const key=EVENT_LABELS[action];
    let label=key?t(key,{id:id===null?"—":id})
      :(id!==null?t("evGeneric",{id})+(action?" ("+action+")":""):(action||t("evGeneric",{id:"—"})));
    if(msIndex>=0) label+=" · "+t("evMilestone",{n:msIndex+1});
    return `<div class="act-item"><span class="act-dot" aria-hidden="true"></span>
      <div class="what">${id!==null
        ?`<button type="button" data-open-deal="${esc(String(id))}" aria-label="${esc(label)} · ${esc(t("viewDeal",{id}))}">${esc(label)}</button>`
        :esc(label)}${actor?` ${addrBtn(actor)}`:""}
        ${detail?`<div class="act-detail">${esc(detail)}</div>`:""}</div>
      ${ts?`<time class="when act-when" data-ago-ts="${Number(ts)}" datetime="${esc(isoTs(ts))}" title="${esc(fmtTs(ts))}">${esc(agoText(ts))}</time>`:""}</div>`;
  }).join(""));
  updateActivityMore();
}
/* One activity entry's identity for de-duplication across pages:
   the contract seq when present, else the whole entry. New entries
   landing between page reads shift the offsets, so the same entry
   can arrive twice and must not render twice. */
function activityKey(raw){
  const a=(raw&&typeof raw==="object")?raw:{};
  if(a.seq!==undefined&&a.seq!==null) return "seq:"+a.seq;
  try{ return JSON.stringify(raw); }catch(e){ return String(raw); }
}
/* One quiet retry before showing the error wall: a single
   dropped read on a slow network must not stick. */
async function retryActivityOnce(seq){
  await new Promise(r=>setTimeout(r,3000));
  if(seq!==loadSeq.activity) return false;
  try{
    const page=asList(await read("get_activity_page",
      [BigInt(0),BigInt(ACTIVITY_PAGE)]));
    cache.activity=page; activityLoadedPages=1;
    activityNextOffset=page.length;
    activityHasMore=page.length>=ACTIVITY_PAGE;
    loadErr.activity=false; markUpdated("activity"); saveActivityCache();
    renderActivity();
    return true;
  }catch(e){ console.warn("get_activity_page retry",e); return false; }
}
let activityRetryTimer=null;
function scheduleActivityRetry(){
  if(activityRetryTimer) return;
  activityRetryTimer=setTimeout(()=>{
    activityRetryTimer=null;
    if(!cache.activity||!cache.activity.length) loadActivity();
  },15000);
}
let activityLoadPromise=null;
function loadActivity(){
  /* Dedupe: the 30s poll and manual retry used to supersede a
     slow in-flight read (seq mismatch discarded its success),
     leaving the panel stuck on the load-failure wall. */
  if(activityLoadPromise) return activityLoadPromise;
  activityLoadPromise=loadActivityOnce()
    .finally(()=>{ activityLoadPromise=null; });
  return activityLoadPromise;
}
async function loadActivityOnce(){
  const seq=nextLoadSeq("activity");
  const targetPages=Math.max(1,activityLoadedPages);
  try{
    let entries=[], offset=0, pages=0, lastFull=false;
    if(activityPagingUnsupported){
      entries=asList(await read("get_activity",[BigInt(ACTIVITY_PAGE)]));
      if(seq!==loadSeq.activity) return true;
      pages=1; offset=entries.length; lastFull=false;
    }else{
      while(pages<targetPages){
        let page;
        try{
          page=asList(await read("get_activity_page",
            [BigInt(offset),BigInt(ACTIVITY_PAGE)]));
        }catch(pageErr){
          if(isAbortLikeError(pageErr)) throw pageErr;
          /* A transient failure (timeout/429/network) must not
             trigger the legacy read as well: doubling the heavy
             gen_calls is what kept this panel failing on slow
             networks. Legacy fallback is only for deployments
             that deterministically lack the paged view. */
          if(isTransientReadError(pageErr)) throw pageErr;
          if(pages>0||cache.activity!==null) throw pageErr;
          /* Older deployment without the paged view: the legacy
             read proves it, and paging stays off from here. */
          page=asList(await read("get_activity",[BigInt(ACTIVITY_PAGE)]));
          activityPagingUnsupported=true;
          if(seq!==loadSeq.activity) return true;
          entries=page; pages=1; offset=page.length; lastFull=false;
          break;
        }
        if(seq!==loadSeq.activity) return true;
        pages++; offset+=page.length;
        lastFull=page.length>=ACTIVITY_PAGE;
        const seen=new Set(entries.map(activityKey));
        entries=entries.concat(
          page.filter(raw=>!seen.has(activityKey(raw))));
        if(!lastFull) break;
      }
    }
    cache.activity=entries;
    activityLoadedPages=pages; activityNextOffset=offset;
    activityHasMore=lastFull;
    loadErr.activity=false; markUpdated("activity"); saveActivityCache();
  }catch(e){
    if(isAbortLikeError(e)) return true;   // view switch aborted it
    console.warn("get_activity_page",e);
    if(cache.activity===null) cache.activity=[];
    if(!cache.activity.length){
      if(await retryActivityOnce(seq)) return true;
      loadErr.activity=true;
      scheduleActivityRetry();
    }
    markStale("activity");
    renderActivity();
    return false;
  }
  renderActivity();
  return !loadErr.activity;
}
async function loadMoreActivity(){
  if(activityLoadingMore||!activityHasMore
      ||activityPagingUnsupported
      ||refreshingSections.has("activity")) return;
  activityLoadingMore=true; renderActivity();
  const seq=loadSeq.activity;
  try{
    const page=asList(await read("get_activity_page",
      [BigInt(activityNextOffset),BigInt(ACTIVITY_PAGE)]));
    if(seq!==loadSeq.activity) return;
    activityNextOffset+=page.length;
    activityLoadedPages++;
    activityHasMore=page.length>=ACTIVITY_PAGE;
    const seen=new Set((cache.activity||[]).map(activityKey));
    cache.activity=(cache.activity||[]).concat(
      page.filter(raw=>!seen.has(activityKey(raw))));
    loadErr.activity=false; markUpdated("activity");
  }catch(e){
    if(!isAbortLikeError(e)){
      console.warn("get_activity_page",e);
      toast(t("errLoadMoreActivity"),true);
    }
  }finally{
    activityLoadingMore=false; renderActivity();
  }
}
$("activityRefresh").addEventListener("click",e=>refreshSection("activity",e.currentTarget));
$("activityMore").addEventListener("click",loadMoreActivity);

/* ================= seller profile ================= */
function renderSeller(){
  const el=$("sellerResult");
  const s=cache.seller;
  el.setAttribute("aria-busy",String(!!(s&&s.loading)));
  if(!s){ setLiveText($("sellerLive"),"");
    setSectionHtml(el,`<p class="hint" style="margin-top:14px">${esc(t("sellerLookupHint"))}</p>`); return; }
  if(s.loading){ setSectionHtml(el,`<div class="skel" style="min-height:0" aria-hidden="true"><div class="line w55"></div><div class="line w70"></div></div>`); return; }
  if(s.error){
    setLiveText($("sellerLive"),t("sellerLiveError"));
    if(setSectionHtml(el,`<div class="empty err-state" style="padding:28px 20px"><span class="big" role="heading" aria-level="3">${esc(t("loadErrTitle"))}</span>${esc(t("sellerLoadFail"))}
      <br><button type="button" class="btn btn-ghost btn-sm" id="sellerRetry">${esc(t("retry"))}</button></div>`))
      $("sellerRetry").addEventListener("click",()=>lookupSeller(s.address));
    return;
  }
  const d=s.data||{};
  const history=(s.history||[]).filter(x=>sameAddr(x.seller,s.address)&&!isZero(x.seller));
  /* Derive the same numbers from history, so the profile still reads
     correctly if one of the two contract reads failed. Contract totals
     win when present — they cover the seller's whole record, while
     history is capped at the latest 50 deals. The derivation mirrors
     get_seller_stats: a result is successful only when accepted,
     judged or settled at a seller share of at least 50%, one buyer
     contributes at most three successful results and at most
     10 GEN of counted earned value to the successful totals (and
     at most 10 GEN of counted scored value, earned scaled in
     proportion, to the weighted average), and disputed counts only
     disputes the buyer opened (everDisputed) — a lapsed review
     window never marks the seller. */
  let dCompleted=0,dRecorded=0,dSuccessful=0,dDisputed=0;
  let dEarned=0n,dScored=0n,dSuccessfulScored=0n,dActive=0;
  /* Counted (per-buyer-capped) weighted inputs, kept apart from
     the raw lifetime totals above: one buyer contributes at most
     10 GEN of scored value to the weighted average. */
  let dWeightedEarned=0n,dWeightedScored=0n;
  const REPUTATION_CAP_WEI=10000000000000000000n;   // 10 GEN
  const dBuyers=new Set(), dSuccessfulBuyers=new Set();
  const dSuccessfulByBuyer=new Map();
  const dSuccessfulEarnedByBuyer=new Map();
  const dWeightedScoredByBuyer=new Map();
  const dOutcomes={accepted:0,judged:0,settlement:0,fallback:0,
    timeout:0,abandoned:0,cancelled:0};
  /* Collect recorded results first, then aggregate in closing
     order (history arrives newest first): the per-buyer cap keeps
     the first three successful results a buyer contributed, as
     the contract records them. */
  const dResults=[];
  for(const deal of history){
    if(!["RELEASED","SETTLED","CANCELLED"].includes(deal.state)) dActive++;
    for(const m of deal.milestones){
      const knownOutcome=m.outcome&&m.outcome in dOutcomes;
      /* A recorded result: any milestone the contract closed with an
         outcome, plus released/settled ones from deployments that
         predate the outcome field. */
      const recorded=knownOutcome
        ||m.state==="RELEASED"||m.state==="SETTLED";
      if(recorded) dResults.push({deal,m,knownOutcome});
    }
  }
  dResults.sort((a,b)=>((a.m.closedAt||0)-(b.m.closedAt||0))
    ||(a.deal.id-b.deal.id)||(a.m.index-b.m.index));
  for(const {deal,m,knownOutcome} of dResults){
    if(knownOutcome) dOutcomes[m.outcome]++;
    dRecorded++;
    /* Timeouts record but never count as completed. */
    if(m.outcome!=="timeout") dCompleted++;
    if(m.everDisputed) dDisputed++;
    const buyer=String(deal.buyer).toLowerCase();
    dBuyers.add(buyer);
    /* Recorded share is the overall percent (partial release
       included); sellerPercent alone splits only the remainder. */
    const rawPct=(m.partialReleasedWei&&m.partialReleasedWei!=="0")
      ?m.overallSellerPercent
      :(m.sellerPercent===null||m.sellerPercent===undefined
        ?(m.state==="RELEASED"?100:0):m.sellerPercent);
    const pct=Math.max(0,Math.min(100,Math.trunc(num(rawPct,0))));
    const successful=pct>=50&&(knownOutcome
      ?["accepted","judged","settlement"].includes(m.outcome)
      :(m.state==="RELEASED"||m.state==="SETTLED"));
    if(successful){
      dSuccessfulBuyers.add(buyer);
      const contributed=dSuccessfulByBuyer.get(buyer)||0;
      if(contributed<3){
        dSuccessfulByBuyer.set(buyer,contributed+1);
        dSuccessful++;
        /* Earned share only, matching successful_scored_amount_wei,
           and capped at 10 GEN counted per buyer: one outsized
           result records at most the cap, however large it was. */
        const earnedShare=(()=>{ const sp=closedSplit(m);
          return sp?BigInt(sp.sellerWei)
            :msWei(m)*BigInt(pct)/100n; })();
        const countedBefore=dSuccessfulEarnedByBuyer.get(buyer)||0n;
        const counted=earnedShare<REPUTATION_CAP_WEI-countedBefore
          ?earnedShare
          :(REPUTATION_CAP_WEI>countedBefore
            ?REPUTATION_CAP_WEI-countedBefore:0n);
        if(counted>0n){
          dSuccessfulEarnedByBuyer.set(buyer,countedBefore+counted);
          dSuccessfulScored+=counted;
        }
      }
    }
    const split=closedSplit(m);
    if(split){
      dEarned+=BigInt(split.sellerWei);
      try{ dScored+=BigInt(m.originalAmountWei||m.amountWei); }
      catch(e){ dScored+=msWei(m); }
      /* Weighted average inputs, per-buyer capped like the
         contract: scored value counts only up to 10 GEN per
         buyer, with the earned share scaled in proportion when
         a result is only partly counted. */
      let amount=msWei(m);
      try{ amount=BigInt(m.originalAmountWei||m.amountWei); }catch(e){}
      const weightedBefore=dWeightedScoredByBuyer.get(buyer)||0n;
      const countedScored=amount<REPUTATION_CAP_WEI-weightedBefore
        ?amount
        :(REPUTATION_CAP_WEI>weightedBefore
          ?REPUTATION_CAP_WEI-weightedBefore:0n);
      if(countedScored>0n&&amount>0n){
        dWeightedScoredByBuyer.set(buyer,weightedBefore+countedScored);
        dWeightedScored+=countedScored;
        dWeightedEarned+=BigInt(split.sellerWei)*countedScored/amount;
      }
    }
  }
  const completed=num(pick(d,["completed_milestones","milestones_completed","completed","released_milestones"],dCompleted),dCompleted);
  /* Newer counters, each falling back to the history-derived value
     (then 0) when the deployment does not report it. */
  const recorded=num(pick(d,["recorded_count","recorded"],dRecorded),dRecorded);
  const successful=num(pick(d,["successful_count","successful"],dSuccessful),dSuccessful);
  const successfulBuyers=num(pick(d,["successful_distinct_buyers"],
    dSuccessfulBuyers.size),dSuccessfulBuyers.size);
  const successfulScoredWei=weiString(pick(d,
    ["successful_scored_amount_wei"],dSuccessfulScored.toString()));
  const cancelled=num(pick(d,["cancelled_count"],dOutcomes.cancelled),
    dOutcomes.cancelled);
  const disputes=num(pick(d,["disputed_deals","disputes","disputed"],dDisputed),dDisputed);
  /* Amount-weighted share is the headline score; the plain mean is
     only a fallback for deployments without the weighted field. */
  const weightedRaw=pick(d,["weighted_avg_seller_percent","weighted_average_seller_percent"],null);
  const avgRaw=pick(d,["avg_seller_percent","average_seller_percent","seller_percent_avg","average_percent"],null);
  const derivedWeighted=dWeightedScored>0n
    ?Number(dWeightedEarned*100n/dWeightedScored):null;
  const avg=recorded>0
    ?(weightedRaw!==null?num(weightedRaw)
      :(derivedWeighted!==null?derivedWeighted
        :(avgRaw!==null?num(avgRaw):null)))
    :null;
  const distinctBuyers=num(pick(d,["distinct_buyers","distinct_buyer_count"],dBuyers.size),dBuyers.size);
  const outcomes={};
  for(const k of ["accepted","judged","settlement","fallback","timeout",
      "abandoned","cancelled"])
    outcomes[k]=num(pick(d,[k+"_count"],dOutcomes[k]),dOutcomes[k]);
  const outcomeTotal=Object.values(outcomes).reduce((a,b)=>a+b,0);
  const earned=pick(d,["total_earned_wei","earned_wei","total_earned","earned"],null);
  const earnedWei=earned!==null?String(earned):dEarned.toString();
  const dealsCount=num(pick(d,["total_deals","deals","deal_count","deals_as_seller"],history.length),history.length);
  /* Written reviews: the on-chain feed when it answered
     (get_seller_reviews, interface 8), else derived from
     the history already read -- the same rows either way,
     newest first. The count tile prefers the contract's
     review_count, which covers the whole record. */
  const derivedReviews=buildSellerReviews(history,s.address);
  const reviewRows=Array.isArray(s.reviews)?s.reviews:derivedReviews.reviews;
  const reviewTotal=num(pick(d,["review_count"],
    s.reviewsTotal!==undefined?s.reviewsTotal:derivedReviews.total),
    derivedReviews.total);
  const active=num(pick(d,["active_deals"],dActive),dActive);
  const tiles=[
    {val:fmtCount(successful),lbl:t("sellerSuccessful")},
    {val:fmtCount(recorded),lbl:t("sellerRecorded")},
    {val:fmtCount(completed),lbl:t("sellerCompleted")},
    {val:fmtCount(cancelled),lbl:t("sellerCancelled")},
    {val:fmtCount(disputes),lbl:t("sellerDisputes")},
    {val:avg===null?"—":avg+"%",lbl:t("sellerAvgShare")},
    {val:fmtWei(earnedWei),lbl:t("sellerEarned"),suffix:" GEN"},
    {val:fmtWei(successfulScoredWei),lbl:t("sellerSuccessfulScored"),
     suffix:" GEN"},
    {val:fmtCount(successfulBuyers),lbl:t("sellerSuccessfulBuyers")},
    {val:fmtCount(distinctBuyers),lbl:t("sellerDistinctBuyers")},
    {val:fmtCount(dealsCount),lbl:t("sellerDeals")},
    {val:fmtCount(active),lbl:t("sellerActive")},
    {val:fmtCount(reviewTotal),lbl:t("sellerReviewCount")},
    {val:fmtCount(num(pick(d,["follower_count"],0),0)),
     lbl:t("sellerFollowers")},
  ];
  const hasRecord=dealsCount>0||recorded>0||completed>0||history.length>0;
  /* Buyer conduct summary for the same address (get_buyer_stats):
     null when the deployment predates the view, in which case
     the section does not render at all. All-zero counters still
     render -- a clean record is information, not an error. */
  const bd=s.buyerData&&typeof s.buyerData==="object"?s.buyerData:null;
  const buyerTiles=bd?[
    {val:fmtCount(num(pick(bd,["cancellation_count"],0),0)),
     lbl:t("buyerCancellations")},
    {val:fmtCount(num(pick(bd,["review_timeout_count"],0),0)),
     lbl:t("buyerReviewTimeouts")},
    {val:fmtCount(num(pick(bd,["dispute_initiated_count"],0),0)),
     lbl:t("buyerDisputesOpened")},
    {val:fmtCount(num(pick(bd,["dispute_lost_count"],0),0)),
     lbl:t("buyerDisputesLost")},
    {val:fmtCount(num(pick(bd,["dispute_withdrawn_count"],0),0)),
     lbl:t("buyerDisputesWithdrawn")},
  ]:null;
  /* Announce a one-line summary, never the whole profile. */
  setLiveText($("sellerLive"),hasRecord
    ?t("sellerLiveSummary",{successful,recorded,
        score:avg===null?"—":avg+"%"})
    :t("sellerLiveEmpty"));
  const isSelf=account&&sameAddr(account,s.address);
  const sellerAway=pick(d,["available"],true)===false
    &&num(pick(d,["unavailable_until"],0),0)>nowSec();
  const sellerAwayUntil=num(
    pick(d,["unavailable_until"],0),0);
  const sellerAwayNote=String(
    pick(d,["availability_note"],"")||"");
  /* Saved-seller bookmark (follow_seller, interface 10):
     the standing state comes from the caller's own
     following list read beside the profile; a deployment
     that predates it shows the button disabled with the
     reason, never a call that can only revert. */
  const followingPage=s.following&&typeof s.following==="object"
    ?s.following:null;
  const followingThis=isFollowingSeller(followingPage,s.address);
  const followUnavailable=featureAvailable(
    interfaceVersion,"sellerFollowing")===false;
  const followDisabled=followUnavailable||!account||writeBlocked();
  const followReason=followUnavailable
    ?capabilityReason("sellerFollowing",
      t(followingThis?"methodUnfollowSeller":"methodFollowSeller"))
    :(!account?t("errConnectFirst"):"");
  const myFollowing=isSelf?`<div class="seller-following">
      <h3>${esc(t("followingTitle"))}</h3>
      <p class="hist-note">${esc(t("followNote"))}</p>
      ${followingPage&&followingPage.following
        &&followingPage.following.length
        ?`<div class="review-list">${followingPage.following.map(row=>`
          <article class="review-card">
            <div class="meta">${addrBtn(row.seller)}
              <span class="mono" style="font-family:var(--mono);font-size:12.5px">${esc(row.seller)}</span></div>
            ${row.followed_at?`<div class="meta">${esc(t(
              "followingSince",{time:fmtTs(row.followed_at)}))}</div>`:""}
          </article>`).join("")}</div>`
        :`<p style="color:var(--muted)">${esc(t(s.followingError
          ?"followingFail":"followingEmpty"))}</p>`}
    </div>`:"";
  const sellerChanged=setSectionHtml(el,`
    <div class="meta" style="color:var(--muted);font-size:13.5px">${esc(t("sellerWord"))}
      <span class="mono" style="font-family:var(--mono);font-size:12.5px" title="${esc(s.address)}">${esc(s.address)}</span>
      <button type="button" class="copy-btn" data-copy-addr="${esc(s.address)}" aria-label="${esc(t("copyAddress"))}: ${esc(s.address)}">${esc(t("copy"))}</button></div>
    ${avg!==null&&hasRecord?`<div style="margin-top:16px"><b>${esc(t("sellerScore"))}: ${avg}%</b>
      <div class="score-bar" role="progressbar" aria-label="${esc(t("sellerScore"))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(Math.max(0,Math.min(100,avg)))}" aria-valuetext="${esc(String(avg))}%"><div class="fill" style="width:${Math.max(0,Math.min(100,avg))}%"></div></div></div>`:""}
    ${hasRecord
      ?`<div class="seller-tiles">${tiles.map(x=>`<div class="tile"><div class="num">${esc(x.val)}${x.suffix?`<small>${esc(x.suffix)}</small>`:""}</div><div class="lbl">${esc(x.lbl)}</div></div>`).join("")}</div>`
      :`<p style="color:var(--muted);margin-top:14px">${esc(t("sellerEmpty"))}</p>`}
    ${hasRecord&&outcomeTotal>0?`<div class="meta" style="margin-top:14px"><b>${esc(t("sellerOutcomes"))}:</b> ${
      ["accepted","judged","settlement","fallback","timeout",
       "abandoned","cancelled"]
        .map(k=>esc(t("outcome_"+k))+" "+outcomes[k]).join(" · ")}</div>`:""}
    ${buyerTiles?`<div style="margin-top:20px"><b>${esc(t("buyerConduct"))}</b>
      <p class="hist-note">${esc(t("buyerConductNote"))}</p>
      <div class="seller-tiles">${buyerTiles.map(x=>`<div class="tile"><div class="num">${esc(x.val)}</div><div class="lbl">${esc(x.lbl)}</div></div>`).join("")}</div></div>`:""}
    ${sellerAway?`<p class="capability-note" style="margin-top:14px">${esc(
      t("sellerAwayChip",{time:fmtTs(sellerAwayUntil)}))}${sellerAwayNote
      ?" · "+esc(t("sellerAwayNote",{note:sellerAwayNote})):""}</p>`:""}
    ${isSelf?"":`<div style="margin-top:20px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">
      <button type="button" class="btn btn-gold btn-sm" id="hireSellerBtn" ${sellerAway?"disabled":""}>${esc(t("sellerHire"))}</button>
      <button type="button" class="btn btn-ghost btn-sm" id="followSellerBtn" data-write
        aria-pressed="${followingThis?"true":"false"}"
        ${followDisabled?"disabled":""}
        ${followReason?`title="${esc(followReason)}"`:""}>${esc(t(
          followingThis?"unfollowSeller":"followSeller"))}</button>
      ${followReason?`<span class="capability-note">${esc(followReason)}</span>`:""}
    </div>
    <p class="hist-note">${esc(t("followNote"))}</p>`}
    ${myFollowing}
    <div class="seller-reviews">
      <h3>${esc(t("sellerReviews"))}</h3>
      <p class="hist-note">${esc(t("sellerReviewsNote"))}</p>
      ${reviewRows.length?`<div class="review-list">${reviewRows.slice(0,20).map(r=>{
        const outcomeLabel=r.outcome
          &&t("outcome_"+r.outcome)!=="outcome_"+r.outcome
          ?t("outcome_"+r.outcome):(r.outcome||"—");
        return `<article class="review-card">
          <div class="meta">${addrBtn(r.buyer)} · #${esc(String(r.deal_id))}
            ${esc(r.deal_title||"")}${r.milestone_title
              ?" · "+esc(r.milestone_title):""}</div>
          <div class="meta"><b>${esc(outcomeLabel)}</b> · ${
            esc(t("sellerGot",{p:r.overall_seller_percent||0}))} · ${
            fmtWei(r.original_amount_wei||"0")} GEN${
            r.review_at?" · "+esc(fmtTs(r.review_at)):""}</div>
          <div class="review-text">${esc(r.review_text||"")}</div>
          ${r.review_reply_text?`<div class="review-reply"><b>${
            esc(t("reviewReplyLabel"))}</b>${
            r.review_reply_at?" · "+esc(fmtTs(r.review_reply_at)):""}<br>${
            esc(r.review_reply_text)}</div>`:""}
        </article>`;}).join("")}</div>`
      :`<p style="color:var(--muted)">${esc(t(s.reviewsError
          ?"sellerReviewsFail":"sellerReviewsEmpty"))}</p>`}
    </div>
    <div class="seller-history">
      <h3>${esc(t("sellerHistory"))}</h3>
      <p class="hist-note">${esc(s.historyError?t("sellerHistoryFail")
        :t("sellerHistoryNote",{n:history.length})
          +((s.historyRawCount||0)>=50?" · "+t("shownLatestOnly",{n:50}):""))}</p>
      ${history.length?`<div class="hist-grid">${history.map(deal=>`<article class="deal" data-deal-id="${deal.id}">${dealCardHead(deal)}
        <div class="meta">${esc(t("buyerLabel"))} ${addrBtn(deal.buyer)}
          · ${esc(t("milestonesWord",{n:deal.milestones.length}))}</div>
        ${criteriaHtml(deal)}
        ${progressHtml(deal)}
        ${deal.milestones.filter(m=>m.verdict||m.state==="RELEASED"||m.state==="SETTLED").map(m=>
          `<div class="meta">${esc(t("verdictWord"))}${m.verdict?": "+esc(verdictLabel(m.verdict)):""}
           ${(m.partialReleasedWei&&m.partialReleasedWei!=="0"?m.overallSellerPercent:m.sellerPercent)!==null&&(m.partialReleasedWei&&m.partialReleasedWei!=="0"?m.overallSellerPercent:m.sellerPercent)!==undefined?" · "+esc(t("sellerGot",{p:(m.partialReleasedWei&&m.partialReleasedWei!=="0")?m.overallSellerPercent:m.sellerPercent})):""}</div>`).join("")}
        <div class="foot"><div class="card-actions">${shareBtn(deal)}${repeatBtn(deal)}${auditBtns(deal)}</div></div>
      </article>`).join("")}</div>`
      :s.historyError?"":`<p style="color:var(--muted)">${esc(t("sellerHistoryEmpty"))}</p>`}
    </div>`);
  const followBtn=sellerChanged?$("followSellerBtn"):null;
  if(followBtn) followBtn.addEventListener("click",()=>
    followSellerAction(s.address,followingThis));
  const hire=sellerChanged?$("hireSellerBtn"):null;
  if(hire) hire.addEventListener("click",()=>{
    setMode("seller");
    $("fSeller").value=s.address;
    validateCreate(false);
    goView("create");
    $("fTitle").focus({preventScroll:true});
  });
  markSharedCards();
}
let sellerSeq=0;
async function lookupSeller(addr){
  addr=String(addr||"").trim();
  $("sellerErr").textContent="";
  /* An invalid resubmit supersedes any in-flight lookup: without
     this the older read would land afterwards, overwrite the
     error, and leave the button disabled until it finished. */
  const supersede=()=>{ sellerSeq++;
    const b=$("sellerBtn"); setBusyDisabled(b,false);
    b.textContent=t("sellerLookup"); };
  if(isAddr(addr)&&checksumStatus(addr)==="invalid"){
    $("sellerErr").textContent=t("errSellerChecksum");
    $("sellerAddr").classList.add("invalid");
    $("sellerAddr").setAttribute("aria-invalid","true"); $("sellerAddr").focus();
    supersede(); return;
  }
  if(isAddr(addr)&&isZero(addr)){ $("sellerErr").textContent=t("errSellerZero");
    $("sellerAddr").classList.add("invalid");
    $("sellerAddr").setAttribute("aria-invalid","true"); $("sellerAddr").focus();
    supersede(); return; }
  if(!isAddr(addr)){ $("sellerErr").textContent=t("errAddress"); $("sellerAddr").classList.add("invalid");
    $("sellerAddr").setAttribute("aria-invalid","true"); $("sellerAddr").focus();
    supersede(); return; }
  $("sellerAddr").classList.remove("invalid"); $("sellerAddr").removeAttribute("aria-invalid");
  const seq=++sellerSeq;
  const btn=$("sellerBtn");
  setBusyDisabled(btn,true); btn.textContent=t("loading");
  cache.seller={address:addr,loading:true}; renderSeller();
  /* Totals and history are independent reads: one failing must not
     blank the other. Only both failing is a profile error. */
  const acctAtLookup=account;
  const [statsRes,histRes,reviewsRes,buyerRes,followingRes]=
    await Promise.allSettled([
    read("get_seller_stats",[addr]),
    read("get_deals_by_user",[addr,BigInt(50)]),
    /* Written reviews (get_seller_reviews, interface 8):
       skipped when the probed deployment is known to
       predate it -- the profile then derives the same rows
       from history. Unknown capability still tries, and a
       failed read falls back the same way. */
    featureAvailable(interfaceVersion,"sellerReviews")===false
      ?Promise.resolve(null)
      :read("get_seller_reviews",[addr,BigInt(0),BigInt(20)]),
    /* Buyer conduct counters for the same address, so a seller
       can judge who they are dealing with. Deployments that
       predate get_buyer_stats reject this read; the summary
       then simply does not render. */
    read("get_buyer_stats",[addr]),
    /* The caller's saved sellers (get_following, interface
       10), both pages of the 200 cap, so the Follow /
       Unfollow state and the own-profile list read from
       the standing list. Skipped without an account or on
       a deployment known to predate it. */
    !acctAtLookup
      ||featureAvailable(interfaceVersion,"sellerFollowing")===false
      ?Promise.resolve(null)
      :(async()=>{
        const first=await read("get_following",
          [acctAtLookup,BigInt(0),BigInt(100)]);
        const rows=first&&Array.isArray(first.following)
          ?[...first.following]:[];
        if(first&&num(first.total,0)>rows.length){
          const second=await read("get_following",
            [acctAtLookup,BigInt(rows.length),BigInt(100)]);
          if(second&&Array.isArray(second.following))
            rows.push(...second.following);
        }
        return first&&typeof first==="object"
          ?{...first,following:rows}:null;
      })(),
  ]);
  if(seq!==sellerSeq) return;   // a newer lookup superseded this one
  setBusyDisabled(btn,false); btn.textContent=t("sellerLookup");
  if(statsRes.status==="rejected"&&histRes.status==="rejected"){
    console.warn("get_seller_stats",statsRes.reason);
    cache.seller={address:addr,error:true};
  }else{
    if(statsRes.status==="rejected") console.warn("get_seller_stats",statsRes.reason);
    if(histRes.status==="rejected") console.warn("get_deals_by_user",histRes.reason);
    if(buyerRes.status==="rejected") console.warn("get_buyer_stats",buyerRes.reason);
    if(reviewsRes.status==="rejected") console.warn("get_seller_reviews",reviewsRes.reason);
    if(followingRes.status==="rejected") console.warn("get_following",followingRes.reason);
    const reviewsPage=reviewsRes.status==="fulfilled"
      &&reviewsRes.value&&typeof reviewsRes.value==="object"
      &&Array.isArray(reviewsRes.value.reviews)
      ?reviewsRes.value:null;
    cache.seller={
      address:addr,
      data:statsRes.status==="fulfilled"&&statsRes.value&&typeof statsRes.value==="object"?statsRes.value:{},
      history:histRes.status==="fulfilled"?normDeals(histRes.value):[],
      historyRawCount:histRes.status==="fulfilled"?asList(histRes.value).length:0,
      historyError:histRes.status==="rejected",
      buyerData:buyerRes.status==="fulfilled"&&buyerRes.value
        &&typeof buyerRes.value==="object"?buyerRes.value:null,
      reviews:reviewsPage?reviewsPage.reviews:null,
      reviewsTotal:reviewsPage?num(reviewsPage.total,0):undefined,
      reviewsError:reviewsRes.status==="rejected",
      following:followingRes.status==="fulfilled"
        &&followingRes.value&&typeof followingRes.value==="object"
        &&Array.isArray(followingRes.value.following)
        ?followingRes.value:null,
      followingError:followingRes.status==="rejected",
    };
  }
  renderSeller();
}
/* Follow / unfollow a seller (follow_seller /
   unfollow_seller, interface 10): a public bookmark for
   repeat hiring. No funds move; the dialog says so, and
   the profile re-reads afterwards so the button, the
   follower count and the own following list all show the
   standing state. */
async function followSellerAction(seller,currentlyFollowing){
  const method=currentlyFollowing
    ?"unfollow_seller":"follow_seller";
  if(featureAvailable(interfaceVersion,"sellerFollowing")===false){
    toast(capabilityReason("sellerFollowing",
      t(currentlyFollowing
        ?"methodUnfollowSeller":"methodFollowSeller")),true);
    return;
  }
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  setPending(true,t("pendingPreparingAction"),"preparing");
  try{
    if(!account&&!(await connect())) return;
    if(sameAddr(account,seller)) return;
    const ok=await openModal({
      title:t(currentlyFollowing
        ?"modalUnfollowTitle":"modalFollowTitle"),
      desc:t(currentlyFollowing
        ?"modalUnfollowDesc":"modalFollowDesc"),
      summary:[{k:t("sumSeller"),v:seller,cls:"mono"}],
      okText:t(currentlyFollowing
        ?"unfollowSeller":"followSeller")});
    if(!ok) return;
    const res=await send(method,[seller],0n,
      {quiet:true,expectedAccount:ok._account});
    showReceipt({
      titleKey:currentlyFollowing
        ?"receiptUnfollowed":"receiptFollowed",
      dealId:null,hash:res.hash,warn:!res.finalized,
      noteKey:!res.finalized?"receiptPendingFinal":null,
      rows:[{k:"sumSeller",v:seller}]});
    await lookupSeller(seller);
  }catch(e){
    if(e&&(e.broadcast||e.possiblyBroadcast)){
      reportActionError(e,null,method);
    }else{
      const raw=rawErrorText(e);
      const parts=new RegExp(method
        +"|unknown (method|function)|no such (method|function)"
        +"|method not found|function not found","i").test(raw)
        ?{key:"errOldDeployment",vars:{method}}
        :friendlyErrorParts(e,method);
      const msg=parts.key?t(parts.key,parts.vars):parts.text;
      toast(msg,true);
      showErrorBanner(msg,
        ()=>followSellerAction(seller,currentlyFollowing),
        "action",bannerOpts(parts));
    }
  }finally{
    endPreparingFeedback(); actionBusy=false;
    if(!pending) renderAllFromCache();
  }
}
/* Jump from any deal card to that address's profile. */
function goSeller(addr){
  if(!isAddr(addr)||isZero(addr)) return;
  $("sellerAddr").value=addr;
  goView("create");
  $("sellerAddr").focus({preventScroll:true});
  lookupSeller(addr);
}
$("sellerForm").addEventListener("submit",e=>{e.preventDefault();lookupSeller($("sellerAddr").value);});
$("sellerAddr").addEventListener("input",()=>{
  $("sellerErr").textContent=""; $("sellerAddr").classList.remove("invalid");
  $("sellerAddr").removeAttribute("aria-invalid");
});
$("sellerMine").addEventListener("click",async()=>{
  if(!account&&!(await connect())) return;
  $("sellerAddr").value=account; lookupSeller(account);
});

/* ================= create form ================= */
/* Contract bounds: delivery 1h-90d, review 24h-30d, listing 1h-90d. */
const WINDOWS=[[3600,"win1h"],[21600,"win6h"],[43200,"win12h"],[86400,"win1d"],
  [172800,"win2d"],[259200,"win3d"],[432000,"win5d"],[604800,"win7d"],
  [864000,"win10d"],[1209600,"win14d"],[1814400,"win21d"],[2592000,"win30d"],
  [3888000,"win45d"],[5184000,"win60d"],[7776000,"win90d"]];
const MIN_ESCROW_WEI=10000000000000000n; /* 0.01 GEN, contract floor */
const MIN_MILESTONE_WEI=1000000000000000n; /* 0.001 GEN per milestone */
/* A select only holds values it has options for, and a reused
   deal's terms need not be preset-shaped (a 36-hour delivery
   window, a floor of 2 completions at 75%): insert the exact
   value as its own option instead of snapping the terms to a
   neighbouring preset the buyer never agreed to. */
function ensureSelectValue(sel,value,label){
  if(!sel||value===undefined||value===null||value==="") return;
  const v=String(value);
  if(![...sel.options].some(o=>o.value===v)){
    const opt=document.createElement("option");
    opt.value=v; opt.textContent=label||v;
    sel.appendChild(opt);
  }
  sel.value=v;
}
function fillWindows(){
  const dSel=$("fDeliveryWindow"), rSel=$("fReviewWindow");
  const lSel=$("fListingWindow"), cSel=$("fMinCompleted"), wSel=$("fMinWeighted");
  const bSel=$("fMinDistinctBuyers");
  const dv=dSel.value||"604800", rv=rSel.value||"259200";
  const lv=lSel?lSel.value||"0":"0", cv=cSel?cSel.value||"0":"0", wv=wSel?wSel.value||"0":"0";
  const bv=bSel?bSel.value||"0":"0";
  dSel.innerHTML=WINDOWS.map(([v,k])=>`<option value="${v}">${esc(t(k))}</option>`).join("");
  rSel.innerHTML=WINDOWS.filter(([v])=>v>=86400&&v<=2592000).map(([v,k])=>`<option value="${v}">${esc(t(k))}</option>`).join("");
  ensureSelectValue(dSel,dv,windowText(Number(dv)));
  ensureSelectValue(rSel,rv,windowText(Number(rv)));
  if(lSel){
    lSel.innerHTML=`<option value="0">${esc(t("listingDefault"))}</option>`
      +WINDOWS.map(([v,k])=>`<option value="${v}">${esc(t(k))}</option>`).join("");
    ensureSelectValue(lSel,lv,windowText(Number(lv)));
  }
  if(cSel){
    cSel.innerHTML=`<option value="0">${esc(t("minCompletedAny"))}</option>`
      +[1,3,5,10,20,50].map(n=>
        `<option value="${n}">${esc(t("minCompletedOption",{n}))}</option>`).join("");
    ensureSelectValue(cSel,cv,t("minCompletedOption",{n:cv}));
  }
  if(wSel){
    wSel.innerHTML=`<option value="0">${esc(t("minScoreAny"))}</option>`
      +[25,50,60,70,80,90].map(n=>
        `<option value="${n}">${esc(t("minScoreOption",{n}))}</option>`).join("");
    ensureSelectValue(wSel,wv,t("minScoreOption",{n:wv}));
  }
  if(bSel){
    bSel.innerHTML=`<option value="0">${esc(t("minCompletedAny"))}</option>`
      +[1,2,3,5,10,20,50].map(n=>
        `<option value="${n}">${esc(t("minDistinctBuyersOption",{n}))}</option>`).join("");
    ensureSelectValue(bSel,bv,t("minDistinctBuyersOption",{n:bv}));
  }
}
function setMode(next){
  mode=next;
  $("modeSeller").classList.toggle("on",mode==="seller");
  $("modeSeller").setAttribute("aria-pressed",mode==="seller");
  $("modeOpen").classList.toggle("on",mode==="open");
  $("modeOpen").setAttribute("aria-pressed",mode==="open");
  $("sellerField").hidden=mode!=="seller";
  /* Listing validity and the rating floor only exist on open
     listings; a named seller is chosen by the buyer directly. */
  for(const id of ["fListingWindow","fMinCompleted","fMinWeighted",
      "fMinDistinctBuyers","fMinSuccessfulAmount","fBudgetMin"]){
    const el=$(id); if(el) el.disabled=mode!=="open";
  }
  /* Hide them outright in seller mode: greyed-out open-only fields
     still read as part of the form the buyer must complete. */
  for(const id of ["listingWindowField","minCompletedField",
      "minWeightedField","minDistinctBuyersField","minSuccessfulAmountField",
      "budgetMinField"]){
    const el=$(id); if(el) el.hidden=mode!=="open";
  }
  validateCreate(false);
  scheduleSellerInline();
}
function setPayMode(next){
  payMode=next;
  $("paySingle").classList.toggle("on",payMode==="single");
  $("paySingle").setAttribute("aria-pressed",payMode==="single");
  $("payMilestones").classList.toggle("on",payMode==="milestones");
  $("payMilestones").setAttribute("aria-pressed",payMode==="milestones");
  $("milestoneBox").hidden=payMode!=="milestones";
  if(payMode==="milestones"&&!document.querySelector(".ms-editor")){ addMilestoneRow(); addMilestoneRow(); }
  updateMilestoneSum(); validateCreate(false);
}
/* Segmented groups (hiring mode, payment structure, language)
   are one choice, so they take the radio-group keys: arrows
   move and select, Home/End jump to the ends, wrapping around
   -- Tab alone used to be the only way across. */
function segmentedKeys(e){
  if(imeComposing(e)||e.ctrlKey||e.metaKey||e.altKey) return;
  const keys=["ArrowRight","ArrowDown","ArrowLeft","ArrowUp","Home","End"];
  if(!keys.includes(e.key)) return;
  const btns=[...e.currentTarget.querySelectorAll("button")]
    .filter(b=>!b.disabled);
  const cur=btns.indexOf(document.activeElement);
  if(cur<0||!btns.length) return;
  e.preventDefault();
  const next=e.key==="Home"?0:e.key==="End"?btns.length-1
    :(cur+((e.key==="ArrowRight"||e.key==="ArrowDown")?1:-1)
      +btns.length)%btns.length;
  btns[next].focus();
  btns[next].click();
}
document.querySelectorAll(".segmented,.lang-switch").forEach(group=>
  group.addEventListener("keydown",segmentedKeys));
$("modeSeller").addEventListener("click",()=>setMode("seller"));
$("modeOpen").addEventListener("click",()=>setMode("open"));
$("paySingle").addEventListener("click",()=>setPayMode("single"));
$("payMilestones").addEventListener("click",()=>setPayMode("milestones"));

function collectMilestones(){
  return [...document.querySelectorAll(".ms-editor")].map(row=>({
    title:row.querySelector(".ms-title").value.trim(),
    criteria:row.querySelector(".ms-criteria").value.trim(),
    amount:row.querySelector(".ms-amount").value.trim(),
  }));
}
function renderMilestoneEditor(rows){
  const list=$("msEditorList");
  list.innerHTML=rows.map((r,i)=>`<div class="ms-editor">
    <div class="ms-head"><b>${esc(t("milestoneN",{n:i+1}))}</b>
      <button type="button" class="btn-text btn-danger-text ms-remove" aria-label="${esc(t("removeMilestoneN",{n:i+1}))}" ${rows.length<=1?"disabled":""}>${esc(t("removeMilestone"))}</button></div>
    <div class="field"><label for="msTitle${i}"><b>${esc(t("msTitle"))}</b><span class="count ms-count">${charCount(r.title)} / 200</span></label>
      <input class="ms-title" id="msTitle${i}" maxlength="400" value="${esc(r.title)}" placeholder="${esc(t("msTitlePh"))}" autocomplete="off" aria-required="true" aria-describedby="msTitleErr${i}">
      <span class="hint err ms-title-err" id="msTitleErr${i}" hidden></span></div>
    <div class="field"><label for="msCriteria${i}"><b>${esc(t("msCriteria"))}</b><span class="count ms-count">${charCount(r.criteria)} / 2000</span></label>
      <textarea class="ms-criteria" id="msCriteria${i}" maxlength="4000" placeholder="${esc(t("msCriteriaPh"))}" aria-required="true" aria-describedby="msCriteriaErr${i}">${esc(r.criteria)}</textarea>
      <span class="hint err ms-criteria-err" id="msCriteriaErr${i}" hidden></span></div>
    <div class="field" style="margin-bottom:4px"><label for="msAmount${i}"><b>${esc(t("msAmount"))}</b></label>
      <input class="ms-amount" id="msAmount${i}" inputmode="decimal" value="${esc(r.amount)}" autocomplete="off" aria-required="true" aria-describedby="msAmountHint${i} msAmountErr${i}">
      <span class="hint" id="msAmountHint${i}">${esc(t("msAmountHint"))}</span>
      <span class="hint err ms-amount-err" id="msAmountErr${i}" hidden></span></div>
  </div>`).join("");
  list.querySelectorAll(".ms-editor").forEach((row,i)=>{
    row.querySelector(".ms-remove").addEventListener("click",()=>{
      const rowsNow=collectMilestones(); rowsNow.splice(i,1);
      renderMilestoneEditor(rowsNow); updateMilestoneSum(); validateCreate(false);
      const next=document.querySelectorAll(".ms-title")[Math.min(i,rowsNow.length-1)];
      if(next) next.focus(); else $("addMilestone").focus();
    });
    row.querySelectorAll("input,textarea").forEach(el=>el.addEventListener("input",()=>{
      el.classList.remove("invalid"); el.removeAttribute("aria-invalid");
      const counts=row.querySelectorAll(".ms-count");
      counts[0].textContent=`${charCount(row.querySelector(".ms-title").value)} / 200`;
      counts[1].textContent=`${charCount(row.querySelector(".ms-criteria").value)} / 2000`;
      updateMilestoneSum(); validateCreate(false);
    }));
  });
  setBusyDisabled($("addMilestone"),rows.length>=10);
  /* A disabled Add at the cap explains itself instead of
     reading as broken: the note shows and names the button. */
  const capNote=$("msCapNote");
  if(capNote){
    capNote.hidden=rows.length<10;
    if(rows.length>=10) $("addMilestone")
      .setAttribute("aria-describedby","msCapNote");
    else $("addMilestone").removeAttribute("aria-describedby");
  }
}
function addMilestoneRow(){
  const rows=collectMilestones();
  if(rows.length>=10) return;
  rows.push({title:"",criteria:"",amount:""});
  renderMilestoneEditor(rows); updateMilestoneSum();
}
$("addMilestone").addEventListener("click",()=>{
  addMilestoneRow(); validateCreate(false);
  const titles=document.querySelectorAll(".ms-title");
  if(titles.length) titles[titles.length-1].focus();
});
function milestoneSumWei(){
  let sum=0n,ok=true;
  for(const r of collectMilestones()){
    const w=parseGen(r.amount);
    if(w===null){ if(r.amount) ok=false; }
    else sum+=w;
  }
  return {sum,ok};
}
function updateMilestoneSum(){
  if(payMode!=="milestones") return;
  const {sum}=milestoneSumWei();
  const total=parseGen($("fAmount").value);
  $("msSum").textContent=fmtWei(sum.toString())+" GEN";
  const state=$("msSumState");
  const belowMin=collectMilestones().some(r=>{
    const w=parseGen(r.amount); return w!==null&&w<MIN_MILESTONE_WEI; });
  if(belowMin){ state.textContent=t("errMsMin"); state.className="bad"; }
  else if(total!==null&&sum===total){ state.textContent=t("msSumOk"); state.className="ok"; }
  else{ state.textContent=t("msSumBad"); state.className="bad"; }
}
$("splitEven").addEventListener("click",()=>{
  const total=parseGen($("fAmount").value);
  const rows=collectMilestones();
  if(total===null||!rows.length){ toast(t("errAmount"),true); return; }
  const each=total/BigInt(rows.length);
  rows.forEach((r,i)=>{ r.amount=weiToInput(i===rows.length-1?total-each*BigInt(rows.length-1):each); });
  renderMilestoneEditor(rows); updateMilestoneSum(); validateCreate(false);
});
$("useSum").addEventListener("click",()=>{
  const {sum}=milestoneSumWei();
  if(sum<=0n){ toast(t("errMsFields"),true); return; }
  $("fAmount").value=weiToInput(sum);
  updateMilestoneSum(); validateCreate(false);
});

/* Create-form draft: a half-written job survives a reload, like the
   webhook draft. Local only; cleared after a successful create. */
const CREATE_DRAFT_KEY="agent-escrow-create-draft";
let draftReady=false;
function createDraftData(){
  return {mode,payMode,seller:$("fSeller").value,title:$("fTitle").value,
    criteria:$("fCriteria").value,amount:$("fAmount").value,
    deliveryWindow:$("fDeliveryWindow").value,reviewWindow:$("fReviewWindow").value,
    listingWindow:$("fListingWindow")?$("fListingWindow").value:"0",
    minCompleted:$("fMinCompleted")?$("fMinCompleted").value:"0",
    minWeighted:$("fMinWeighted")?$("fMinWeighted").value:"0",
    minDistinctBuyers:$("fMinDistinctBuyers")?$("fMinDistinctBuyers").value:"0",
    minSuccessfulAmount:$("fMinSuccessfulAmount")?$("fMinSuccessfulAmount").value:"",
    budgetMin:$("fBudgetMin")?$("fBudgetMin").value:"",
    milestones:collectMilestones()};
}
function draftMeaningful(d){
  if((d.seller||"").trim()||(d.title||"").trim()
      ||(d.criteria||"").trim()
      ||(d.milestones||[]).some(r=>r&&(r.title||r.criteria||r.amount)))
    return true;
  const amount=String(d.amount||"").trim();
  return d.payMode==="milestones"
    ||(amount!==""&&parseGen(amount)!==1000000000000000000n)
    ||(d.deliveryWindow&&d.deliveryWindow!=="604800")
    ||(d.reviewWindow&&d.reviewWindow!=="259200")
    ||(d.listingWindow&&d.listingWindow!=="0")
    ||(d.minCompleted&&d.minCompleted!=="0")
    ||(d.minWeighted&&d.minWeighted!=="0")
    ||(d.minDistinctBuyers&&d.minDistinctBuyers!=="0")
    ||!!String(d.minSuccessfulAmount||"").trim()
    ||!!String(d.budgetMin||"").trim();
}
/* Draft note state, kept as a kind + timestamp so a language switch
   re-renders it instead of leaving the old language on screen. */
let draftNoteState=null;   // {kind:"saved"|"restored"|"discarded"|"invalid", at:ms|null}
let draftSavedAtMs=null, lastDraftBody=null;
function renderDraftNote(){
  const note=$("draftNote"), btn=$("draftDiscard");
  if(btn) btn.hidden=!(draftNoteState
    &&(draftNoteState.kind==="saved"||draftNoteState.kind==="restored"));
  if(!note) return;
  if(!draftNoteState){ note.textContent="";
    const live=$("draftLive"); if(live) live.textContent=""; return; }
  const time=draftNoteState.at?fmtTs(draftNoteState.at/1000):null;
  const text=draftNoteState.kind==="saved"
      ?(time?t("draftSavedAt",{time}):t("draftSaved"))
    :draftNoteState.kind==="restored"
      ?(time?t("draftRestoredAt",{time}):t("draftRestored"))
    :draftNoteState.kind==="invalid"?t("draftInvalidDiscarded")
    :t("draftDiscarded");
  if(note.textContent!==text) note.textContent=text;
  /* Only a summary is announced; the saved-at time stays visual. */
  const live=$("draftLive");
  if(live) setLiveText(live,draftNoteState.kind==="saved"
    ?t("draftLiveSaved"):text);
}
function saveCreateDraft(){
  if(!draftReady) return;
  const d=createDraftData();
  try{
    if(draftMeaningful(d)){
      const body=JSON.stringify(d);
      /* Re-validating unchanged content (language switch, refresh)
         must not move the saved-at time or rewrite storage. */
      if(body!==lastDraftBody){
        draftSavedAtMs=Date.now();
        localStorage.setItem(CREATE_DRAFT_KEY,
          JSON.stringify({...d,savedAt:draftSavedAtMs}));
        lastDraftBody=body;
      }
      if(!draftNoteState||draftNoteState.kind!=="saved"
          ||draftNoteState.at!==draftSavedAtMs){
        draftNoteState={kind:"saved",at:draftSavedAtMs};
        renderDraftNote();
      }
    }else{
      localStorage.removeItem(CREATE_DRAFT_KEY);
      lastDraftBody=null; draftSavedAtMs=null;
      if(draftNoteState&&(draftNoteState.kind==="saved"
          ||draftNoteState.kind==="restored")){
        draftNoteState=null; renderDraftNote();
      }
    }
  }catch(e){}
}
function clearCreateDraft(){
  try{ localStorage.removeItem(CREATE_DRAFT_KEY); }catch(e){}
  lastDraftBody=null; draftSavedAtMs=null; draftNoteState=null;
  renderDraftNote();
}
/* Schema-check a stored draft before anything touches the form.
   localStorage is user-editable and survives across versions, so a
   corrupt or hostile value (milestones as a string, a thousand
   rows, numbers where strings belong) must be discarded, never
   fed to the editor — that used to throw during init and take the
   whole page down. Missing fields are fine (older drafts predate
   some of them); present-but-wrong fields fail the whole draft.
   Returns a sanitized draft, or null to discard. */
function validateCreateDraft(raw){
  if(!raw||typeof raw!=="object"||Array.isArray(raw)) return null;
  const str=(v,max)=>v===undefined?""
    :(typeof v==="string"&&charCount(v)<=max?v:null);
  const pick=(v,allowed,fallback)=>v===undefined?fallback
    :(typeof v==="string"&&allowed.includes(v)?v:null);
  /* Windows and floors may carry a reused deal's exact
     non-preset values (see ensureSelectValue), so a draft
     accepts any integer inside the contract bounds, not
     only the preset spellings. */
  const bounded=(v,min,max,fallback)=>v===undefined?fallback
    :(typeof v==="string"&&/^\d+$/.test(v)
      &&Number(v)>=min&&Number(v)<=max?v:null);
  const d={
    mode:pick(raw.mode,["seller","open"],"open"),
    payMode:pick(raw.payMode,["single","milestones"],"single"),
    seller:str(raw.seller,128),
    title:str(raw.title,400),
    criteria:str(raw.criteria,4000),
    amount:str(raw.amount,64),
    deliveryWindow:bounded(raw.deliveryWindow,3600,7776000,""),
    reviewWindow:bounded(raw.reviewWindow,86400,2592000,""),
    listingWindow:raw.listingWindow==="0"?"0"
      :bounded(raw.listingWindow,3600,7776000,"0"),
    minCompleted:bounded(raw.minCompleted,0,10000,"0"),
    minWeighted:bounded(raw.minWeighted,0,100,"0"),
    minDistinctBuyers:bounded(raw.minDistinctBuyers,0,10000,"0"),
    minSuccessfulAmount:str(raw.minSuccessfulAmount,64),
    budgetMin:str(raw.budgetMin,64),
    milestones:[],
    savedAt:null,
  };
  if([d.mode,d.payMode,d.seller,d.title,d.criteria,d.amount,
      d.deliveryWindow,d.reviewWindow,d.listingWindow,d.minCompleted,
      d.minWeighted,d.minDistinctBuyers,d.minSuccessfulAmount,
      d.budgetMin]
      .some(v=>v===null)) return null;
  if(raw.savedAt!==undefined){
    if(typeof raw.savedAt!=="number"||!Number.isFinite(raw.savedAt)
        ||raw.savedAt<=0||raw.savedAt>Date.now()+300000) return null;
    d.savedAt=raw.savedAt;
  }
  if(raw.milestones!==undefined){
    if(!Array.isArray(raw.milestones)||raw.milestones.length>10) return null;
    for(const r of raw.milestones){
      if(!r||typeof r!=="object"||Array.isArray(r)) return null;
      const row={title:str(r.title,400),criteria:str(r.criteria,4000),
        amount:str(r.amount,64)};
      if(Object.values(row).some(v=>v===null)) return null;
      d.milestones.push(row);
    }
  }
  return d;
}
function discardCreateDraft(){
  /* Reset the form as well as storage: clearing storage alone
     would re-save the still-filled form on the next keystroke.
     Saving is suspended while resetting so the half-cleared form
     is never written back as a fresh draft. */
  draftReady=false;
  try{
    $("fSeller").value=""; $("fTitle").value=""; $("fCriteria").value="";
    $("fAmount").value="1";
    $("fDeliveryWindow").value="604800"; $("fReviewWindow").value="259200";
    if($("fListingWindow")) $("fListingWindow").value="0";
    if($("fMinCompleted")) $("fMinCompleted").value="0";
    if($("fMinWeighted")) $("fMinWeighted").value="0";
    if($("fMinDistinctBuyers")) $("fMinDistinctBuyers").value="0";
    if($("fMinSuccessfulAmount")) $("fMinSuccessfulAmount").value="";
    if($("fBudgetMin")) $("fBudgetMin").value="";
    renderMilestoneEditor([]);
    setPayMode("single"); setMode("open");
    $("titleCount").textContent="0 / 200";
    $("criteriaCount").textContent="0 / 2000";
    scheduleSellerInline();
  }finally{
    try{ localStorage.removeItem(CREATE_DRAFT_KEY); }catch(e){}
    lastDraftBody=null; draftSavedAtMs=null;
    draftReady=true;
    draftNoteState={kind:"discarded",at:null};
    renderDraftNote();
  }
}
function restoreCreateDraft(){
  /* Any failure here discards the draft and lets init continue:
     a bad draft must never stop the page from starting. */
  try{
    const stored=localStorage.getItem(CREATE_DRAFT_KEY);
    if(stored===null){ draftReady=true; return; }
    /* A real draft is well under this; anything bigger is not one. */
    const d=stored.length>100000?null:validateCreateDraft(JSON.parse(stored));
    if(!d||!draftMeaningful(d)){
      try{ localStorage.removeItem(CREATE_DRAFT_KEY); }catch(e){}
      draftReady=true;
      if(!d){ draftNoteState={kind:"invalid",at:null}; renderDraftNote(); }
      return;
    }
    draftReady=false;   // restoring must not re-save / move savedAt
    $("fSeller").value=d.seller; $("fTitle").value=d.title;
    $("fCriteria").value=d.criteria;
    if(d.amount) $("fAmount").value=d.amount;
    if(d.deliveryWindow) ensureSelectValue($("fDeliveryWindow"),
      d.deliveryWindow,windowText(Number(d.deliveryWindow)));
    if(d.reviewWindow) ensureSelectValue($("fReviewWindow"),
      d.reviewWindow,windowText(Number(d.reviewWindow)));
    if($("fListingWindow")) ensureSelectValue($("fListingWindow"),
      d.listingWindow,windowText(Number(d.listingWindow)));
    if($("fMinCompleted")) ensureSelectValue($("fMinCompleted"),
      d.minCompleted,t("minCompletedOption",{n:d.minCompleted}));
    if($("fMinWeighted")) ensureSelectValue($("fMinWeighted"),
      d.minWeighted,t("minScoreOption",{n:d.minWeighted}));
    if($("fMinDistinctBuyers"))
      ensureSelectValue($("fMinDistinctBuyers"),d.minDistinctBuyers,
        t("minDistinctBuyersOption",{n:d.minDistinctBuyers}));
    if($("fMinSuccessfulAmount"))
      $("fMinSuccessfulAmount").value=d.minSuccessfulAmount;
    if($("fBudgetMin")) $("fBudgetMin").value=d.budgetMin;
    $("titleCount").textContent=`${charCount($("fTitle").value)} / 200`;
    $("criteriaCount").textContent=`${charCount($("fCriteria").value)} / 2000`;
    if(d.milestones.length) renderMilestoneEditor(d.milestones);
    setMode(d.mode);
    setPayMode(d.payMode);
    draftSavedAtMs=d.savedAt;
    lastDraftBody=JSON.stringify(createDraftData());
    draftReady=true;
    draftNoteState={kind:"restored",at:d.savedAt};
    renderDraftNote();
  }catch(e){
    console.warn("create draft discarded",e);
    try{ localStorage.removeItem(CREATE_DRAFT_KEY); }catch(_){}
    lastDraftBody=null; draftSavedAtMs=null; draftReady=true;
    draftNoteState={kind:"invalid",at:null};
    renderDraftNote();
  }
}
const draftDiscardBtn=$("draftDiscard");
if(draftDiscardBtn) draftDiscardBtn.addEventListener("click",discardCreateDraft);
/* Repeat deal / re-post: fill the create form from a deal's
   reusable terms (buildDealTemplate + templateFormValues in
   helpers). Filling is all it does -- no wallet, no signing;
   the buyer reviews and edits, then locks funds through the
   ordinary create flow. A meaningful draft already in the
   form is only replaced after confirmation, exactly like
   the criteria template. */
function findLoadedDeal(id){
  const lists=[cache.mine,cache.board,cache.settled,
    cache.seller&&cache.seller.history];
  for(const list of lists){
    const hit=(list||[]).find(d=>d.id===id);
    if(hit) return hit;
  }
  if(cache.shared&&cache.shared.deal&&cache.shared.deal.id===id)
    return cache.shared.deal;
  return null;
}
async function applyDealTemplate(id){
  if(busy()){ toast(t("errActionBusy"),true); return; }
  const deal=findLoadedDeal(id);
  if(!deal){ toast(t("templateNotFound"),true); return; }
  if(draftMeaningful(createDraftData())){
    const ok=await openModal({title:t("templateConfirmTitle"),
      signer:false,irreversible:true,desc:t("templateConfirm"),
      okText:t("confirm")});
    if(!ok) return;
  }
  const values=templateFormValues(buildDealTemplate(deal),account);
  $("fSeller").value=values.seller;
  $("fTitle").value=values.title;
  $("fCriteria").value=values.criteria;
  $("fAmount").value=values.amount;
  $("titleCount").textContent=`${charCount(values.title)} / 200`;
  $("criteriaCount").textContent=
    `${charCount(values.criteria)} / 2000`;
  for(const el of [$("fSeller"),$("fTitle"),$("fCriteria"),
      $("fAmount"),$("fMinSuccessfulAmount")]){
    if(el){ el.classList.remove("invalid");
      el.removeAttribute("aria-invalid"); }
  }
  ensureSelectValue($("fDeliveryWindow"),values.deliveryWindow,
    windowText(Number(values.deliveryWindow)));
  ensureSelectValue($("fReviewWindow"),values.reviewWindow,
    windowText(Number(values.reviewWindow)));
  ensureSelectValue($("fListingWindow"),values.listingWindow,
    windowText(Number(values.listingWindow)));
  ensureSelectValue($("fMinCompleted"),values.minCompleted,
    t("minCompletedOption",{n:values.minCompleted}));
  ensureSelectValue($("fMinWeighted"),values.minWeighted,
    t("minScoreOption",{n:values.minWeighted}));
  ensureSelectValue($("fMinDistinctBuyers"),
    values.minDistinctBuyers,
    t("minDistinctBuyersOption",{n:values.minDistinctBuyers}));
  if($("fMinSuccessfulAmount"))
    $("fMinSuccessfulAmount").value=values.minSuccessfulAmount;
  if($("fBudgetMin")) $("fBudgetMin").value=values.budgetMin||"";
  renderMilestoneEditor(
    values.payMode==="milestones"?values.milestones:[]);
  setMode(values.mode);
  setPayMode(values.payMode);
  validateCreate(false);
  document.getElementById("create")
    .scrollIntoView({behavior:scrollBehavior()});
  $("fTitle").focus({preventScroll:true});
  toast(t("templateApplied",{id})
    +(values.selfSeller?" "+t("templateSelfSeller"):""));
}
function renderCreateSummary(){
  const el=$("createSummary"); if(!el) return;
  const total=parseGen($("fAmount").value);
  const amount=total!==null?fmtWei(total.toString())+" GEN":"—";
  const rows=payMode==="milestones"?collectMilestones().length:1;
  const row=(k,v,cls="")=>`<div class="srow"><span class="k">${esc(k)}</span><span class="v ${cls}">${esc(v)}</span></div>`;
  const feeWei=cachedFeeWei();
  if(total!==null) refreshFeeEstimate();
  const feeLabel=feeWei!==null?fmtWei(feeWei.toString())+" GEN"
    :t(feeEstimateInFlight||!feeEstimateCache.attemptAt
      ?"feeEstimating":"feeEstimateUnknown");
  setSectionHtml(el,`<h4>${esc(t("summaryTitle"))}</h4>`
    +row(t("sumYouLock"),amount,"big")
    +(total!==null
      ?row(t("sumNetworkFee"),feeLabel)
       +row(t("sumTotalDebit"),feeWei!==null?fmtWei((total+feeWei).toString())+" GEN":feeLabel,"big")
      :"")
    +row(t("sumSellerGets"),amount)
    +row(t("sumMode"),mode==="seller"?t("modeSellerShort"):t("modeOpenShort"))
    +row(t("sumMilestones"),String(rows))
    +row(t("sumDeliveryWindow"),t("windowFromAccept",
      {d:windowText(Number($("fDeliveryWindow").value)),
       time:fmtTs(nowSec()+Number($("fDeliveryWindow").value))}))
    +row(t("sumReviewWindow"),t("windowFromDelivery",
      {d:windowText(Number($("fReviewWindow").value))}))
    +(mode==="open"
      ?row(t("sumListingWindow"),listingWindowValue()
          ?t("listingWindowFromNow",{d:windowText(listingWindowValue()),
             time:fmtTs(nowSec()+listingWindowValue())})
          :t("listingDefault"))
       +(minCompletedValue()?row(t("sumMinCompleted"),String(minCompletedValue())):"")
       +(minWeightedValue()?row(t("sumMinWeighted"),minWeightedValue()+"%"):"")
       +(minDistinctBuyersValue()
          ?row(t("sumMinDistinctBuyers"),String(minDistinctBuyersValue())):"")
       +((minSuccessfulAmountWeiValue()||0n)>0n
          ?row(t("sumMinSuccessfulAmount"),
               fmtWei(minSuccessfulAmountWeiValue().toString())+" GEN"):"")
       +((budgetMinWeiValue()||0n)>0n
          ?row(t("budgetMinLabel"),
               fmtWei(budgetMinWeiValue().toString())+" GEN"):"")
      :row(t("sumAcceptWindow"),windowText(259200))));
}
const listingWindowValue=()=>Number(($("fListingWindow")||{}).value||0);
const minCompletedValue=()=>Number(($("fMinCompleted")||{}).value||0);
const minWeightedValue=()=>Number(($("fMinWeighted")||{}).value||0);
const minDistinctBuyersValue=()=>Number(($("fMinDistinctBuyers")||{}).value||0);
/* Wei behind the successful-value floor, 0n for empty/zero, or null
   when the typed amount does not parse — validateCreate rejects it. */
const minSuccessfulAmountWeiValue=()=>
  parseGenOrZero(($("fMinSuccessfulAmount")||{}).value||"");
/* Budget-range bottom for an open listing: 0n when the field
   is empty (fixed price), null when it does not parse. */
const budgetMinWeiValue=()=>
  parseGenOrZero(($("fBudgetMin")||{}).value||"");
function createFloor(){
  return {minCompleted:minCompletedValue(),
    minWeightedAvg:minWeightedValue(),
    minDistinctBuyers:minDistinctBuyersValue(),
    minSuccessfulScoredAmountWei:
      (minSuccessfulAmountWeiValue()||0n).toString()};
}
$("criteriaTemplate").addEventListener("click",async()=>{
  if(busy()){ toast(t("errActionBusy"),true); return; }
  const box=$("fCriteria");
  if(box.value.trim()&&box.value!==t("criteriaTemplate")){
    const ok=await openModal({title:t("criteriaTemplateBtn"),signer:false,
      irreversible:true,
      desc:t("criteriaTemplateConfirm"),okText:t("confirm")});
    if(!ok) return;
  }
  box.value=t("criteriaTemplate");
  box.classList.remove("invalid"); box.removeAttribute("aria-invalid");
  $("criteriaCount").textContent=`${charCount(box.value)} / 2000`;
  validateCreate(false); box.focus();
});
["fDeliveryWindow","fReviewWindow","fListingWindow","fMinCompleted",
 "fMinWeighted","fMinDistinctBuyers"]
  .forEach(id=>{ const el=$(id); if(el) el.addEventListener("change",()=>validateCreate(false)); });
const budgetMinEl=$("fBudgetMin");
if(budgetMinEl){
  budgetMinEl.addEventListener("input",()=>{
    budgetMinEl.classList.remove("invalid");
    budgetMinEl.removeAttribute("aria-invalid");
    validateCreate(false);
  });
  budgetMinEl.addEventListener("blur",()=>{
    const wei=budgetMinWeiValue();
    if(wei!==null) budgetMinEl.value=wei>0n?weiToInput(wei):"";
    validateCreate(false);
  });
}
const minAmtEl=$("fMinSuccessfulAmount");
if(minAmtEl){
  minAmtEl.addEventListener("input",()=>{
    minAmtEl.classList.remove("invalid");
    minAmtEl.removeAttribute("aria-invalid");
    validateCreate(false);
  });
  /* Show the exact parsed floor back, like the total amount field. */
  minAmtEl.addEventListener("blur",()=>{
    const wei=minSuccessfulAmountWeiValue();
    if(wei!==null) minAmtEl.value=wei>0n?weiToInput(wei):"";
    validateCreate(false);
  });
}

function renderBalanceHints(){
  const balEl=$("amountBal"), side=$("sideBalance");
  if(!balEl) return;
  if(account&&balanceWei!==null){
    balEl.textContent=`${t("balanceLabel")}: ${fmtWei(balanceWei)} GEN`;
    side.innerHTML=`${esc(t("balanceLabel"))}: <b>${fmtWei(balanceWei)} GEN</b> · ${esc(short(account))}`;
  }else if(account){
    balEl.textContent=t("balanceUnknown");
    side.textContent=t("balanceUnknown");
  }else{
    balEl.textContent="";
    side.innerHTML=`<a href="${FAUCET}" target="_blank" rel="noopener">${esc(t("footFaucet"))}${extLinkNote()}</a>`;
  }
  updateAmountHint();
}
/* Price guidance (interface 19): the typical
   successfully completed price beside the amount box.
   The contract view answers in one read where it
   carries the interface-23 per-seller-capped
   successful-completion sample; below that the
   identical guidance derives from the newest deal
   pages (their
   deals carry no tags, so a tag sample reads empty
   there and the whole board still answers). It only
   ever fills the amount box on the buyer's click --
   nothing is sent. */
let priceGuidanceView=null, priceGuidanceSeq=0,
    priceGuidanceBusy=false;
function renderPriceGuidance(){
  const el=$("priceGuidanceResult"); if(!el) return;
  const btn=$("priceGuidanceCheck");
  if(btn) btn.disabled=priceGuidanceBusy;
  if(priceGuidanceBusy){
    el.textContent=t("priceGuidanceLoading"); return;
  }
  const view=priceGuidanceView;
  if(!view){ el.textContent=""; return; }
  if(view.error){ el.textContent=t(view.error); return; }
  const scope=view.tag
    ?t("priceGuidanceScopeTag",{tag:view.tag}):"";
  if(!view.enough_data){
    el.textContent=t("priceGuidanceThin",{scope,
      sample:view.sample_count,buyers:view.distinct_buyers});
    return;
  }
  const amount=fmtWei(view.suggested_amount_wei);
  el.innerHTML=`${esc(t("priceGuidanceSuggested",{scope,amount,
    min:fmtWei(view.suggested_min_wei),
    max:fmtWei(view.suggested_max_wei),
    sample:view.sample_count,buyers:view.distinct_buyers}))}`
    +`<button type="button" class="btn btn-ghost btn-sm price-guidance-use" data-price-guidance-use="${esc(view.suggested_amount_wei)}">${esc(t("priceGuidanceUse",{amount}))}</button>`;
  const use=el.querySelector("[data-price-guidance-use]");
  if(use) use.addEventListener("click",()=>{
    $("fAmount").value=weiToInput(
      BigInt(use.dataset.priceGuidanceUse));
    updateMilestoneSum(); validateCreate(false);
    toast(t("priceGuidanceUsed"));
    $("fAmount").focus({preventScroll:true});
  });
}
async function checkPriceGuidance(){
  const tag=normPriceGuidanceTag($("priceGuidanceTag").value);
  if(tag===null){
    priceGuidanceView={error:"priceGuidanceErrTag"};
    renderPriceGuidance(); return;
  }
  const seq=++priceGuidanceSeq;
  priceGuidanceBusy=true; renderPriceGuidance();
  try{
    let view=null;
    if(featureAvailable(interfaceVersion,
        "balancedDiscoveryReads")!==false){
      try{
        view=normPriceGuidance(
          await read("get_price_guidance",[tag]));
        if(view&&view.tag!==tag) view=null;
      }catch(e){ console.warn("get_price_guidance",e); }
    }
    if(!view){
      const deals=[],seenIds=new Set();
      let scanOffset=0;
      while(deals.length<PRICE_GUIDANCE_SCAN_LIMIT){
        const raw=await read("get_deals",
          [BigInt(scanOffset),BigInt(100)]);
        const page=normDeals(raw), rawCount=asList(raw).length;
        scanOffset+=rawCount;
        /* A page that adds nothing new means the offset is
           not advancing; stop instead of re-reading the same
           page until the scan window fills with duplicates. */
        const fresh=page.filter(d=>!seenIds.has(d.id)
          &&seenIds.add(d.id));
        deals.push(...fresh);
        if(rawCount<100||!fresh.length) break;
      }
      view=buildPriceGuidance(deals,tag);
    }
    if(seq!==priceGuidanceSeq) return;
    priceGuidanceView=view;
  }catch(e){
    console.warn("price guidance",e);
    if(seq!==priceGuidanceSeq) return;
    priceGuidanceView={error:"priceGuidanceErrLoad"};
  }finally{
    if(seq===priceGuidanceSeq){
      priceGuidanceBusy=false; renderPriceGuidance();
    }
  }
}
/* Recommended deals (interface 20): the ranked live
   listings above the board. The contract view answers in
   one read where it carries the interface-24 interest
   rules (successful-only, a won bid's tags counted
   once, a withdrawn bid no interest, no history-cap
   bypass); below that the identical ranking derives from
   the newest deal pages. Read-only: viewing a row only
   filters the board to that deal, nothing is sent. */
let recView=null, recSeq=0, recBusy=false;
function recReasonText(row){
  const text={
    tag_match:t("recReasonTagMatch",
      {tags:row.matched_tags.join(", ")}),
    repeat_buyer:t("recReasonRepeatBuyer",
      {n:row.buyer_repeat_deals}),
    amount_fit:t("recReasonAmountFit"),
    fresh:t("recReasonFresh"),
    low_competition:t("recReasonLowCompetition"),
    long_runway:t("recReasonLongRunway"),
  };
  return row.reasons.map(reason=>text[reason]||reason)
    .join(" · ");
}
function renderRecommendations(){
  const el=$("recResult"); if(!el) return;
  const btn=$("recCheck");
  if(btn) btn.disabled=recBusy;
  if(recBusy){ el.textContent=t("recLoading"); return; }
  const view=recView;
  if(!view){ el.textContent=""; return; }
  if(view.error){ el.textContent=t(view.error); return; }
  const summary=view.personalized
    ?t("recSummaryPersonal",{total:view.total,
      history:view.history_deals,
      interest:view.interest_deals,
      scanned:view.scanned_deals})
    :t("recSummaryGeneric",{total:view.total,
      scanned:view.scanned_deals});
  if(!view.recommendations.length){
    el.textContent=summary+" "+t("recEmpty"); return;
  }
  el.innerHTML=`<div>${esc(summary)}</div>`
    +`<div class="rec-list">`
    +view.recommendations.map(row=>
      `<div class="rec-row"><div>`
      +`<span class="rec-score">${esc(t("recScore",
        {score:row.score}))}</span> `
      +`<b>#${row.deal_id} ${esc(row.title)}</b> `
      +`<span class="rec-meta">${esc(fmtWei(row.amount_wei))} GEN`
      +(row.is_budget_range
        ?` (${esc(fmtWei(row.budget_min_wei))}–${esc(fmtWei(row.budget_max_wei))} GEN)`:"")
      +` · ${esc(recReasonText(row))}</span></div>`
      +`<button type="button" class="btn btn-ghost btn-sm" data-rec-view="${row.deal_id}">${esc(t("recView"))}</button></div>`)
      .join("")
    +`</div>`;
  el.querySelectorAll("[data-rec-view]").forEach(b=>
    b.addEventListener("click",()=>{
      boardQuery="#"+b.dataset.recView;
      boardState="LISTED";
      $("boardQuery").value=boardQuery;
      fillBoardFilters(); renderBoard();
      syncFilterQuery(true);
      $("board").scrollIntoView({behavior:"smooth"});
    }));
}
async function checkRecommendations(){
  const raw=$("recAddr").value.trim();
  const address=raw||account||ZERO;
  if(raw&&!isAddr(raw)){
    recView={error:"recErrAddr"};
    renderRecommendations(); return;
  }
  const seq=++recSeq;
  recBusy=true; renderRecommendations();
  try{
    let view=null;
    if(featureAvailable(interfaceVersion,
        "bidInterestIntegrity")!==false){
      try{
        view=normRecommendedDeals(await read(
          "get_recommended_deals",
          [address,BigInt(0),BigInt(10)]));
        if(view&&!sameAddr(view.address,address))
          view=null;
      }catch(e){
        console.warn("get_recommended_deals",e);
      }
    }
    if(!view){
      const deals=[],seenIds=new Set();
      let scanOffset=0;
      while(deals.length<RECOMMENDATION_SCAN_LIMIT){
        const raw=await read("get_deals",
          [BigInt(scanOffset),BigInt(100)]);
        const page=normDeals(raw), rawCount=asList(raw).length;
        scanOffset+=rawCount;
        /* A page that adds nothing new means the offset is
           not advancing; stop instead of re-reading the same
           page until the scan window fills with duplicates. */
        const fresh=page.filter(d=>!seenIds.has(d.id)
          &&seenIds.add(d.id));
        deals.push(...fresh);
        if(rawCount<100||!fresh.length) break;
      }
      view=buildRecommendedDeals(deals,address,
        {limit:10,now:nowSec()});
    }
    if(seq!==recSeq) return;
    recView=view;
  }catch(e){
    console.warn("recommended deals",e);
    if(seq!==recSeq) return;
    recView={error:"recErrLoad"};
  }finally{
    if(seq===recSeq){
      recBusy=false; renderRecommendations();
    }
  }
}

function updateAmountHint(){
  const hint=$("amountHint"); if(!hint) return;
  const total=parseGen($("fAmount").value);
  /* Balance must cover amount + network fee. With a cached fee
     estimate the check is exact; without one it falls back to the
     amount alone plus the near-balance warning below, and the
     confirmation dialog / send() re-check with a fresh estimate. */
  const feeWei=cachedFeeWei();
  if(account&&total!==null) refreshFeeEstimate();
  const errEl=$("amountErr");
  if(errEl&&!errEl.hidden&&errEl.textContent){
    hint.className="hint";
    hint.innerHTML=`${esc(t("amountMinHint"))} <a href="${FAUCET}" target="_blank" rel="noopener">${esc(t("faucetLinkText"))}${extLinkNote()}</a>`;
  }else if(account&&balanceWei!==null&&total!==null&&feeWei!==null
      &&total+feeWei>balanceWei){
    hint.className="hint err";
    hint.innerHTML=`${esc(t("insufficientWithFee",{
      total:fmtWei((total+feeWei).toString()),
      balance:fmtWei(balanceWei.toString())}))} <a href="${FAUCET}" target="_blank" rel="noopener">${esc(t("faucetLinkText"))}${extLinkNote()}</a>`;
  }else if(account&&balanceWei!==null&&total!==null&&total>balanceWei){
    hint.className="hint err";
    hint.innerHTML=`${esc(t("insufficient"))} <a href="${FAUCET}" target="_blank" rel="noopener">${esc(t("faucetLinkText"))}${extLinkNote()}</a>`;
  }else if(total!==null&&total<MIN_ESCROW_WEI){
    hint.className="hint err"; hint.textContent=t("errAmountMin");
  }else if(account&&balanceWei!==null&&total!==null&&balanceWei>0n
      &&(total+(feeWei||0n))*100n>balanceWei*98n){
    hint.className="hint warn";
    hint.textContent=t("amountNearBalance");
  }else{
    hint.className="hint"; hint.textContent=t("amountMinHint");
  }
}
function setInvalid(id,bad){
  const el=$(id); if(!el) return;
  el.classList.toggle("invalid",!!bad);
  if(bad) el.setAttribute("aria-invalid","true"); else el.removeAttribute("aria-invalid");
}

/* Inline seller record under the address field: checksum status plus
   the on-chain track record, so the buyer sees who they are hiring
   without leaving the form. Debounced and sequence-guarded. */
let sellerInlineTimer=null, sellerInlineSeq=0;
function scheduleSellerInline(){
  clearTimeout(sellerInlineTimer);
  sellerInlineTimer=setTimeout(renderSellerInline,450);
}
async function renderSellerInline(){
  const el=$("sellerInline"); if(!el) return;
  const seller=$("fSeller").value.trim();
  const seq=++sellerInlineSeq;
  if(mode!=="seller"||!isAddr(seller)||isZero(seller)){
    setSectionHtml(el,""); setLiveText($("sellerInlineLive"),""); return; }
  const status=checksumStatus(seller);
  if(status==="invalid"){
    setSectionHtml(el,`<div class="si-line si-err">${esc(t("errSellerChecksum"))}</div>`);
    setLiveText($("sellerInlineLive"),t("errSellerChecksum"));
    return;
  }
  const checksumLine=status==="valid"
    ?`<span class="si-ok">${esc(t("sellerChecksumOk"))}</span>`
    :esc(t("sellerChecksumPlain",{addr:toChecksumAddress(seller)}));
  setSectionHtml(el,`<div class="si-line">${checksumLine}</div>
    <div class="si-line">${esc(t("sellerInlineLoading"))}</div>`);
  const stats=await fetchSellerScore(seller);
  if(seq!==sellerInlineSeq) return;
  if($("fSeller").value.trim()!==seller) return;
  const record=!stats?esc(t("sellerInlineFail"))
    :stats.recorded>0
      ?esc(t("sellerInlineRecord",
          {successful:stats.successful===null?"—":stats.successful,
           recorded:stats.recorded,
           score:stats.score===null?"—":stats.score,
           disputes:stats.disputed,earned:fmtWei(stats.earnedWei)}))
      :esc(t("sellerInlineNoRecord"));
  setLiveText($("sellerInlineLive"),record);
  const inlineChanged=setSectionHtml(el,`<div class="si-line">${checksumLine}</div>
    <div class="si-line">${record}
      <button type="button" class="btn-text si-profile" data-inline-profile="${esc(seller)}">${esc(t("sellerViewProfile"))}</button></div>`);
  const btn=inlineChanged?el.querySelector("[data-inline-profile]"):null;
  if(btn) btn.addEventListener("click",()=>goSeller(btn.dataset.inlineProfile));
}

/* Returns the first error string, or null when the form is ready.
   Every problem is collected, not just the first: mark=true paints
   an inline error beside each bad field (wired via aria-describedby)
   and records the first bad field so submit can focus it. Live
   (mark=false) validation only refreshes errors already shown, so
   typing is never scolded mid-word. */
let firstCreateErrorEl=null;
function paintFieldError(el,errEl,msg,mark){
  if(!el||!errEl) return;
  const show=!!msg&&(mark||!errEl.hidden);
  errEl.hidden=!show;
  errEl.textContent=show?msg:"";
  el.classList.toggle("invalid",show);
  if(show) el.setAttribute("aria-invalid","true");
  else el.removeAttribute("aria-invalid");
}
function validateCreate(mark=true){
  const title=$("fTitle").value.trim(), criteria=$("fCriteria").value.trim();
  const seller=$("fSeller").value.trim();
  const total=parseGen($("fAmount").value);
  const problems=[];   // {el,msg} in field order
  const add=(el,msg)=>{ if(el&&msg) problems.push({el,msg}); };
  let sellerErr=null;
  if(mode==="seller"){
    if(!isAddr(seller)) sellerErr=t("errSellerInvalid");
    else if(checksumStatus(seller)==="invalid") sellerErr=t("errSellerChecksum");
    else if(isZero(seller)) sellerErr=t("errSellerZero");
    else if(account&&sameAddr(account,seller)) sellerErr=t("errSellerSelf");
    /* don't scold mid-typing: the hint only turns into the error
       once the address is full-length, or on submit (mark) */
    const showSellerErr=sellerErr&&seller&&(mark||seller.length>=42);
    $("sellerHint").textContent=t("sellerHint");
    $("sellerHint").className="hint";
    paintFieldError($("fSeller"),$("fSellerErr"),
      showSellerErr?sellerErr:null,mark);
    if(sellerErr) add($("fSeller"),sellerErr);
  }else paintFieldError($("fSeller"),$("fSellerErr"),null,mark);
  /* Substantive-text + format-control checks mirror the contract:
     invisible-only text reads as empty, and bidi/format controls
     are rejected outright instead of being stored. */
  const titleProblem=textFieldProblem(title);
  const titleErrMsg=(titleProblem||charCount(title)>200)
    ?(titleProblem==="format"?t("errTextFormatControls"):t("errTitle")):null;
  paintFieldError($("fTitle"),$("titleErr"),titleErrMsg,mark);
  add($("fTitle"),titleErrMsg);
  const criteriaProblem=textFieldProblem(criteria);
  const criteriaErrMsg=(criteriaProblem||charCount(criteria)>2000)
    ?(criteriaProblem==="format"
      ?t("errTextFormatControls"):t("errCriteria")):null;
  paintFieldError($("fCriteria"),$("criteriaErr"),criteriaErrMsg,mark);
  add($("fCriteria"),criteriaErrMsg);
  let amountErr=null;
  if(total===null) amountErr=t("errAmount");
  else if(total<MIN_ESCROW_WEI) amountErr=t("errAmountMin");
  const feeWei=cachedFeeWei();
  if(!amountErr&&account&&balanceWei!==null&&total!==null&&feeWei!==null
      &&total+feeWei>balanceWei)
    amountErr=t("insufficientWithFee",{total:fmtWei((total+feeWei).toString()),
      balance:fmtWei(balanceWei.toString())});
  else if(!amountErr&&account&&balanceWei!==null&&total!==null
      &&total>balanceWei) amountErr=t("insufficient");
  paintFieldError($("fAmount"),$("amountErr"),amountErr,mark);
  add($("fAmount"),amountErr);
  if(mode==="open"){
    const floorWei=minSuccessfulAmountWeiValue();
    const floorErr=floorWei===null?t("errMinSuccessfulAmount"):null;
    paintFieldError($("fMinSuccessfulAmount"),
      $("minSuccessfulAmountErr"),floorErr,mark);
    add($("fMinSuccessfulAmount"),floorErr);
    /* Budget range: the bottom must sit under the funded top
       and keep every milestone at or above its minimum when
       the split rescales to it -- the contract's own checks,
       mirrored so the buyer is not sent into a revert. */
    const budgetMin=budgetMinWeiValue();
    let budgetErr=null;
    if(budgetMin===null) budgetErr=t("errBudgetMin");
    else if(budgetMin>0n){
      if(budgetMin<MIN_ESCROW_WEI||total===null||budgetMin>=total)
        budgetErr=t("errBudgetMin");
      else if(featureAvailable(interfaceVersion,"budgetRangeBids")===false)
        budgetErr=capabilityReason("budgetRangeBids",
          t("methodCreateBudgetRange"));
      else{
        const parts=payMode==="milestones"
          ?collectMilestones().map(r=>parseGen(r.amount))
          :[total];
        let running=0n, scaledOk=true;
        parts.forEach((part,i)=>{
          if(part===null){ scaledOk=false; return; }
          const scaled=i===parts.length-1
            ?budgetMin-running:part*budgetMin/total;
          running+=scaled;
          if(scaled<MIN_MILESTONE_WEI) scaledOk=false;
        });
        if(!scaledOk) budgetErr=t("errBudgetScale");
      }
    }
    paintFieldError($("fBudgetMin"),$("budgetMinErr"),budgetErr,mark);
    add($("fBudgetMin"),budgetErr);
  }else{
    paintFieldError($("fMinSuccessfulAmount"),
      $("minSuccessfulAmountErr"),null,mark);
    paintFieldError($("fBudgetMin"),$("budgetMinErr"),null,mark);
  }
  let msFormErr=null;
  if(payMode==="milestones"){
    const rows=collectMilestones();
    document.querySelectorAll(".ms-editor").forEach((row,i)=>{
      const r=rows[i]||{title:"",criteria:"",amount:""};
      const titleMsg=textFieldProblem(r.title)
        ?(textFieldProblem(r.title)==="format"
          ?t("errTextFormatControls"):t("errMsFields"))
        :(charCount(r.title)>200?t("errTextTooLong"):null);
      const criteriaMsg=textFieldProblem(r.criteria)
        ?(textFieldProblem(r.criteria)==="format"
          ?t("errTextFormatControls"):t("errMsFields"))
        :(charCount(r.criteria)>2000?t("errTextTooLong"):null);
      const amt=parseGen(r.amount);
      const amountMsg=amt===null?t("errMsFields")
        :amt<MIN_MILESTONE_WEI?t("errMsMin"):null;
      paintFieldError(row.querySelector(".ms-title"),
        row.querySelector(".ms-title-err"),titleMsg,mark);
      paintFieldError(row.querySelector(".ms-criteria"),
        row.querySelector(".ms-criteria-err"),criteriaMsg,mark);
      paintFieldError(row.querySelector(".ms-amount"),
        row.querySelector(".ms-amount-err"),amountMsg,mark);
      add(row.querySelector(".ms-title"),titleMsg);
      add(row.querySelector(".ms-criteria"),criteriaMsg);
      add(row.querySelector(".ms-amount"),amountMsg);
    });
    if(rows.length<2) msFormErr=t("errMsCount");
    else if(!problems.some(p=>p.el.closest&&p.el.closest(".ms-editor"))
        &&total!==null&&milestoneSumWei().sum!==total)
      msFormErr=t("errMsSum");
    if(msFormErr) add($("addMilestone"),msFormErr);
  }
  const msErrEl=$("msFormErr");
  if(msErrEl){
    const show=!!msFormErr&&(mark||!msErrEl.hidden);
    msErrEl.hidden=!show; msErrEl.textContent=show?msFormErr:"";
  }
  firstCreateErrorEl=problems.length?problems[0].el:null;
  updateAmountHint();
  renderCreateSummary();
  saveCreateDraft();
  return problems.length?problems[0].msg:null;
}
["fSeller","fTitle","fCriteria","fAmount"].forEach(id=>{
  $(id).addEventListener("input",()=>{
    $(id).classList.remove("invalid"); $(id).removeAttribute("aria-invalid");
    if(id==="fTitle"&&$("titleErr")) $("titleErr").hidden=true;
    if(id==="fCriteria"&&$("criteriaErr")) $("criteriaErr").hidden=true;
    $("titleCount").textContent=`${charCount($("fTitle").value)} / 200`;
    $("criteriaCount").textContent=`${charCount($("fCriteria").value)} / 2000`;
    updateMilestoneSum(); validateCreate(false);
    if(id==="fSeller") scheduleSellerInline();
  });
});
/* Show the exact parsed amount back: "1,000.50" becomes "1000.5",
   "1.5e3" becomes "1500" — what you see is what gets locked. */
$("fAmount").addEventListener("blur",()=>{
  const total=parseGen($("fAmount").value);
  if(total!==null) $("fAmount").value=weiToInput(total);
  updateMilestoneSum(); validateCreate(false);
});
$("priceGuidanceCheck").addEventListener("click",
  ()=>checkPriceGuidance());
$("recCheck").addEventListener("click",
  ()=>checkRecommendations());
$("recAddr").addEventListener("keydown",e=>{
  if(e.key==="Enter"){ e.preventDefault();
    checkRecommendations(); }
});
$("priceGuidanceTag").addEventListener("keydown",e=>{
  if(e.key==="Enter"){ e.preventDefault(); checkPriceGuidance(); }
});
document.addEventListener("focusout",e=>{
  if(!e.target.classList||!e.target.classList.contains("ms-amount")) return;
  const v=parseGen(e.target.value);
  if(v!==null) e.target.value=weiToInput(v);
  updateMilestoneSum(); validateCreate(false);
});
/* pasted addresses often carry stray spaces */
["fSeller","sellerAddr"].forEach(id=>{
  $(id).addEventListener("blur",()=>{
    $(id).value=$(id).value.trim();
    /* Canonicalize a valid address to its checksummed form. */
    if(isAddr($(id).value)&&checksumStatus($(id).value)!=="invalid")
      $(id).value=toChecksumAddress($(id).value);
    validateCreate(false); scheduleSellerInline();
  });
});

$("createForm").addEventListener("submit",async e=>{
  e.preventDefault();
  if(pendingTx){ toast(t("writeBlockedPending"),true,pendingTx.hash); return; }
  if(actionBusy){ toast(t("errActionBusy"),true); return; }
  actionBusy=true; renderAllFromCache();
  try{
    const showCreateError=err=>{
      toast(err,true);
      const bad=firstCreateErrorEl||e.target.querySelector(".invalid");
      if(bad){
        const fold=bad.closest("details");
        if(fold) fold.open=true;
        bad.scrollIntoView({block:"center",behavior:scrollBehavior()});
        bad.focus({preventScroll:true});
      }
    };
    let err=validateCreate(true);
    if(err){ showCreateError(err); return; }
    /* Same preparing feedback as the other write flows while the
       wallet connects; openModal/endPreparingFeedback clears it. */
    setPending(true,t("pendingPreparingAction"),"preparing");
    if(!account&&!(await connect())) return;
    err=validateCreate(true);
    if(err){ showCreateError(err); return; }
    const title=$("fTitle").value.trim(), criteria=$("fCriteria").value.trim();
    const sellerRaw=$("fSeller").value.trim();
    const seller=isAddr(sellerRaw)?toChecksumAddress(sellerRaw):sellerRaw;
    const total=parseGen($("fAmount").value);
    const dw=BigInt($("fDeliveryWindow").value), rw=BigInt($("fReviewWindow").value);
    const listingWindow=listingWindowValue();
    const floor=createFloor();
    const rows=payMode==="milestones"?collectMilestones():[];
    const milestonesJson=rows.length?JSON.stringify(rows.map(r=>({
      title:r.title,criteria:r.criteria,amount_wei:parseGen(r.amount).toString()}))):"";
    const fakeDeal={deliveryWindow:Number(dw),reviewWindow:Number(rw),
      milestones:rows.map((r,i)=>({index:i,title:r.title,criteria:r.criteria,
        state:"PENDING",amountWei:parseGen(r.amount).toString()}))};
    /* Decide the exact call before the dialog: the fee estimate in
       it is then for this transaction, and the send below reuses
       the same method/args the user confirmed. */
    const budgetMin=mode==="open"?(budgetMinWeiValue()||0n):0n;
    let createMethod, createArgs;
    if(mode==="open"&&budgetMin>0n){
      /* Budget range: funded top is the total, the variant
         always carries an explicit listing window (default
         30d) and the four floor values, then the bottom. */
      createMethod="create_open_deal_with_budget_range";
      createArgs=[title,criteria,milestonesJson,dw,rw,
        BigInt(listingWindow||2592000),BigInt(floor.minCompleted),
        BigInt(floor.minWeightedAvg),BigInt(floor.minDistinctBuyers),
        BigInt(floor.minSuccessfulScoredAmountWei),budgetMin];
    }else if(mode==="open"&&hasFloor(floor)){
      /* Rating floor: the requirements variant always carries an
         explicit listing window (default 30d when not chosen), then
         the four floor values in contract order. */
      createMethod="create_open_deal_with_requirements";
      createArgs=[title,criteria,milestonesJson,dw,rw,
        BigInt(listingWindow||2592000),BigInt(floor.minCompleted),
        BigInt(floor.minWeightedAvg),BigInt(floor.minDistinctBuyers),
        BigInt(floor.minSuccessfulScoredAmountWei)];
    }else if(mode==="open"&&listingWindow>0){
      createMethod="create_open_deal_with_listing_window";
      createArgs=[title,criteria,milestonesJson,dw,rw,BigInt(listingWindow)];
    }else if(mode==="open"){
      createMethod="create_open_deal";
      createArgs=[title,criteria,milestonesJson,dw,rw];
    }else if(rows.length){
      createMethod="create_milestone_deal";
      createArgs=[seller,title,criteria,milestonesJson,dw,rw];
    }else{
      createMethod="create_deal";
      createArgs=[seller,title,criteria,dw,rw];
    }
    if(mode==="seller"){
      const sellerBlock=await availabilityBlock(
        seller,"errSellerAway");
      if(sellerBlock){ showCreateError(sellerBlock); return; }
    }
    const capBlock=await spendingBlock(total);
    if(capBlock){ showCreateError(capBlock); return; }
    const ok=await openModal({irreversible:true,valueWei:total,
      feeBase:{account,address:CONTRACT,functionName:createMethod,
        args:createArgs,value:total},
      title:t("modalCreateTitle"),desc:t("modalCreateDesc"),
      summary:[
        genRow(t("sumAmount"),total.toString(),"big"),
        {k:t("sumTitle"),v:title,cls:"wrap"},
        {k:t("sumCriteria"),v:criteria,cls:"wrap criteria-full"},
        {k:t("sumRecipient"),v:mode==="seller"?seller:t("openRecipient"),cls:mode==="seller"?"mono":""},
        {k:t("sumMode"),v:mode==="seller"?t("modeSellerShort"):t("modeOpenShort")},
        {k:t("sumMilestones"),v:String(rows.length||1)},
        ...milestoneRows(fakeDeal),
        ...(mode==="open"
          ?[{k:t("sumListingWindow"),v:listingWindow
              ?t("listingWindowFromNow",{d:windowText(listingWindow),
                 time:fmtTs(nowSec()+listingWindow)})
              :t("listingDefault")},
            ...(budgetMin>0n?[genRow(t("budgetMinLabel"),budgetMin)]:[]),
            ...floorSummaryRows(floor)]
          :[{k:t("sumAcceptWindow"),v:windowText(259200)+" · "+t("acceptWindowNote"),cls:"wrap"}]),
        ...windowRows(fakeDeal,true),
      ],
      okText:t("createBtn"),
    });
    if(!ok) return;
    let countBefore=null;
    try{ countBefore=Number(await read("get_deal_count")); }catch(_){}
    const res=await send(createMethod,createArgs,total,
      {quiet:true,expectedAccount:ok._account});
    /* Find the new deal for the receipt: newest own deal at or after
       the pre-send count matching title and amount. */
    let newDeal=null;
    if(res.finalized){
      const mine=cache.mine||[];
      newDeal=mine.filter(d=>sameAddr(d.buyer,account)&&d.title===title
          &&d.amountWei===total.toString()
          &&(countBefore===null||d.id>=countBefore))
        .sort((a,b)=>b.id-a.id)[0]||null;
      if(!newDeal&&countBefore!==null){
        /* The deal at the pre-send count is only a guess: another
           buyer's deal may have landed there first. Claim it as
           ours only when buyer, title and amount all match what
           was just created — no deal id beats a wrong deal id. */
        const candidate=await refreshDeal(countBefore);
        if(candidate&&sameAddr(candidate.buyer,account)
            &&candidate.title===title
            &&candidate.amountWei===total.toString())
          newDeal=candidate;
      }
      if(newDeal) setTxHistoryDeal(res.hash,newDeal.id);
    }
    showReceipt({titleKey:"receiptCreated",
      dealId:newDeal?newDeal.id:null,hash:res.hash,
      warn:!res.finalized||!newDeal,
      noteKey:!res.finalized?"receiptPendingFinal":(!newDeal?"receiptReadbackFail":null),
      rows:[{k:"sumAmount",v:fmtWei(total.toString())+" GEN"},
        {k:"sumMilestones",v:String(rows.length||1)},
        ...(newDeal&&newDeal.state==="PENDING_SELLER_ACCEPT"&&newDeal.sellerAcceptDeadline
          ?[{k:"sumSellerAcceptDeadline",v:fmtTs(newDeal.sellerAcceptDeadline)}]:[]),
        ...(newDeal?[{k:"receiptStateNow",v:stateLabel(newDeal.state)}]:[])]});
    e.target.reset();
    $("fAmount").value="1";
    $("fDeliveryWindow").value="604800"; $("fReviewWindow").value="259200";
    if($("fListingWindow")) $("fListingWindow").value="0";
    if($("fMinCompleted")) $("fMinCompleted").value="0";
    if($("fMinWeighted")) $("fMinWeighted").value="0";
    if($("fMinDistinctBuyers")) $("fMinDistinctBuyers").value="0";
    if($("fMinSuccessfulAmount")) $("fMinSuccessfulAmount").value="";
    if($("fBudgetMin")) $("fBudgetMin").value="";
    scheduleSellerInline();
    renderMilestoneEditor([]);
    setPayMode("single"); setMode("open");
    clearCreateDraft();
    $("titleCount").textContent="0 / 200"; $("criteriaCount").textContent="0 / 2000";
  }catch(err){
    /* Broadcast errors get no form resubmit: the deal may already
       exist, and the form stays filled for review instead of being
       reset as if creation had succeeded. */
    reportActionError(err,()=>$("createForm").requestSubmit());
  }
  finally{ endPreparingFeedback(); actionBusy=false; if(!pending) renderAllFromCache(); }
});

/* ================= shared deal deep link ================= */
function parseDealHash(){
  return dealIdFromHash(location.hash||"");
}
function renderShared(){
  const sec=$("shared"), body=$("sharedBody");
  const s=cache.shared;
  if(!s){ sec.hidden=true; setSectionHtml(body,""); return; }
  sec.hidden=false;
  setBusy("sharedBody",!!s.loading);
  if(s.loading){
    setSectionHtml(body,`<div class="empty"><span class="big" role="heading" aria-level="3">${esc(t("sharedLoading",{id:s.id}))}</span></div>`);
    return;
  }
  if(s.error){
    if(setSectionHtml(body,`<div class="empty err-state"><span class="big" role="heading" aria-level="3">${esc(t("sharedErrorTitle",{id:s.id}))}</span>${esc(t("sharedError"))}
      <br><button type="button" class="btn btn-gold btn-sm" id="sharedRetry">${esc(t("retry"))}</button>
      <a class="btn btn-ghost btn-sm" href="#board">${esc(t("heroCtaBrowse"))}</a></div>`))
      $("sharedRetry").addEventListener("click",()=>loadShared(s.id,false));
    return;
  }
  if(s.notFound||!s.deal){
    setSectionHtml(body,`<div class="empty err-state"><span class="big" role="heading" aria-level="3">${esc(t("sharedNotFoundTitle",{id:s.id}))}</span>${esc(t("sharedNotFound"))}
      <br><a class="btn btn-gold btn-sm" href="#board">${esc(t("heroCtaBrowse"))}</a></div>`);
    return;
  }
  const d=s.deal;
  const mine=account&&(sameAddr(account,d.buyer)||sameAddr(account,d.seller));
  const isBuyer=account&&sameAddr(account,d.buyer);
  const sharedChanged=setSectionHtml(body,`<article class="deal deal-wide" data-deal-id="${d.id}">${dealCardHead(d)}
    <div class="meta">${esc(t("buyerLabel"))} ${addrBtn(d.buyer)}
      → ${esc(t("sellerWord"))} ${isZero(d.seller)?esc(t("unassigned")):addrBtn(d.seller)}
      · ${esc(t("milestonesWord",{n:d.milestones.length}))}</div>
    ${nextStepHtml(d)}
    ${deadlineMeta(d)}
    ${minScoreChip(d)}
    ${budgetChipHtml(d)}
    ${tagsHtml(d)}
    ${d.state==="PAUSED"?`<div class="meta">${esc(t("pausedNote"))}</div>`:""}
    ${d.state==="PENDING_SELLER_ACCEPT"?`<div class="meta">${esc(t(acceptExpired(d)?"acceptExpiredNote":"pendingSellerNote"))}</div>`:""}
    ${d.state==="LISTED"&&!listingExpired(d)?`<div><span class="funded-chip">✓ ${esc(t("escrowFunded"))}</span></div>`:""}
    ${criteriaHtml(d)}
    ${bidsHtml(d)}
    ${progressHtml(d)}
    <div class="ms-list">${d.milestones.map(m=>milestoneHtml(d,m)).join("")}</div>
    ${mine?`<div class="meta" style="margin-top:14px">${esc(t("sharedMineNote"))}
      <a href="#mine">${esc(t("navMine"))}</a></div>`:""}
    <div class="foot"><div class="card-actions">
      ${acceptExpired(d)?`<button type="button" class="btn btn-gold" data-write data-shared-act="expireSellerAccept" ${writeBlocked()?"disabled":""}>
        ${esc(t("actExpireSellerAccept"))}</button>`
      :pauseExpired(d)?`<button type="button" class="btn btn-gold" data-write data-shared-act="expirePause" ${writeBlocked()?"disabled":""}>
        ${esc(t("actExpirePause"))}</button>`
      :d.state==="LISTED"&&listingExpired(d)?`<button type="button" class="btn btn-ghost" data-write data-shared-expire="${d.id}" ${writeBlocked()?"disabled":""}>
        ${esc(t("actExpireListing"))}</button>`
      :d.state==="LISTED"&&d.isBudgetRange?(isBuyer?`<button type="button" class="btn btn-ghost" disabled>
        ${esc(t("yourListing"))}</button>`:"")
      :d.state==="LISTED"?`<button type="button" class="btn ${isBuyer?"btn-ghost":"btn-gold"}" data-write data-shared-accept="${d.id}" ${isBuyer||writeBlocked()?"disabled":""}>
        ${esc(isBuyer?t("yourListing"):t("acceptJob"))}</button>`:""}
      ${shareBtn(d)}${repeatBtn(d)}${auditBtns(d)}
    </div></div></article>`);
  if(sharedChanged){
    const accept=body.querySelector("[data-shared-accept]");
    if(accept) accept.addEventListener("click",()=>acceptJob(d.id));
    const expire=body.querySelector("[data-shared-expire]");
    if(expire) expire.addEventListener("click",()=>dealAction("expire",d.id,0));
    const sharedAct=body.querySelector("[data-shared-act]");
    if(sharedAct) sharedAct.addEventListener("click",()=>
      dealAction(sharedAct.dataset.sharedAct,d.id,0));
    body.querySelectorAll("[data-act]").forEach(b=>b.addEventListener("click",()=>
      dealAction(b.dataset.act,Number(b.dataset.id),Number(b.dataset.idx))));
  }
  markSharedCards();
}
let sharedSeq=0;
async function loadShared(id,scroll=false){
  sharedId=id;
  const seq=++sharedSeq;
  /* A periodic re-read keeps the deal on screen instead of flashing
     the loading state, and a failed re-read keeps the stale deal. */
  const prev=cache.shared&&cache.shared.id===id?cache.shared.deal:null;
  if(!prev){ cache.shared={id,loading:true}; renderShared(); }
  markSharedCards();
  if(scroll) document.getElementById("shared").scrollIntoView({behavior:scrollBehavior()});
  let deal=null, readErr=null;
  try{ deal=normDeal(await read("get_deal",[BigInt(id)])); }
  catch(e){ console.warn("get_deal",e); readErr=e; }
  if(seq!==sharedSeq) return;
  if(readErr&&isAbortLikeError(readErr)){
    /* View switching aborted the read: keep whatever was on
       screen (previous deal or loading) instead of an error card;
       the next navigation/refresh re-reads it. */
    if(prev) cache.shared={id,deal:prev};
    renderShared();
    return;
  }
  if(readErr){
    /* Only an explicit contract "does not exist" is not-found; a
       network/timeout failure is an error the user can retry. */
    if(/deal does not exist|no such deal|unknown deal|deal not found/i.test(rawErrorText(readErr)))
      cache.shared={id,notFound:true};
    else if(prev) cache.shared={id,deal:prev};
    else cache.shared={id,error:true};
  }else if(!deal||deal.id!==id||(!deal.title&&isZero(deal.buyer))){
    /* a successful read that comes back empty/zeroed: no such deal */
    cache.shared={id,notFound:true};
  }else{
    cache.shared={id,deal};
  }
  renderShared();
  if(scroll){
    const sec=document.getElementById("shared");
    sec.scrollIntoView({behavior:scrollBehavior()});
    sec.setAttribute("tabindex","-1");
    sec.focus({preventScroll:true});
  }
}
function handleDealHash(scroll=false){
  const id=parseDealHash();
  if(id===null){
    /* Navigated away from #deal=<id> (nav link, back button, manual
       edit): drop the shared card instead of leaving it on screen,
       and invalidate any in-flight load so it cannot resurrect it. */
    sharedSeq++; sharedId=null; cache.shared=null;
    renderShared(); markSharedCards();
    return;
  }
  loadShared(id,scroll);
}

/* ================= multi-view router =================
   Five independent views switched by hash route; only the active
   view's sections are shown. #deal=<id> opens the board view with
   the shared deal on top. Secondary anchors map to their view. */
const VIEW_ROUTES=["board","create","mine","activity","how"];
const VIEW_ALIASES={top:"board",home:"board",shared:"board",settled:"board",seller:"create",notify:"activity",demo:"how"};
let currentView="board";
function viewFromHash(hash){
  const h=String(hash||"").replace(/^#/,"");
  if(/^deal=/.test(h)) return "board";
  if(VIEW_ROUTES.includes(h)) return h;
  return VIEW_ALIASES[h]||"board";
}
function applyView(scroll=false){
  currentView=viewFromHash(location.hash||"");
  document.querySelectorAll("[data-view]").forEach(el=>{
    el.classList.toggle("view-hidden",el.dataset.view!==currentView);
  });
  document.querySelectorAll("nav.main a[data-route]").forEach(a=>{
    if(a.dataset.route===currentView) a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  });
  if(scroll) window.scrollTo({top:0,behavior:scrollBehavior()});
  if(currentView==="activity"
      &&(!cache.activity||!cache.activity.length||loadErr.activity))
    loadActivity();
}
window.addEventListener("hashchange",()=>applyView(true));
function goView(route){ if(location.hash==="#"+route) applyView(true); else location.hash=route; }
window.addEventListener("hashchange",()=>handleDealHash(true));
$("sharedClose").addEventListener("click",()=>{
  sharedSeq++; sharedId=null; cache.shared=null; renderShared(); markSharedCards();
  $("board").focus({preventScroll:true});
  try{ history.replaceState(null,"",location.pathname+location.search); }catch(e){}
});

/* ================= demo walkthrough =================
   Shown while no wallet is connected, so a first-time visitor sees a
   complete settled deal — dispute included — before signing anything.
   Clearly labelled as a sample; amounts are illustrative. */
function renderDemo(){
  const sec=$("demo");
  if(!sec) return;
  sec.hidden=!!account;
  if(account) return;
  const steps=[
    ["demoStep1Time","demoStep1Title","demoStep1Body","OPEN"],
    ["demoStep2Time","demoStep2Title","demoStep2Body","DELIVERED"],
    ["demoStep3Time","demoStep3Title","demoStep3Body","DISPUTED"],
    ["demoStep4Time","demoStep4Title","demoStep4Body","SETTLED"],
  ];
  setSectionHtml($("demoBody"),`<div class="demo-card">
    <div class="demo-top">
      <h3>${esc(t("demoDealTitle"))}</h3>
      <span class="badge b-settled">${esc(t("demoBadge"))}</span>
      <div class="demo-amount">10 <small>GEN</small></div>
    </div>
    <div class="demo-criteria"><span class="clabel">${esc(t("criteriaWord"))}</span>${esc(t("demoCriteria"))}</div>
    <div class="demo-timeline">${steps.map(([when,title,body,state],i)=>`
      <div class="demo-step">
        <div class="demo-when">${esc(t(when))}</div>
        <div class="demo-dot" aria-hidden="true">${i+1}</div>
        <div><h4>${esc(t(title))} ${stateBadge(state)}</h4><p>${esc(t(body))}</p>
        ${i===3?`<div class="demo-verdict">${esc(t("demoVerdict"))}</div>
          <div class="split-bar" role="img" aria-label="${esc(t("demoSellerGets"))} 7.5 GEN, ${esc(t("demoBuyerGets"))} 2.5 GEN">
            <div class="split-seller" style="width:75%">${esc(t("demoSellerGets"))} · 7.5 GEN (75%)</div>
            <div class="split-buyer" style="width:25%">${esc(t("demoBuyerGets"))} · 2.5 GEN</div>
          </div>`:""}
        </div>
      </div>`).join("")}
    </div>
    <p class="demo-note">${esc(t("demoNote"))}</p>
    <div class="demo-cta">
      <a class="btn btn-gold" href="#create">${esc(t("heroCtaPost"))}</a>
      <a class="btn btn-ghost" href="#board">${esc(t("heroCtaBrowse"))}</a>
    </div>
  </div>`);
}

/* ================= webhook notifications (optional backend) =================
   Subscribing is a plain fetch to the backend's POST /api/webhooks.
   Every failure path is a calm inline message: the backend is an
   optional extra, never something the escrow page depends on. */
let notifyState=null;   // {kind, id, backend, url, secret, msg}
let notifySecretShown=false, notifySecretFor=null;
let notifyBusy=false, notifyBusyKind=null;  // subscribe | test | delete
/* One Idempotency-Key per subscription body, kept until the backend
   confirms creation: if the response is lost (timeout, dropped
   connection) and the user subscribes again with the same form, the
   backend replays the original subscription and secret instead of
   creating a duplicate. A changed body gets a fresh key, and a
   confirmed subscription clears it so a deliberate second
   subscription is a new one. */
let notifyIdempotency=null;   // {key, body}
function notifyIdempotencyKey(body){
  if(!notifyIdempotency||notifyIdempotency.body!==body){
    const key=(window.crypto&&crypto.randomUUID)
      ?crypto.randomUUID()
      :"sub-"+Date.now().toString(36)+"-"
        +Math.random().toString(36).slice(2,12);
    notifyIdempotency={key,body};
  }
  return notifyIdempotency.key;
}
function notifyEndpoint(backend,path){
  /* path already carries /api (e.g. /api/webhooks); a base the user
     typed with a trailing /api must not produce /api/api/... */
  const base=String(backend||"").trim().replace(/\/+$/,"").replace(/\/api$/,"");
  return base+path;
}
function validHttpUrl(raw,{base=false}={}){
  /* checkNotifyUrl in helpers.js: http(s), no credentials
     (empty userinfo included), no fragment marker, no
     port 0, LDH host labels, nothing the URL parser would
     silently rewrite; a backend base also refuses a query,
     which cannot have /api/webhooks appended to it. */
  return checkNotifyUrl(raw,base);
}
function notifyDraft(){
  return {
    backend:$("notifyBackend").value.trim(),
    url:$("notifyUrl").value.trim(),
    address:$("notifyAddress").value.trim(),
    events:[...document.querySelectorAll("[data-notify-event]:checked")].map(el=>el.dataset.notifyEvent),
  };
}
function saveNotifyDraft(extra={}){
  try{
    const prev=JSON.parse(localStorage.getItem(NOTIFY_KEY)||"{}");
    /* Whitelist, not merge: the signing secret and API key are
       never stored, and a secret left in storage by an older
       version (or a tampered entry) must not be carried
       forward forever by spreading the previous record. The
       typed URLs rest only in their credential-free form
       (notifyUrlForStorage): a receiver query token or a
       pasted userinfo is credential-equivalent, so a URL
       carrying one stores as empty and is asked for again
       after a reload instead of resting in localStorage. */
    const kept={};
    if(prev&&prev.subscriptionId!==undefined)
      kept.subscriptionId=prev.subscriptionId;
    if(prev&&prev.subscriptionBackend!==undefined)
      kept.subscriptionBackend=
        notifyUrlForStorage(prev.subscriptionBackend)||null;
    if(prev&&prev.subscriptionUrl!==undefined)
      kept.subscriptionUrl=
        notifyDisplayUrlForStorage(prev.subscriptionUrl)||null;
    const draft=notifyDraft();
    draft.backend=notifyUrlForStorage(draft.backend);
    draft.url=notifyUrlForStorage(draft.url);
    const cleanExtra={...extra};
    if(cleanExtra.subscriptionBackend!==undefined)
      cleanExtra.subscriptionBackend=
        notifyUrlForStorage(cleanExtra.subscriptionBackend)||null;
    if(cleanExtra.subscriptionUrl!==undefined)
      cleanExtra.subscriptionUrl=
        notifyDisplayUrlForStorage(cleanExtra.subscriptionUrl)||null;
    localStorage.setItem(NOTIFY_KEY,
      JSON.stringify({...kept,...draft,...cleanExtra}));
  }catch(e){}
}
function renderNotifyStatus(){
  const el=$("notifyStatus");
  if(!el) return;
  /* Test/delete in flight disable Subscribe too (and the other
     way round): a button that looks live but silently returns
     on click reads as broken. The subscribing label belongs
     only to an actual subscribe. */
  const subBtn=$("notifyBtn");
  if(subBtn){
    setBusyDisabled(subBtn,notifyBusy);
    if(notifyBusyKind!=="subscribe")
      subBtn.textContent=t("notifySubscribe");
  }
  const focusDesc=el.contains(document.activeElement)?captureFocus():null;
  const s=notifyState;
  if(!s){ setSectionHtml(el,""); setLiveText($("notifyLive"),""); return; }
  if(notifySecretFor!==(s.secret||null)){
    notifySecretFor=s.secret||null; notifySecretShown=false;
  }
  const acts=s.id?`<div class="status-acts">
      <button type="button" class="btn btn-ghost btn-sm" id="notifyTestBtn" ${notifyBusy?'aria-disabled="true"':""}>${esc(t("notifyTest"))}</button>
      <button type="button" class="btn btn-ghost btn-sm" id="notifyDeleteBtn" ${notifyBusy?'aria-disabled="true"':""}>${esc(t("notifyDelete"))}</button>
    </div>`:"";
  /* Test-delivery states carry a message key so a language switch
     mid-poll re-renders them; older states carry a plain string. */
  const msgText=s.msgKey
    ?t(s.msgKey,{...(s.msgVars||{}),
        detail:s.detailKey?t(s.detailKey,s.detailVars):""})
    :s.msg;
  /* Only the one-line status is announced; the subscription id,
     URL, and above all the secret never enter a live region. */
  setLiveText($("notifyLive"),msgText);
  const notifyChanged=setSectionHtml(el,`<div class="notify-status ${s.kind}">
    <div>${esc(msgText)}</div>
    ${s.id?`<div class="meta" style="margin-top:8px;color:var(--muted)">${esc(t("notifySubscriptionId"))} <span class="mono">${esc(s.id)}</span>
      ${s.url?`<br><span class="mono">${esc(s.url)}</span>`:""}</div>`:""}
    ${s.secret?`<div style="margin-top:12px">${esc(t("notifySecretOnce"))}
      <div class="secret-row">${notifySecretShown
        ?`<code id="notifySecretText">${esc(s.secret)}</code>`
        :`<code aria-hidden="true">••••••••••••</code>
          <span class="sr-only">${esc(t("notifySecretHidden"))}</span>`}
      <button type="button" class="btn btn-ghost btn-sm" id="notifyToggleSecret" aria-pressed="${notifySecretShown}">${esc(t(notifySecretShown?"notifySecretHide":"notifySecretShow"))}</button>
      <button type="button" class="btn btn-ghost btn-sm" id="notifyCopySecret">${esc(t("notifyCopySecret"))}</button></div></div>`:""}
    ${acts}
  </div>`);
  if(!notifyChanged) return;
  const toggleBtn=$("notifyToggleSecret");
  if(toggleBtn) toggleBtn.addEventListener("click",()=>{
    notifySecretShown=!notifySecretShown;
    renderNotifyStatus();
    const again=$("notifyToggleSecret"); if(again) again.focus();
  });
  const copyBtn=$("notifyCopySecret");
  if(copyBtn) copyBtn.addEventListener("click",async()=>{
    const ok=await copyText(s.secret);
    if(ok){ toast(t("notifySecretCopied")); return; }
    /* Copy failed: reveal and select the secret for manual copying.
       The secret itself never goes into the toast / live region. */
    notifySecretShown=true;
    renderNotifyStatus();
    const code=$("notifySecretText");
    if(code){
      const range=document.createRange();
      range.selectNodeContents(code);
      const sel=window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
      code.scrollIntoView({block:"nearest",behavior:scrollBehavior()});
    }
    toast(t("notifySecretManualCopy"),true);
  });
  const testBtn=$("notifyTestBtn");
  if(testBtn) testBtn.addEventListener("click",notifyTest);
  const delBtn=$("notifyDeleteBtn");
  if(delBtn) delBtn.addEventListener("click",notifyDelete);
  restoreFocus(focusDesc);
}
async function notifyFetch(backend,path,options={}){
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),7000);
  try{
    const headers={"content-type":"application/json",...(options.headers||{})};
    const apiKey=$("notifyApiKey").value.trim();
    if(apiKey) headers["x-api-key"]=apiKey;
    const res=await fetch(notifyEndpoint(backend,path),{...options,headers,signal:ctrl.signal});
    let data=null;
    try{ data=await res.json(); }catch(e){}
    return {status:res.status,data};
  }finally{ clearTimeout(timer); }
}
async function notifySubscribe(e){
  e.preventDefault();
  if(notifyBusy) return;
  const url=validHttpUrl($("notifyUrl").value);
  const backend=validHttpUrl($("notifyBackend").value,{base:true});
  const address=$("notifyAddress").value.trim();
  const events=notifyDraft().events;
  /* The status box announces the failure; the inline error
     beside the field (named in its aria-describedby, like the
     create form) is what a screen reader reads back when the
     user returns to the field later. data-i18n keeps the
     inline text in the selected language. */
  const errIds={notifyUrl:"notifyUrlErr",notifyBackend:"notifyBackendErr",
    notifyAddress:"notifyAddressErr",notifyEvents:"notifyEventsErr"};
  const clearNotifyErrs=()=>{ for(const id of Object.values(errIds)){
    const el=$(id); if(el){ el.hidden=true; el.textContent="";
      delete el.dataset.i18n; } } };
  const fail=(msgKey,field)=>{ notifyState={kind:"err",msgKey};
    renderNotifyStatus(); clearNotifyErrs();
    const errEl=$(errIds[field||"notifyEvents"]);
    if(errEl){ errEl.dataset.i18n=msgKey;
      errEl.textContent=t(msgKey); errEl.hidden=false; }
    if(field){ $(field).classList.add("invalid");
      $(field).setAttribute("aria-invalid","true"); $(field).focus(); } };
  if(!url) return fail("notifyErrUrl","notifyUrl");
  if(!backend) return fail("notifyErrBackend","notifyBackend");
  if(address&&!isAddr(address)) return fail("errAddress","notifyAddress");
  if(address&&isZero(address))
    return fail("notifyErrZeroAddress","notifyAddress");
  if(address&&checksumStatus(address)==="invalid")
    return fail("errSellerChecksum","notifyAddress");
  if(!events.length){ fail("notifyErrEvents",null);
    const first=document.querySelector("[data-notify-event]");
    if(first) first.focus();
    return; }
  ["notifyUrl","notifyBackend","notifyAddress"].forEach(id=>{
    $(id).classList.remove("invalid"); $(id).removeAttribute("aria-invalid");});
  clearNotifyErrs();
  saveNotifyDraft();
  notifyBusy=true; notifyBusyKind="subscribe";
  const btn=$("notifyBtn"); setBusyDisabled(btn,true); btn.textContent=t("notifySubscribing");
  try{
    const body=JSON.stringify({url,events,...(address?{address}:{})});
    const {status,data}=await notifyFetch(backend,"/api/webhooks",{
      method:"POST",
      headers:{"Idempotency-Key":notifyIdempotencyKey(body)},
      body,
    });
    if(status===201&&data&&data.id){
      notifyIdempotency=null;
      notifyState={kind:"ok",msgKey:"notifySuccess",id:String(data.id),
        backend,url:String(data.url||url),secret:data.secret?String(data.secret):null};
      saveNotifyDraft({subscriptionId:notifyState.id,subscriptionBackend:backend,subscriptionUrl:notifyState.url});
    }else if(status===401||status===403){
      notifyState={kind:"warn",msgKey:"notifyAuthFail"};
    }else if(status===400&&data&&data.error&&data.error.message){
      notifyState={kind:"err",msgKey:"notifyRejected",
        msgVars:{msg:sanitizeErrorText(data.error.message)}};
    }else{
      notifyState={kind:"warn",msgKey:"notifyUnavailable"};
    }
  }catch(err){
    /* network error, timeout, CORS, mixed content — all the same calm
       answer: no backend, no subscription, nothing else affected */
    console.warn("webhook subscribe",err);
    notifyState={kind:"warn",msgKey:"notifyUnavailable"};
  }finally{
    notifyBusy=false; notifyBusyKind=null;
    setBusyDisabled(btn,false); btn.textContent=t("notifySubscribe");
    renderNotifyStatus();
  }
}
async function notifyTest(){
  const s=notifyState; if(!s||!s.id||notifyBusy) return;
  notifyBusy=true; notifyBusyKind="test"; renderNotifyStatus();
  const btn=$("notifyTestBtn"); if(btn) btn.textContent=t("notifyTesting");
  const setTestState=(kind,msgKey,msgVars,detailKey,detailVars)=>{
    notifyState={...s,kind,msgKey,msgVars,detailKey,detailVars,
      msg:undefined};
    renderNotifyStatus();
    const b=$("notifyTestBtn");
    if(b&&notifyBusy) b.textContent=t("notifyTesting");
  };
  try{
    const startedSec=Math.floor(Date.now()/1000);
    const {status,data}=await notifyFetch(s.backend,
      "/api/webhooks/"+encodeURIComponent(s.id)+"/test",
      {method:"POST",body:"{}"});
    /* Older backends answered synchronously; current ones queue
       the delivery and answer 202 with its id — that is success
       so far, not failure. Poll the delivery log until the row
       settles (delivered / failed) or the wait below runs out;
       a failing receiver retries with backoff for minutes, so
       timing out here means "still retrying", never "failed". */
    if(status===200&&data&&data.status==="delivered"){
      setTestState("ok","notifyTestOk"); return;
    }
    if(status===401||status===403){
      setTestState("warn","notifyTestAuthFail"); return;
    }
    if(status===404){
      setTestState("warn","notifyTestNotFound"); return;
    }
    if(status!==202){
      setTestState("warn","notifyTestFail"); return;
    }
    const deliveryId=data&&(data.delivery_id||data.id)
      ?String(data.delivery_id||data.id):null;
    setTestState("warn","notifyTestQueued");
    const pollMs=60000, deadline=Date.now()+pollMs;
    for(;;){
      await new Promise(res=>setTimeout(res,1500));
      let row=null;
      try{
        const got=await notifyFetch(s.backend,
          "/api/webhooks/"+encodeURIComponent(s.id)+"/deliveries?limit=20",
          {method:"GET"});
        if(got.status===401||got.status===403){
          setTestState("warn","notifyTestAuthFail"); return;
        }
        const list=got.data&&Array.isArray(got.data.deliveries)
          ?got.data.deliveries:[];
        row=deliveryId
          ?list.find(d=>d&&String(d.id)===deliveryId)
          :list.find(d=>d&&d.event==="webhook.test"
              &&Number(d.created_at)>=startedSec-5);
      }catch(err){
        /* One failed poll is not a failed delivery; keep waiting
           until the deadline, then report it as still queued. */
        console.warn("webhook test poll",err);
      }
      if(row&&row.status==="delivered"){
        setTestState("ok","notifyTestOk"); return;
      }
      if(row&&row.status==="failed"){
        setTestState("warn","notifyTestFailed",
          {n:Number(row.attempts)||1},
          row.last_status_code?"notifyTestFailStatus"
            :row.last_error?"notifyTestFailError":null,
          row.last_status_code?{code:row.last_status_code}
            :row.last_error
              ?{msg:sanitizeErrorText(row.last_error).slice(0,200)}
              :null);
        return;
      }
      if(Date.now()>=deadline){
        setTestState("warn","notifyTestTimeout",{s:pollMs/1000});
        return;
      }
      if(row&&Number(row.attempts)>0)
        setTestState("warn","notifyTestPending",{n:Number(row.attempts)});
    }
  }catch(err){
    console.warn("webhook test",err);
    setTestState("warn","notifyTestFail");
  }finally{ notifyBusy=false; notifyBusyKind=null; renderNotifyStatus(); }
}
async function notifyDelete(){
  const s=notifyState; if(!s||!s.id||notifyBusy) return;
  const ok=await openModal({signer:false,irreversible:true,
    title:t("notifyDeleteTitle"),desc:t("notifyDeleteDesc"),
    summary:[{k:t("notifySubscriptionId"),v:s.id,cls:"mono wrap"},
      ...(s.url?[{k:t("notifyUrlLabel"),v:s.url,cls:"mono wrap"}]:[])],
    okText:t("notifyDelete")});
  if(!ok||notifyState!==s||notifyBusy) return;
  notifyBusy=true; notifyBusyKind="delete"; renderNotifyStatus();
  try{
    const {status}=await notifyFetch(s.backend,"/api/webhooks/"+encodeURIComponent(s.id),{method:"DELETE"});
    if(status===200||status===404){
      notifyState={kind:"ok",msgKey:"notifyDeleted"};
      saveNotifyDraft({subscriptionId:null,subscriptionBackend:null,subscriptionUrl:null});
    }else{
      notifyState={...s,kind:"warn",msgKey:"notifyDeleteFail",msg:undefined};
    }
  }catch(err){
    console.warn("webhook delete",err);
    notifyState={...s,kind:"warn",msgKey:"notifyDeleteFail",msg:undefined};
  }finally{ notifyBusy=false; notifyBusyKind=null; renderNotifyStatus(); }
}
function initNotify(){
  let saved={};
  try{ saved=JSON.parse(localStorage.getItem(NOTIFY_KEY)||"{}"); }catch(e){}
  /* Restored through the same storage filter that writes
     them: a record an older version (or a tampered entry)
     left carrying a query token / userinfo is not prefilled
     back into the form or the status line. */
  $("notifyBackend").value=
    notifyUrlForStorage(saved.backend)||BACKEND_DEFAULT;
  const savedUrl=notifyUrlForStorage(saved.url);
  if(savedUrl) $("notifyUrl").value=savedUrl;
  if(saved.address) $("notifyAddress").value=saved.address;
  if(Array.isArray(saved.events)){
    document.querySelectorAll("[data-notify-event]").forEach(el=>{
      el.checked=saved.events.includes(el.dataset.notifyEvent);
    });
  }
  if(saved.subscriptionId){
    notifyState={kind:"ok",msgKey:"notifySaved",id:String(saved.subscriptionId),
      backend:notifyUrlForStorage(saved.subscriptionBackend)
        ||notifyUrlForStorage(saved.backend)||BACKEND_DEFAULT,
      url:notifyDisplayUrlForStorage(saved.subscriptionUrl)
        ||savedUrl||""};
  }
  renderNotifyStatus();
}
$("notifyForm").addEventListener("submit",notifySubscribe);
$("notifyForm").addEventListener("input",e=>{
  if(e.target.classList){ e.target.classList.remove("invalid");
    e.target.removeAttribute&&e.target.removeAttribute("aria-invalid"); }
  const errId=e.target.dataset&&e.target.dataset.notifyEvent
    ?"notifyEventsErr":e.target.id?e.target.id+"Err":null;
  const errEl=errId?$(errId):null;
  if(errEl){ errEl.hidden=true; errEl.textContent="";
    delete errEl.dataset.i18n; }
  saveNotifyDraft();
});
$("notifyMine").addEventListener("click",async()=>{
  if(!account&&!(await connect())) return;
  $("notifyAddress").value=account; saveNotifyDraft();
});

/* ================= language ================= */
function applyLang(next,persist=true){
  const msRows=collectMilestones();
  lang=next;
  /* Only an explicit pick is stored; the first visit is English. */
  if(persist){ try{ localStorage.setItem(LANG_KEY,lang); }catch(e){} }
  document.documentElement.lang=lang==="zh"?"zh-CN":"en";
  updateDocumentTitle();
  document.querySelectorAll("[data-i18n]").forEach(el=>{ el.textContent=t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-html]").forEach(el=>{ el.innerHTML=t(el.dataset.i18nHtml); });
  document.querySelectorAll("[data-i18n-ph]").forEach(el=>{ el.placeholder=t(el.dataset.i18nPh); });
  document.querySelectorAll("[data-i18n-aria]").forEach(el=>{ el.setAttribute("aria-label",t(el.dataset.i18nAria)); });
  document.querySelectorAll("[data-i18n-tip]").forEach(el=>{ el.setAttribute("data-tip",t(el.dataset.i18nTip)); el.setAttribute("aria-label",t(el.dataset.i18nTip)); });
  const meta=$("metaDesc"); if(meta) meta.setAttribute("content",t("metaDesc"));
  for(const [id,key] of [["ogTitle","ogTitle"],["twitterTitle","ogTitle"],
      ["ogDesc","ogDesc"],["twitterDesc","ogDesc"]]){
    const el=$(id); if(el) el.setAttribute("content",t(key));
  }
  $("langEn").classList.toggle("on",lang==="en");
  $("langEn").setAttribute("aria-pressed",lang==="en");
  $("langZh").classList.toggle("on",lang==="zh");
  $("langZh").setAttribute("aria-pressed",lang==="zh");
  fillWindows(); fillBoardFilters(); fillMineFilters();
  if(msRows.length) renderMilestoneEditor(msRows);
  lastBannerHtml=null; lastPendingTxHtml=null;   // re-render banner labels in the new language
  if(pending&&pendingLabelKey)
    $("pendingText").textContent=t(pendingLabelKey);
  /* Busy buttons keep their busy label instead of snapping back to
     the idle data-i18n text mid-flight. */
  for(const key of refreshingSections){
    const b=$(key+"Refresh"); if(b) b.textContent=t("loading"); }
  if(cache.seller&&cache.seller.loading)
    $("sellerBtn").textContent=t("loading");
  if(notifyBusyKind==="subscribe")
    $("notifyBtn").textContent=t("notifySubscribing");
  renderWallet(); renderAllFromCache(); updateMilestoneSum(); validateCreate(false);
  renderPriceGuidance();
  renderRecommendations();
  renderDraftNote();
  scheduleSellerInline();
}
$("langEn").addEventListener("click",()=>applyLang("en"));
$("langZh").addEventListener("click",()=>applyLang("zh"));

/* ================= load / init ================= */
function renderAllFromCache(){
  const focusDesc=captureFocus();
  const createBtn=$("createBtn"); if(createBtn) setBusyDisabled(createBtn,writeBlocked());
  renderWallet();
  renderStats(); renderClaimable(); renderBoard(); renderMine(); renderSettled(); renderActivity(); renderSeller();
  renderShared(); renderDemo(); renderNotifyStatus(); renderReceipt();
  renderNavBadge(); renderUpdated(); renderErrorBanner(); renderPendingTx();
  renderVersionBanner(); renderConnectionBanner();
  renderTxHistory();
  updateWriteBlockedReasons();
  updateStickyOffsets();
  restoreFocus(focusDesc);
}
let loadAllBusy=false;
async function loadAll(quiet=false){
  if(loadAllBusy) return false;
  loadAllBusy=true;
  try{
    /* Two waves, not six sections at once: stats+board first
       (what the landing view shows), then the rest. Settled then
       reuses the board read instead of its own get_deals. */
    /* Until the activity feed has data once, it loads in the
       first wave: queued behind every other section's reads on a
       slow network, it was the one panel that never landed. */
    const activityFirst=!cache.activity||!cache.activity.length;
    const wave1=await Promise.allSettled(activityFirst
      ?[loadStats(),loadBoard(),loadActivity()]
      :[loadStats(),loadBoard()]);
    const wave2=await Promise.allSettled(activityFirst
      ?[loadMine(),loadSettled(),loadClaimable()]
      :[loadMine(),loadSettled(),loadActivity(),loadClaimable()]);
    const results=[...wave1,...wave2];
    const anyFailed=results.some(r=>(r.status==="rejected"
      &&!isAbortLikeError(r.reason))||r.value===false);
    /* Only visible sections (stats/board/mine) can raise the
       banner: settled/activity are secondary panels, and their
       failure must not pop a load-failure banner over a page
       that is showing fine. A visible failure gets one quiet
       auto-retry round first -- on a slow network a single
       dropped read was raising the banner even though the
       retry seconds later succeeds. */
    const visibleFailed=()=>["stats","board","mine"]
      .filter(k=>loadErr[k]);
    if(visibleFailed().length&&!quiet){
      await new Promise(r=>setTimeout(r,2500));
      const retry={stats:loadStats,board:loadBoard,mine:loadMine};
      await Promise.allSettled(visibleFailed().map(k=>retry[k]()));
    }
    const failed=visibleFailed().length>0;
    if(failed&&!quiet){
      toast(t("toastLoadFail"),true);
      showErrorBanner(t("toastLoadFail"),()=>loadAll(),"load",{msgKey:"toastLoadFail"});
    }
    if(!failed&&!quiet) clearErrorBanner("load");
    return !anyFailed;
  }finally{ loadAllBusy=false; }
}
/* Inline SVG favicon. The single-file build forbids link tags in the
   markup (external-resource guard), so inject a data-URI one here. */
(function(){
  try{
    const svg="<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>"
      +"<rect width='64' height='64' rx='14' fill='#07090d'/>"
      +"<text x='32' y='44' font-size='36' text-anchor='middle' fill='#c9a45c' font-family='Georgia,serif'>§</text></svg>";
    const link=document.createElement("link");
    link.rel="icon"; link.type="image/svg+xml";
    link.href="data:image/svg+xml,"+encodeURIComponent(svg);
    document.head.appendChild(link);
  }catch(e){}
})();
$("contractAddr").textContent=CONTRACT;
$("explorerLink").href=`${EXPLORER}/address/${CONTRACT}`;
$("faucetLink").href=FAUCET;
$("copyContract").addEventListener("click",async()=>{
  let ok=true;
  try{ await navigator.clipboard.writeText(CONTRACT); }
  catch(e){
    const ta=document.createElement("textarea");
    ta.value=CONTRACT; document.body.appendChild(ta); ta.select();
    ok=document.execCommand("copy"); ta.remove();
  }
  toast(ok?t("copied"):CONTRACT,!ok);
});
initNotify();
/* Restore board / My Deals filters from the URL before the first
   fill/render, so a shared or bookmarked filtered view opens as
   it was left. */
applyFilterState(parseFilterQuery(location.search));
applyLang(lang,false);
restoreCreateDraft();
applyView(false);
renderAllFromCache();
loadAll();
handleDealHash(true);
/* Restore a broadcast-but-unverified transaction from before the
   reload: hash link back on screen, polling resumed, new writes
   blocked until it resolves. */
restorePendingTx();
/* wallet extensions sometimes inject after first paint; re-check the
   connect button label so it does not stay on "No wallet found" */
setTimeout(renderWallet,1200);
/* True refresh: re-read the chain every 30s so new deals, state
   changes and the pending-action badge appear without a manual
   reload. Skipped while a transaction or dialog is in flight, while
   the tab is hidden, or while the user is typing in a form field —
   never re-render under the user's hands. Failures keep stale data
   and mark it stale instead of raising a banner every cycle. */
setInterval(async()=>{
  if(pending||actionBusy||document.hidden||$("modalBg").classList.contains("show")||$("walletModalBg").classList.contains("show")) return;
  const ae=document.activeElement;
  if(ae&&["INPUT","TEXTAREA","SELECT"].includes(ae.tagName)
      &&ae.id!=="boardQuery"&&ae.id!=="mineQuery") return;
  const focusDesc=captureFocus();
  await loadAll(true);
  if(account&&chainOk) await refreshBalance();
  if(sharedId!==null&&cache.shared&&cache.shared.deal) await loadShared(sharedId,false);
  renderUpdated();
  restoreFocus(focusDesc);
},30000);
/* Balance polling on its own shorter cycle: funds arriving (a release
   or refund landing) show up without a manual refresh, and unlike
   the section refresh this is safe while typing or a dialog is open
   because it only repaints the wallet chip and balance hints. */
setInterval(()=>{
  if(document.hidden||!account||!chainOk) return;
  refreshBalance();
},15000);
/* Refresh restore: a persisted signed session reconnects the
   same account without a new signature, but only after
   eth_accounts confirms the wallet still selects exactly that
   account (no popup, no eth_requestAccounts). A different
   selected account clears the record and stays disconnected —
   switching accounts always requires a fresh personal_sign. */
async function restoreWalletSession(){
  const saved=storedWalletSession();
  if(!saved||account||connecting) return false;
  await collectWallets(600);
  const candidates=walletCandidates();
  let candidate=saved.rdns
    ?candidates.find(w=>w.rdns===saved.rdns)||null:null;
  if(!candidate&&candidates.length===1) candidate=candidates[0];
  if(!candidate) return false;   // wallet not present yet; keep record
  let accounts=null;
  try{ accounts=await candidate.provider.request({method:"eth_accounts"}); }
  catch(e){ return false; }
  if(!accounts||!sameAddr(accounts[0],saved.account)){
    clearWalletSession();   // account switched: must sign in again
    return false;
  }
  activeProvider=candidate.provider;
  activeWalletRdns=candidate.rdns;
  walletSessionActive=true;
  bindWalletEvents(candidate.provider);
  account=saved.account;
  const hex=await currentChainHex();
  chainOk=!!hex&&parseInt(hex,16)===CHAIN_ID;
  writeClient=chainOk?createClient({chain:studioDevnet,account,
    provider:candidate.provider}):null;
  if(!$("notifyAddress").value) $("notifyAddress").value=account;
  await refreshBalance();
  cache.mine=null; loadMine(); renderAllFromCache();
  return true;
}
void restoreWalletSession();
window.__aeReady=true;
clearTimeout(window.__aeBootTimer);
