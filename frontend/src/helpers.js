/* ================= helpers ================= */
const $=id=>document.getElementById(id);
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const short=a=>typeof a==="string"&&a.length>12?a.slice(0,6)+"…"+a.slice(-4):(typeof a==="string"&&a?a:"—");
/* Text length in code points, the unit the contract counts
   (Python len): an astral character (most emoji) is one
   character there but two UTF-16 units in String.length, so
   counting .length would refuse text the contract accepts
   and report counters that run ahead of the real limit. */
const charCount=s=>[...String(s??"")].length;
const isAddr=a=>typeof a==="string"&&/^0x[0-9a-fA-F]{40}$/.test(a.trim());
const sameAddr=(a,b)=>typeof a==="string"&&typeof b==="string"&&!!a&&!!b&&a.toLowerCase()===b.toLowerCase();
const isZero=a=>!a||sameAddr(a,ZERO);
/* Accounts named by a wallet_requestPermissions result: the
   eth_accounts permission's restrictReturnedAccounts caveat is
   the account list the user just picked in the wallet popup. */
function permissionAccounts(perms){
  const out=[];
  for(const p of Array.isArray(perms)?perms:[]){
    if(!p||p.parentCapability!=="eth_accounts") continue;
    for(const c of Array.isArray(p.caveats)?p.caveats:[]){
      if(!c||(c.type!=="restrictReturnedAccounts"
          &&c.type!=="filterResponse")) continue;
      for(const a of Array.isArray(c.value)?c.value:[])
        if(isAddr(a)&&!out.some(x=>sameAddr(x,a))) out.push(a);
    }
  }
  return out;
}
/* A request cancelled because the user switched views (or a newer
   load superseded it) surfaces as an AbortError, a DOMException
   code 20, an HTTP status 0, or one of those wrapped as `cause` /
   `response` by the transport. That is navigation, not a failure:
   callers must not raise a toast/banner or mark a section failed
   for it. Message matching stays narrow (fetch-abort phrasing and
   an explicit status 0) so a contract revert mentioning "abort"
   is never swallowed. */
function isAbortLikeError(e,depth=0){
  if(!e||depth>4) return false;
  if(e.name==="AbortError"||e.code===20||e.code==="ABORT_ERR")
    return true;
  if(e.status===0||e.statusCode===0) return true;
  if(e.response&&(e.response.status===0
      ||e.response.statusCode===0)) return true;
  const msg=String(e.message||e.shortMessage||"");
  if(/user aborted|signal is aborted|request aborted|err_aborted|aborted without reason/i.test(msg)
      ||/\bstatus[:\s]+0\b/i.test(msg)) return true;
  return isAbortLikeError(e.cause,depth+1);
}
function isTransientReadError(e,depth=0){
  if(!e||depth>4||isAbortLikeError(e)) return false;
  const st=e.status??e.statusCode??(e.response&&(e.response.status??e.response.statusCode));
  if(st===403||st===408||st===429||(typeof st==="number"&&st>=500)) return true;
  const msg=String(e.message||e.shortMessage||e.details||"");
  if(/read timeout|timed? ?out|network|fetch failed|failed to fetch|load failed|http request failed|request failed|err_network|econnreset|econnrefused|socket|gateway|service unavailable|too many requests|rate limit|temporarily unavailable|\b(403|408|429|500|502|503|504)\b/i.test(msg)) return true;
  return isTransientReadError(e.cause,depth+1);
}
const nowSec=()=>Math.floor(Date.now()/1000);
/* "/" focuses the board search (the GitHub shape) -- but only
   when it cannot be text the user is typing: no modifiers, no
   IME composition, and focus not already in an editable field.
   Dialogs are the caller's check (app.js owns their state). */
function isSearchShortcut(e){
  if(!e||e.key!=="/"||e.ctrlKey||e.metaKey||e.altKey) return false;
  if(e.isComposing||e.keyCode===229) return false;
  const target=e.target||{};
  const tag=String(target.tagName||"").toUpperCase();
  if(tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT") return false;
  if(target.isContentEditable) return false;
  return true;
}
/* Transport error text as shown in a banner/toast: the SDK's
   sanitizeErrorMessage rules, mirrored -- an RPC or wallet
   failure can embed the endpoint URL (provider key in its
   path/query), a credential pair (plain, JSON, or the
   double-encoded {\"apiKey\":\"...\"} spelling), an
   Authorization/Cookie header, a labelled mnemonic or 0x
   private key, a JWT or a PEM block, and the banner is
   exactly what a user screenshots for support. Scheme and
   host stay (the diagnostically useful part); a bare 0x
   hash stays so a broadcast outcome can be tracked.
   One line, capped, never splitting a surrogate pair. */
function sanitizeErrorText(value){
  let raw=String(value??"");
  if(raw.length>2048) raw=raw.slice(0,2048);
  const pairKey="[\\w-]*(?:api[_-]?key|apikey|access[_-]?token"
    +"|refresh[_-]?token|auth[_-]?token|authorization|cookie"
    +"|session(?:[_-]?id)?|token|secret|password|passwd"
    +"|passphrase|private[_-]?key|signature|sig)[\\w-]*";
  const text=raw
    .replace(/[\u0000-\u001f\u007f]+/g," ")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
      "[redacted]")
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>\])}]+/gi,match=>{
      let suffix="",candidate=match;
      while(/[.,;:!?]$/.test(candidate)){
        suffix=candidate.slice(-1)+suffix;
        candidate=candidate.slice(0,-1);
      }
      let url;
      try{ url=new URL(candidate); }
      catch(e){ return "[redacted]"+suffix; }
      const secretPart=!!(url.username||url.password||url.search
        ||url.hash||(url.pathname&&url.pathname!=="/"));
      return url.protocol+"//"+url.host
        +(secretPart?"/[redacted]":"")+suffix;
    })
    .replace(/\b(authorization\s*[:=]\s*)[^\s,;]+(?:\s+[^\s,;]+)?(?:\s*,\s*[\w-]+=(?:"[^"]*"|[^\s,;]+))*/gi,
      "$1[redacted]")
    .replace(/\b((?:set-)?cookie\s*[:=]\s*)(?:[^\s;=]+=[^\s;]*;?\s*)+/gi,
      "$1[redacted] ")
    .replace(new RegExp("(\\\\\")("+pairKey+")(\\\\\")(\\s*:\\s*)"
      +"(\\\\\")(?:\\\\.|[^\"\\\\])*(\\\\\")","gi"),
      "$1$2$3$4$5[redacted]$6")
    .replace(new RegExp("([\"']?)("+pairKey+")\\1(\\s*[:=]\\s*)"
      +"(\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|(?!\\[redacted\\])[^\\s&,;\\]}]+)","gi"),
      (match,quote,key,separator,val)=>{
        const q=val.startsWith('"')||val.startsWith("'")?val[0]:"";
        return quote+key+quote+separator+q+"[redacted]"+q;
      })
    .replace(/\b(mnemonic|seed\s+phrase|seed)(\s*[:=]\s*|\s+is\s+)(?:"[^"]*"|'[^']*'|[a-z]+(?:\s+[a-z]+){2,23}|\S+)/gi,
      "$1$2[redacted]")
    .replace(/\b(password|passwd|passphrase|secret|token|private[ _-]?key|signing[ _-]?key|api[ _-]?key)\s+is\s+\S+/gi,
      "$1 is [redacted]")
    .replace(/\b(key)(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!\[redacted\])[^\s&,;\]}]+)/gi,
      (match,key,separator,val)=>{
        const q=val.startsWith('"')||val.startsWith("'")?val[0]:"";
        return key+separator+q+"[redacted]"+q;
      })
    .replace(/\b(private[ _-]?key|signing[ _-]?key)(\s*[:=]\s*|\s+)0x[0-9a-fA-F]{64}\b/gi,
      "$1$2[redacted]")
    .replace(/(?<![\w./-])((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^\s'"<>\])}]*)?(?:\?[^\s'"<>\])}]*)?/gi,
      (match,host)=>match.length>host.length
        ?host+"/[redacted]":match)
    .replace(/\b(bearer|basic)\s+\S+/gi,"$1 [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){0,2}\b/g,
      "[redacted]")
    /* Bare credentials in a provider's own format (the
       backend's round-63 rules, mirrored): an upstream
       failure quoting the key it rejected served it
       verbatim in the banner a user screenshots. A
       publishable key (pk_live_...) stays readable, and
       the bare-hex floor is 48 -- this service's own
       generated webhook secret -- while the 0x-prefixed
       transaction hash still stays for tracking. */
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,"[redacted]")
    .replace(/\bwhsec_[A-Za-z0-9]{16,}\b/g,"[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,"[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,"[redacted]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,"[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,"[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g,"[redacted]")
    .replace(/\bglpat-[0-9A-Za-z_-]{20,}\b/g,"[redacted]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,"[redacted]")
    /* The same bare-format rule for the other issuers an
       agent stack quotes back at its caller (npm, Hugging
       Face, Shopify, SendGrid, DigitalOcean, Groq, xAI,
       Perplexity, Linear, Supabase, Square, a Google OAuth
       access token): distinctive prefix plus the issuer's
       own body length, so prose naming the prefix stays
       readable. Mirrors the SDK sanitiser. */
    .replace(/\bnpm_[A-Za-z0-9]{36,}\b/g,"[redacted]")
    .replace(/\bhf_[A-Za-z0-9]{34,}\b/g,"[redacted]")
    .replace(/\bshp(?:at|ss|ca|pa)_[0-9a-fA-F]{32,}\b/g,"[redacted]")
    .replace(/\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,"[redacted]")
    .replace(/\bdop_v1_[0-9a-fA-F]{64}\b/g,"[redacted]")
    .replace(/\bgsk_[A-Za-z0-9]{40,}\b/g,"[redacted]")
    .replace(/\bxai-[A-Za-z0-9]{40,}\b/g,"[redacted]")
    .replace(/\bpplx-[A-Za-z0-9]{40,}\b/g,"[redacted]")
    .replace(/\blin_api_[A-Za-z0-9]{40,}\b/g,"[redacted]")
    .replace(/\bsbp_[0-9a-fA-F]{40,}\b/g,"[redacted]")
    .replace(/\bsq0(?:atp|csp)-[A-Za-z0-9_-]{20,}\b/g,"[redacted]")
    .replace(/\bya29\.[A-Za-z0-9_-]{20,}\b/g,"[redacted]")
    .replace(/\b[0-9a-fA-F]{48,}\b/g,"[redacted]")
    .replace(/\s+/g," ").trim();
  if(text.length<=512) return text;
  let cut=509;
  const code=text.charCodeAt(cut-1);
  if(code>=0xd800&&code<=0xdbff) cut-=1;
  return text.slice(0,cut).trimEnd()+"...";
}
/* Webhook form URLs (receiver, backend base): http(s) only,
   no credentials -- the empty userinfo spelling included --
   no fragment marker, no port 0, LDH host labels (localhost,
   a single intranet label and IP literals stay valid), and
   no whitespace/control/backslash the URL parser would
   silently rewrite into a different endpoint than the one
   typed. A backend base also refuses a query, which cannot
   have /api/webhooks appended to it; a receiver URL may
   legitimately carry a query token. Returns the normalized
   URL or null. */
function checkNotifyUrl(raw,base=false){
  const text=String(raw||"").trim();
  if(!text||/[\s\u0000-\u001f\u007f]/.test(text)
      ||text.includes("\\")||text.includes("#")) return null;
  let u;
  try{ u=new URL(text); }catch(e){ return null; }
  if(u.protocol!=="https:"&&u.protocol!=="http:") return null;
  const authority=text.slice(text.indexOf("://")+3)
    .split(/[/?#]/,1)[0];
  if(u.username||u.password||authority.includes("@")) return null;
  if(base&&u.search) return null;
  if(u.port&&Number(u.port)===0) return null;
  if(!u.hostname.startsWith("[")){
    const host=u.hostname.replace(/\.$/,"");
    if(!host||host.length>253||host.split(".").some(label=>
      !label||label.length>63
      ||!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)))
      return null;
  }
  return u.toString();
}
/* What of a typed notify URL may rest in localStorage: a
   receiver URL can carry a query token (and a pasted one
   userinfo), which is credential-equivalent -- the signing
   secret and API key are never stored, and neither is this.
   A plain or still-being-typed URL without query, fragment
   or authority "@" is kept as typed; anything carrying one
   stores as empty, so a reload asks for it again instead of
   silently restoring (or subscribing) a stripped spelling. */
function notifyUrlForStorage(raw){
  const text=String(raw||"").trim();
  if(!text||text.includes("?")||text.includes("#")) return "";
  const authority=/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(text);
  if(authority&&authority[1].includes("@")) return "";
  return text;
}
/* A standing subscription's URL as persisted for display:
   origin and path only, never the query/fragment/userinfo
   a receiver token rides in. Deleting uses the id and the
   backend base, not this copy. */
function notifyDisplayUrlForStorage(raw){
  try{
    const u=new URL(String(raw||"").trim());
    if(u.protocol!=="https:"&&u.protocol!=="http:") return "";
    return u.origin+u.pathname;
  }catch(e){ return ""; }
}

/* ---- EIP-55 checksum addresses ----
   Keccak-256 (not SHA3) implemented over BigInt lanes, so a mixed-case
   address can be verified locally: one wrong-case letter means a
   mistyped or corrupted address, and funds would go to a stranger.
   All-lower / all-upper addresses carry no checksum and are accepted,
   with the checksummed form shown back to the user. */
const KECCAK_RC=[0x0000000000000001n,0x0000000000008082n,0x800000000000808an,
  0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,
  0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,
  0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,
  0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,
  0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,
  0x8000000080008008n];
const KECCAK_ROT=[0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const KECCAK_PI=[0,10,20,5,15,16,1,11,21,6,7,17,2,12,22,23,8,18,3,13,14,24,9,19,4];
const MASK64=(1n<<64n)-1n;
function keccakF(st){
  const rot=(v,n)=>n===0?v:(((v<<BigInt(n))|(v>>BigInt(64-n)))&MASK64);
  for(let round=0;round<24;round++){
    const c=[],d=[];
    for(let x=0;x<5;x++) c[x]=st[x]^st[x+5]^st[x+10]^st[x+15]^st[x+20];
    for(let x=0;x<5;x++) d[x]=c[(x+4)%5]^rot(c[(x+1)%5],1);
    for(let i=0;i<25;i++) st[i]^=d[i%5];
    const b=new Array(25).fill(0n);
    for(let i=0;i<25;i++) b[KECCAK_PI[i]]=rot(st[i],KECCAK_ROT[i]);
    for(let y=0;y<5;y++) for(let x=0;x<5;x++){
      const i=x+5*y;
      st[i]=b[i]^((~b[((x+1)%5)+5*y])&b[((x+2)%5)+5*y])&MASK64;
    }
    st[0]^=KECCAK_RC[round];
  }
}
function keccak256Hex(text){
  const bytes=[...new TextEncoder().encode(text)];
  const rate=136, st=new Array(25).fill(0n);
  bytes.push(0x01);
  while(bytes.length%rate!==rate-1) bytes.push(0);
  bytes.push(0x80);
  for(let off=0;off<bytes.length;off+=rate){
    for(let i=0;i<rate;i++){
      const lane=Math.floor(i/8);
      st[lane]^=BigInt(bytes[off+i])<<BigInt(8*(i%8));
    }
    keccakF(st);
  }
  let out="";
  for(let i=0;i<32;i++)
    out+=Number((st[Math.floor(i/8)]>>BigInt(8*(i%8)))&0xffn)
      .toString(16).padStart(2,"0");
  return out;
}
function toChecksumAddress(addr){
  const lower=String(addr||"").trim().toLowerCase().replace(/^0x/,"");
  if(!/^[0-9a-f]{40}$/.test(lower)) return null;
  const hash=keccak256Hex(lower);
  let out="0x";
  for(let i=0;i<40;i++)
    out+=parseInt(hash[i],16)>=8?lower[i].toUpperCase():lower[i];
  return out;
}
/* "valid" = checksum present and correct, "plain" = no checksum
   casing to check, "invalid" = mixed case that fails the checksum. */
function checksumStatus(addr){
  const a=String(addr||"").trim();
  if(!isAddr(a)) return "invalid";
  const body=a.slice(2);
  if(body===body.toLowerCase()||body===body.toUpperCase()) return "plain";
  return toChecksumAddress(a)===a?"valid":"invalid";
}

/* ---- stored-text checks: mirror of the contract's text rules ----
   Title, criteria, notes and reasons are stored on-chain and read
   back by the other party and the validators. Two contract rules
   run here before signing so the user fixes the field instead of
   paying for a revert:
   - substantive text: at least one character that is neither
     whitespace nor a zero-width/format control. Text made only of
     invisible characters reads as empty everywhere it is shown.
   - no bidirectional/format controls (bidi overrides/isolates,
     zero-width space, word joiner, soft hyphen, BOM, tag
     characters, C0/C1 controls other than tab/newline): they can
     visually reorder or invisibly split stored text. The two
     joiners real text needs (U+200C/U+200D) stay allowed, exactly
     as on-chain. CRLF/CR line endings normalize to LF first, as
     the contract does, so a Windows paste is not an attack. */
const REJECTED_FORMAT_CONTROLS=/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\u2800\u3164\uffa0\ufffc\ufeff\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u{e0001}\u{e0020}-\u{e007f}]/u;
const INVISIBLE_TEXT_CHARS=/[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\u2800\u3164\uffa0\ufffc\ufeff\u0000-\u001f\u007f-\u009f\ufe00-\ufe0f\u{e0001}\u{e0020}-\u{e007f}]/gu;
function hasSubstantiveText(value){
  return String(value??"").replace(/\r\n?/g,"\n")
    .replace(INVISIBLE_TEXT_CHARS,"").length>0;
}
function hasFormatControls(value){
  return REJECTED_FORMAT_CONTROLS.test(
    String(value??"").replace(/\r\n?/g,"\n"));
}
/* null when the field may be sent, else "invisible" (required
   field with no substantive text) or "format" (rejected controls
   present). Optional fields mirror the contract: invisible-only
   optional text is stored as empty, so only substantive optional
   text is checked for format controls. */
function textFieldProblem(value,required=true){
  if(!hasSubstantiveText(value)) return required?"invisible":null;
  if(hasFormatControls(value)) return "format";
  return null;
}

/* ---- delivery URL: a line-for-line mirror of the contract check ----
   Validators fetch this URL, so the contract demands a public https
   host: no embedded credentials, no whitespace/control characters, no
   localhost or private/link-local IP literal, no decimal/hex single-
   number IP spellings, no leading-zero octets. Mirroring it here
   means the user learns about a bad link before signing, with the
   same reason the contract would give. Returns {ok,url} or
   {ok:false,code} where code names the i18n message. */
/* Trim exactly what the contract trims (Python whitespace), no
   more: String.trim also removes U+FEFF, which the contract
   keeps and then rejects as a format control -- trimming it
   here would render a stored BOM-prefixed URL as a live link
   and accept a delivery link in a form the contract refuses. */
const CONTRACT_TRIM=/^[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
function checkDeliveryUrl(value){
  const url=String(value??"").replace(CONTRACT_TRIM,"");
  if(!url) return {ok:false,code:"errUrlEmpty"};
  if(charCount(url)>500) return {ok:false,code:"errUrlTooLong"};
  /* Format controls first, as on-chain: a BOM-prefixed link is
     a format-control refusal, not an https-scheme one. */
  if(hasFormatControls(url))
    return {ok:false,code:"errTextFormatControls"};
  if(!url.startsWith("https://")) return {ok:false,code:"errUrlHttps"};
  for(const ch of url){
    const c=ch.codePointAt(0);
    if(c<=32||c===127) return {ok:false,code:"errUrlWhitespace"};
  }
  let authority=url.slice("https://".length);
  for(const sep of ["/","?","#"]){
    const cut=authority.indexOf(sep);
    if(cut>=0) authority=authority.slice(0,cut);
  }
  if(!authority) return {ok:false,code:"errUrlHost"};
  if(authority.includes("@")) return {ok:false,code:"errUrlCredentials"};
  const badPort=port=>port===""||!/^\d+$/.test(port)||port.length>5
    ||Number(port)<1||Number(port)>65535;
  if(authority.startsWith("[")){
    const end=authority.indexOf("]");
    if(end<0) return {ok:false,code:"errUrlMalformed"};
    const host=authority.slice(1,end).toLowerCase();
    const rest=authority.slice(end+1);
    if(rest&&(!rest.startsWith(":")||badPort(rest.slice(1))))
      return {ok:false,code:"errUrlMalformed"};
    if(host.includes(".")) return {ok:false,code:"errUrlPublic"};
    if((host.match(/::/g)||[]).length>1) return {ok:false,code:"errUrlMalformed"};
    let groups;
    if(host.includes("::")){
      const [left,right]=host.split("::");
      const lg=left?left.split(":"):[], rg=right?right.split(":"):[];
      const missing=8-lg.length-rg.length;
      if(missing<1) return {ok:false,code:"errUrlMalformed"};
      groups=[...lg,...Array(missing).fill("0"),...rg];
    }else groups=host.split(":");
    if(groups.length!==8||groups.some(g=>!/^[0-9a-f]{1,4}$/.test(g)))
      return {ok:false,code:"errUrlMalformed"};
    const v=groups.map(g=>parseInt(g,16));
    if((v[0]&0xe000)!==0x2000) return {ok:false,code:"errUrlPublic"};
    if(v[0]===0x2001&&(v[1]===0xdb8||v[1]===0)) return {ok:false,code:"errUrlPublic"};
    if(v[0]===0x2002) return {ok:false,code:"errUrlPublic"};
    return {ok:true,url};
  }
  if((authority.match(/:/g)||[]).length>1) return {ok:false,code:"errUrlMalformed"};
  let host=authority;
  if(authority.includes(":")){
    const [h,port]=authority.split(":");
    if(badPort(port)) return {ok:false,code:"errUrlMalformed"};
    host=h;
  }
  host=host.toLowerCase().replace(/\.+$/,"");
  if(!host||host.length>253) return {ok:false,code:"errUrlMalformed"};
  if(/^\d+$/.test(host)||host.startsWith("0x"))
    return {ok:false,code:"errUrlPublic"};
  const parts=host.split(".");
  if(parts.length===4&&parts.every(p=>/^\d+$/.test(p))){
    if(parts.some(p=>p.length>1&&p.startsWith("0")))
      return {ok:false,code:"errUrlMalformed"};
    const o=parts.map(Number);
    if(o.some(x=>x>255)) return {ok:false,code:"errUrlMalformed"};
    const [a,b,c]=o;
    if([0,10,127].includes(a)||a>=224
      ||(a===100&&b>=64&&b<=127)||(a===169&&b===254)
      ||(a===172&&b>=16&&b<=31)
      ||(a===192&&b===0&&(c===0||c===2))
      ||(a===192&&b===88&&c===99)||(a===192&&b===168)
      ||(a===198&&(b===18||b===19))
      ||(a===198&&b===51&&c===100)||(a===203&&b===0&&c===113))
      return {ok:false,code:"errUrlPublic"};
    return {ok:true,url};
  }
  if(parts.length<2) return {ok:false,code:"errUrlPublic"};
  if(["local","internal","home","lan","corp","intranet","onion",
      "localhost","invalid","example","test"].includes(parts[parts.length-1]))
    return {ok:false,code:"errUrlPublic"};
  for(const label of parts){
    if(!label||label.length>63||label.startsWith("-")||label.endsWith("-")
      ||!/^[a-z0-9-]+$/.test(label))
      return {ok:false,code:"errUrlMalformed"};
  }
  if(/^\d+$/.test(parts[parts.length-1])) return {ok:false,code:"errUrlMalformed"};
  return {ok:true,url};
}

/* ---- extra evidence pages + file commitments (optional) ----
   Mirrors of the contract's submit_delivery_with_evidence inputs:
   up to 4 extra public https pages (each validated exactly like the
   primary delivery URL, no repeats of the primary or each other)
   and up to 5 file commitments pinned by name + SHA-256 (name is a
   portable file name of at most 120 characters (no path
   separators, no Windows-invalid or alternate-data-stream
   characters, no reserved device name, no trailing dot,
   interface 31), hash is 64 hex characters, names --
   judged in canonical Unicode form and by Unicode case
   folding -- and hashes unique). The dialog
   collects both as one entry per line; blank lines are ignored.
   Parsers return {ok,...} or {ok:false,code,line,sub} where code
   (and sub, for a URL sub-reason) name the i18n message and line is
   the 1-based line in the textarea that needs fixing. */
const MAX_EXTRA_EVIDENCE_PAGES=4;
const MAX_DELIVERY_FILES=5;
const MAX_FILE_NAME_CHARS=120;
function evidenceLines(text){
  return String(text??"").split(/\r?\n/)
    .map((raw,i)=>({text:raw.trim(),line:i+1}))
    .filter(entry=>entry.text!=="");
}
/* Canonical spelling of a validated delivery URL, for
   duplicate detection only -- the contract's
   _url_duplicate_key, mirrored: host case, a trailing dot
   on the host, the default HTTPS port (any zero-padded
   spelling), an empty path, an empty query marker and a
   fragment do not name a different page, so
   https://EXAMPLE.com./work#top repeats
   https://example.com:443/work and the contract rejects
   the pair. Exact-string comparison here waved that pair
   through to a signing that could only revert. Neither do
   the spellings a fetcher normalises before requesting
   anything (interface 26): dot segments, a percent-encoded
   unreserved character (an encoded reserved character
   stays encoded, uppercased), or IPv6 compression. The
   internationalised spellings fetch the same way
   (interface 31): a non-ASCII path or query character is
   requested as its UTF-8 percent-encoding (composed and
   decomposed spellings encode differently and stay
   distinct -- a URL is not rewritten to NFC), a literal
   character the fetch layer percent-encodes names its
   escape, a stray percent sign is requested as %25, and
   a backslash in the path is a separator (in the query
   it is data, spelled as its escape). Path and query
   otherwise keep their exact spelling; the stored URL
   is never rewritten. */
function urlDuplicateKey(url){
  const rest=url.slice("https://".length).split("#")[0];
  let authority=rest,suffix="";
  for(const sep of ["/","?"]){
    const cut=rest.indexOf(sep);
    if(cut>=0&&(!suffix||cut<authority.length)){
      authority=rest.slice(0,cut); suffix=rest.slice(cut);
    }
  }
  if(!suffix) suffix="/";
  else if(suffix.startsWith("?")) suffix="/"+suffix;
  /* An empty query marker names no query; a question mark
     inside a standing query is data. */
  if(suffix.includes("?")&&suffix.split("?")[1]==="")
    suffix=suffix.slice(0,-1)||"/";
  const querySplit=suffix.indexOf("?");
  suffix=querySplit>=0
    ?suffix.slice(0,querySplit).replace(/\\/g,"/")
      +suffix.slice(querySplit)
    :suffix.replace(/\\/g,"/");
  let canonical="";
  for(let i=0;i<suffix.length;){
    const hex=suffix.slice(i+1,i+3);
    if(suffix[i]==="%"&&/^[0-9a-fA-F]{2}$/.test(hex)){
      const byte=parseInt(hex,16);
      const ch=String.fromCharCode(byte);
      canonical+=byte<128&&/[A-Za-z0-9\-._~]/.test(ch)
        ?ch:"%"+hex.toUpperCase();
      i+=3;
    }else if(suffix[i]==="%"){
      canonical+="%25"; i+=1;
    }else{
      const ch=String.fromCodePoint(suffix.codePointAt(i));
      if(ch.codePointAt(0)>127){
        for(const byte of new TextEncoder().encode(ch))
          canonical+="%"+byte.toString(16).toUpperCase()
            .padStart(2,"0");
      }else if('"<>`^{}|\\'.includes(ch)){
        canonical+="%"+ch.charCodeAt(0).toString(16)
          .toUpperCase().padStart(2,"0");
      }else canonical+=ch;
      i+=ch.length;
    }
  }
  suffix=canonical;
  const queryAt=suffix.indexOf("?");
  let path=queryAt>=0?suffix.slice(0,queryAt):suffix;
  const query=queryAt>=0?suffix.slice(queryAt):"";
  const segments=[""];
  const parts=path.split("/").slice(1);
  parts.forEach((segment,index)=>{
    const last=index===parts.length-1;
    if(segment==="."){ if(last) segments.push(""); return; }
    if(segment===".."){
      if(segments.length>1) segments.pop();
      if(last) segments.push("");
      return;
    }
    segments.push(segment);
  });
  path=segments.join("/")||"/";
  suffix=path+query;
  if(authority.startsWith("[")){
    const end=authority.indexOf("]");
    let host=authority.slice(1,end).toLowerCase();
    let port=authority.slice(end+1);
    if(port.startsWith(":")&&/^\d+$/.test(port.slice(1)))
      port=Number(port.slice(1))===443
        ?"":":"+Number(port.slice(1));
    let groups;
    if(host.includes("::")){
      const [left,right]=host.split("::");
      const leftGroups=left?left.split(":"):[];
      const rightGroups=right?right.split(":"):[];
      groups=[...leftGroups,
        ...Array(8-leftGroups.length-rightGroups.length)
          .fill("0"),
        ...rightGroups];
    }else groups=host.split(":");
    host="["+groups.map(g=>parseInt(g,16).toString(16))
      .join(":")+"]";
    authority=host+port;
  }else if(authority.includes(":")){
    const cut=authority.lastIndexOf(":");
    const host=authority.slice(0,cut).toLowerCase()
      .replace(/\.+$/,"");
    const port=authority.slice(cut+1);
    authority=host+(/^\d+$/.test(port)
      ?(Number(port)===443?"":":"+Number(port))
      :":"+port);
  }else authority=authority.toLowerCase().replace(/\.+$/,"");
  return "https://"+authority+suffix;
}
function parseExtraEvidenceUrls(text,primaryUrl){
  const entries=evidenceLines(text);
  if(entries.length>MAX_EXTRA_EVIDENCE_PAGES)
    return {ok:false,code:"errExtraUrlTooMany"};
  const primary=checkDeliveryUrl(primaryUrl);
  const seen=new Set([primary.ok
    ?urlDuplicateKey(primary.url)
    :String(primaryUrl??"").trim()]);
  const urls=[];
  for(const entry of entries){
    const check=checkDeliveryUrl(entry.text);
    if(!check.ok)
      return {ok:false,code:"errExtraUrlInvalid",line:entry.line,sub:check.code};
    const key=urlDuplicateKey(check.url);
    if(seen.has(key))
      return {ok:false,code:"errExtraUrlDuplicate",line:entry.line};
    seen.add(key);
    urls.push(check.url);
  }
  return {ok:true,urls};
}
/* A name made only of whitespace / zero-width format controls reads
   as empty everywhere it is shown; the contract refuses it, so the
   same check runs here before signing. */
const INVISIBLE_ONLY=/^[\s\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]*$/;
/* Unicode case folding, the caseless identity a
   case-insensitive filesystem reads (interface 31):
   lowercasing plus the foldings it misses -- ß/ẞ to ss,
   final sigma to sigma, long s, micro sign, ligatures. */
function fileNameFold(name){
  return name.toLowerCase()
    .replace(/ß/g,"ss").replace(/ς/g,"σ")
    .replace(/ſ/g,"s").replace(/µ/g,"μ")
    .replace(/ﬀ/g,"ff").replace(/ﬁ/g,"fi")
    .replace(/ﬂ/g,"fl").replace(/ﬃ/g,"ffi")
    .replace(/ﬄ/g,"ffl").replace(/ﬅ/g,"st")
    .replace(/ﬆ/g,"st");
}
function parseFileCommitments(text){
  const entries=evidenceLines(text);
  if(entries.length>MAX_DELIVERY_FILES)
    return {ok:false,code:"errFileTooMany"};
  const seenNames=new Set(), seenHashes=new Set(), files=[];
  for(const entry of entries){
    /* "name | sha256" per line; a plain whitespace split also works
       so a pasted "name  hash" line lands. The separator is the
       last "|" so a name may itself contain one. */
    let name="", hash="";
    const bar=entry.text.lastIndexOf("|");
    if(bar>=0){ name=entry.text.slice(0,bar); hash=entry.text.slice(bar+1); }
    else{
      const m=/^(.*\S)\s+(\S+)$/.exec(entry.text);
      if(!m) return {ok:false,code:"errFileLineFormat",line:entry.line};
      name=m[1]; hash=m[2];
    }
    name=name.trim().normalize("NFC");
    hash=hash.trim().toLowerCase();
    if(!name||INVISIBLE_ONLY.test(name)||!hasSubstantiveText(name))
      return {ok:false,code:"errFileNameEmpty",line:entry.line};
    /* A file name is a one-line label: the contract refuses
       tab/newline and every other C0/C1 control in it, even
       though prose text may carry tab and newline. The
       format-control check below lets tab through, so an
       internal tab (a pasted spreadsheet cell, a file picked
       from disk whose name carries one) reached signing and
       reverted there. */
    if(/[\u0000-\u001f\u007f-\u009f]/.test(name))
      return {ok:false,code:"errFileNameControl",line:entry.line};
    if(hasFormatControls(name))
      return {ok:false,code:"errTextFormatControls",line:entry.line};
    if(charCount(name)>MAX_FILE_NAME_CHARS)
      return {ok:false,code:"errFileNameTooLong",line:entry.line};
    if(name.includes("/")||name.includes("\\"))
      return {ok:false,code:"errFileNamePath",line:entry.line};
    const stem=name.split(".")[0].replace(/[. ]+$/,"")
      .toLowerCase();
    if(/[<>:"|?*]/.test(name)||name.endsWith(".")
      ||["con","prn","aux","nul","conin$","conout$"]
        .includes(stem)
      ||/^(?:com|lpt)[1-9]$/.test(stem))
      return {ok:false,code:"errFileNamePortable",line:entry.line};
    if(!/^[0-9a-f]{64}$/.test(hash))
      return {ok:false,code:"errFileHashFormat",line:entry.line};
    if(seenNames.has(fileNameFold(name)))
      return {ok:false,code:"errFileDuplicateName",line:entry.line};
    if(seenHashes.has(hash))
      return {ok:false,code:"errFileDuplicateHash",line:entry.line};
    seenNames.add(fileNameFold(name)); seenHashes.add(hash);
    files.push({name,sha256:hash});
  }
  return {ok:true,files};
}

/* Amounts are parsed exactly with BigInt, never through a float.
   Accepted spellings: "1", "1.5", ".5", "5.", "+2", "1,000.5",
   "1_000", "1 000", and scientific notation like "1.5e3" / "2e-3".
   A separator (comma, underscore, or space) is only a thousands
   grouping inside the integer part: a first group of 1-3 digits,
   then groups of exactly 3, all with the same separator. Anything
   else -- "1,5", "12,34", "1,0000", a separator in the fraction --
   is rejected instead of being silently re-read as a different
   amount ("1,5" must never become 15). Anything that would need
   more than 18 decimal places (or overflow u256) is likewise
   rejected instead of being silently rounded. */
/* A Chinese IME in full-width mode produces full-width digits
   and punctuation (１，０００．５, and 。 for the decimal point):
   the amount is unambiguous, so normalize it instead of
   refusing a correctly typed number. Only numeric entry points
   use this -- stored text is never rewritten. */
const normalizeNumberText=s=>String(s??"").normalize("NFKC")
  .replace(/。/g,".").trim();
function groupedIntDigits(raw){
  /* Integer part as written -> plain digits, or null when the
     grouping is malformed. No separator: digits as-is. */
  const sep=[",","_"," "].find(c=>raw.includes(c));
  if(!sep) return /^\d+$/.test(raw)?raw:null;
  if([",","_"," "].some(c=>c!==sep&&raw.includes(c))) return null;
  const groups=raw.split(sep);
  if(!/^\d{1,3}$/.test(groups[0])) return null;
  if(groups.slice(1).some(g=>!/^\d{3}$/.test(g))) return null;
  return groups.join("");
}
function parseGen(str){
  /* Bounded before any regex or BigInt work, like the SDK's
     genToWei: a valid amount is at most ~80 characters
     (uint256 wei in GEN, grouping separators included), so
     a longer paste -- or a shared board-filter URL carrying
     a 100k-digit bound -- is malformed input, not a sum to
     convert. Unbounded, the fraction scan below froze the
     tab for seconds on a long run of zeros. */
  if(String(str??"").length>1000) return null;
  const s=normalizeNumberText(str);
  if(s.length>200) return null;
  const m=/^\+?(?:(\d[\d ,_]*)?(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if(!m||(m[1]===undefined&&!m[2]&&m[3]===undefined)) return null;
  const exp=m[4]===undefined?0:Number(m[4]);
  if(!Number.isSafeInteger(exp)||exp>100||exp<-100) return null;
  let whole="", frac=m[3]!==undefined?m[3]:(m[2]||"");
  if(m[1]!==undefined){
    whole=groupedIntDigits(m[1]);
    if(whole===null) return null;
  }
  /* Shift the decimal point by the exponent, as text. */
  const digits=whole+frac;
  let point=whole.length+exp;
  if(point<=0){ frac="0".repeat(-point)+digits; whole="0"; }
  else if(point>=digits.length){ whole=digits+"0".repeat(point-digits.length); frac=""; }
  else{ whole=digits.slice(0,point); frac=digits.slice(point); }
  frac=frac.replace(/0+$/,"");
  if(frac.length>18) return null;
  const wei=BigInt(whole||"0")*10n**18n
    +BigInt((frac+"0".repeat(18)).slice(0,18)||"0");
  if(wei<=0n||wei>=(1n<<256n)) return null;
  return wei;
}
/* A wei figure as written, or null: a BigInt, a whole
   number, or a decimal digit string (the contract's own
   spelling, trimmed). BigInt() alone coerced far more --
   "0x10" and "0b101" read as 16 and 5, true as 1, ["10"]
   as 10, "" as 0 -- so a malformed payload amount rendered
   as money nobody escrowed instead of the 0 every other
   malformed read falls back to; the saved-search bound
   already judges this way. A figure past 100 digits is
   malformed too (uint256 tops out at 78): converting and
   re-rendering it everywhere a deal amount shows would
   freeze the page on data no deployment produced. */
function weiValue(v){
  let n=null;
  if(typeof v==="bigint") n=v;
  else if(typeof v==="number"&&Number.isInteger(v)) n=BigInt(v);
  else if(typeof v==="string"&&v.trim().length<=101
      &&/^-?\d+$/.test(v.trim())) n=BigInt(v.trim());
  if(n===null||n>=10n**100n||n<=-(10n**100n)) return null;
  return n;
}
/* Exact by default: every significant decimal place is shown (up to
   18), so a small amount never displays as 0 and a split never loses
   a digit. Callers may still cap places explicitly where space is
   tight, but money rows use the exact form. */
function fmtWei(wei,maxDp=18){
  maxDp=Math.max(0,Math.min(18,Math.floor(Number(maxDp))||0));
  let v=weiValue(wei)??0n;
  const neg=v<0n; if(neg)v=-v;
  const whole=v/10n**18n, frac=(v%10n**18n).toString().padStart(18,"0").slice(0,maxDp).replace(/0+$/,"");
  const w=whole.toLocaleString("en-US");
  return (neg?"-":"")+w+(frac?"."+frac:"");
}
/* Rating-floor amount input: empty and zero spellings mean "no
   floor" (0 wei); anything else must parse as a positive GEN amount
   exactly, or the caller rejects it before signing. */
function parseGenOrZero(str){
  if(String(str??"").length>1000) return null;
  const raw=normalizeNumberText(str);
  if(raw.length>200) return null;
  /* Zero spellings only, with the same grouping rules as parseGen:
     "0,0" is malformed input, not a zero floor. */
  if(!raw||/^\+?(?:(?:0+|0(?:[, _]000)+)(?:\.0*)?|\.0+)(?:[eE][+-]?\d+)?$/.test(raw)) return 0n;
  return parseGen(raw);
}
/* Wei fields arrive as decimal strings on newer deployments and may
   be absent on older ones; normalize to a decimal string, default 0. */
function weiString(v){
  const n=weiValue(v);
  return (n===null||n<0n?0n:n).toString();
}
function weiToInput(wei){
  let v=weiValue(wei);
  if(v===null) return "0";
  const neg=v<0n; if(neg)v=-v;
  const whole=v/10n**18n, frac=(v%10n**18n).toString().padStart(18,"0").replace(/0+$/,"");
  return (neg?"-":"")+whole.toString()+(frac?"."+frac:"");
}
function leftText(ts){
  const at=num(ts,0);
  if(!(at>0)) return "";
  const diff=at-nowSec();
  if(diff<=0) return t("overdue");
  const d=Math.floor(diff/86400),h=Math.floor(diff%86400/3600),
    m=Math.floor(diff%3600/60);
  /* Two units at a time (2d 3h, 5h 12m) so the wait is legible at a
     glance without a ticking seconds readout. */
  if(d) return h?t("leftDH",{d,h}):t("leftD",{n:d});
  if(h) return m?t("leftHM",{h,m}):t("leftH",{n:h});
  return t("leftM",{n:Math.max(1,m)});
}
/* How long a broadcast transaction has been waiting, minute grain. */
function elapsedText(startedAtMs){
  const sec=Math.max(0,Math.floor((Date.now()-num(startedAtMs,0))/1000));
  if(sec<60) return t("waitUnderMinute");
  const m=Math.floor(sec/60),h=Math.floor(m/60);
  return h?t("waitHM",{h,m:m%60}):t("waitM",{n:m});
}
function agoText(ts){
  const at=num(ts,0);
  const diff=nowSec()-at;
  if(!(at>0)||diff<60) return t("agoNow");
  if(diff<3600) return t("agoM",{n:Math.floor(diff/60)});
  if(diff<86400) return t("agoH",{n:Math.floor(diff/3600)});
  return t("agoD",{n:Math.floor(diff/86400)});
}
function windowText(sec){
  sec=num(sec,0);
  if(!Number.isFinite(sec)||sec<=0) return "";
  sec=Math.floor(sec);
  const map=[[3600,"win1h"],[21600,"win6h"],[43200,"win12h"],[86400,"win1d"],[172800,"win2d"],[259200,"win3d"],[432000,"win5d"],[604800,"win7d"],[864000,"win10d"],[1209600,"win14d"],[1814400,"win21d"],[2592000,"win30d"],[3888000,"win45d"],[5184000,"win60d"],[7776000,"win90d"]];
  for(const [v,k] of map) if(sec===v) return t(k);
  if(sec%86400===0) return (sec/86400)+(lang==="zh"?" 天":"d");
  if(sec%3600===0) return (sec/3600)+(lang==="zh"?" 小时":"h");
  /* Arbitrary windows from other clients (a 36-hour delivery
     window, an extension cap of 25 hours) decompose exactly
     instead of reading as a raw second count nobody can
     sanity-check before signing: 90061 -> "1d 1h 1m 1s". */
  const units=lang==="zh"
    ?[[86400," 天"],[3600," 小时"],[60," 分钟"],[1," 秒"]]
    :[[86400,"d"],[3600,"h"],[60,"m"],[1,"s"]];
  const parts=[];
  let rest=sec;
  for(const [size,label] of units){
    const n=Math.floor(rest/size);
    if(n) parts.push(n+label);
    rest-=n*size;
  }
  return parts.join(" ");
}
/* Chain counters (total deals, settled, a seller's completed
   count) grow past four digits: group them like money instead
   of showing a raw digit string. Non-integer values (the
   "—" placeholder, malformed payloads) pass through as-is. */
function fmtCount(value){
  if(typeof value==="number"&&Number.isInteger(value))
    return BigInt(value).toLocaleString("en-US");
  if(typeof value!=="string"&&typeof value!=="bigint")
    return value===null||value===undefined?"":"—";
  const s=String(value).trim();
  if(!/^-?\d+$/.test(s)) return s;
  /* A counter past 32 digits is a malformed payload, not a
     count: converting and grouping a hundred-thousand-digit
     string froze the render and flooded the stat cell, the
     same bound fmtWei/weiString already hold money to. */
  if(s.replace("-","").length>32) return "—";
  try{ return BigInt(s).toLocaleString("en-US"); }
  catch(e){ return s; }
}
/* Absolute local time, e.g. for deadlines in confirm dialogs: a
   relative "3d left" alone is not enough to sign against. The
   UTC offset rides along (GMT+8, GMT-5) so a screenshot or a
   copied deadline cannot be misread in another timezone --
   an offset, not a zone abbreviation like CST, which names
   several offsets at once. */
function fmtTs(ts){
  ts=num(ts,0);
  /* A malformed payload timestamp (negative, or past the Date
     range) is "unknown", never "Invalid Date" or a 1969 date
     presented as a real deadline. */
  if(!ts||!Number.isFinite(ts)||ts<0) return "—";
  const d=new Date(ts*1000);
  if(Number.isNaN(d.getTime())) return "—";
  try{
    return d.toLocaleString(lang==="zh"?"zh-CN":"en-US",
      {year:"numeric",month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",timeZoneName:"shortOffset"});
  }catch(e){ return d.toISOString(); }
}
/* Next wallet-picker option for ArrowUp/ArrowDown. cur is the
   focused option's index, or -1 when focus sits elsewhere in
   the dialog (Cancel, Close): Down then starts at the first
   option and Up at the last, instead of wrapping from -1 to
   the second-to-last. Movement wraps at both ends. */
function walletOptionIndex(cur,count,down){
  if(!count) return -1;
  if(cur<0||cur>=count) return down?0:count-1;
  return down?(cur+1)%count:(cur-1+count)%count;
}
/* EIP-6963 announcement info is extension-supplied text the
   picker renders and (for rdns) localStorage keeps: bound it
   before either happens. A real rdns is a short reverse-DNS
   name with no whitespace or controls; a display name needs
   no more than 64 code points to identify a wallet; an icon
   is a small data URI, so anything past 256k characters (or
   not a data:image at all) drops to the letter fallback
   instead of riding into every picker render. Returns null
   when there is no usable rdns to key the wallet by. */
function normWalletInfo(info){
  /* The announcement is page/extension-supplied: a throwing
     getter or toString must skip that wallet, not crash the
     announce handler and take every later wallet with it.
     Non-string fields are not coerced either -- EIP-6963
     promises strings, and an object rdns stringifying to a
     real wallet's rdns would shadow it in the picker. */
  try{
    if(!info||typeof info!=="object") return null;
    if(typeof info.rdns!=="string") return null;
    const rdns=info.rdns.trim();
    if(!rdns||rdns.length>128||/[\s\u0000-\u001f\u007f]/.test(rdns))
      return null;
    const rawName=typeof info.name==="string"?info.name:rdns;
    const name=[...rawName.trim()].slice(0,64).join("")||rdns;
    const icon=typeof info.icon==="string"?info.icon:"";
    return {name,rdns,
      icon:icon.length<=262144&&/^data:image\//i.test(icon)?icon:""};
  }catch(e){ return null; }
}
const deadlineText=ts=>num(ts,0)>0?`${fmtTs(ts)} (${leftText(ts)})`:"";
/* Machine-readable instant for <time datetime>: the visible text
   stays localized, assistive tech and copy/paste get the exact
   moment. Empty for missing/invalid timestamps. */
function isoTs(ts){
  ts=num(ts,0);
  if(!ts||!Number.isFinite(ts)||ts<0) return "";
  const d=new Date(ts*1000);
  return Number.isNaN(d.getTime())?"":d.toISOString();
}
/* Last instant a four-digit year spells (9999-12-31T23:59:59Z).
   Past it toISOString switches to a signed six-digit year
   ("+010000-01-01..."), which no CSV date column or iCalendar
   DATE-TIME accepts -- the epoch column beside it still states
   the value exactly, so exporters leave the human-readable
   twin blank / drop the event instead of writing a date no
   importer can read. The backend exporters cap the same way. */
const MAX_ISO_SECONDS=253402300799;
function verdictLabel(v){
  const raw=strValue(v);
  const key="verdict_"+raw.toLowerCase();
  const label=t(key);
  return label!==key?label:raw;
}
/* Contract split: seller share floors, buyer keeps the remainder. */
function splitWei(amountWei,percent){
  /* weiString clamps a negative or hundred-thousand-digit
     amount to 0, like every other money read: a raw BigInt
     here rendered a negative seller share (and converted
     at whatever length a malformed payload chose). */
  const amount=BigInt(weiString(amountWei));
  const pct=Math.max(0,Math.min(100,Math.round(num(percent,0))));
  const seller=amount*BigInt(pct)/100n;
  return {sellerWei:seller.toString(),buyerWei:(amount-seller).toString(),percent:pct};
}
/* A deal/milestone state as a label: the translation when
   one stands, the state itself when none does -- a newer
   deployment's new state (or a malformed payload's) must
   read as that state, never as the raw i18n key
   ("stateSOME_NEW_STATE") the receipt and saved-search
   rows used to splice in. Reminder kinds follow the same
   rule, spelled out with spaces. */
function stateLabel(state){
  const raw=strValue(state);
  const key="state"+raw.toUpperCase();
  const label=t(key);
  return label!==key?label:raw;
}
function reminderKindLabel(kind){
  const raw=strValue(kind);
  const key="reminderKind_"+raw;
  const label=t(key);
  return label!==key?label:raw.replace(/_/g," ");
}
function stateBadge(state){
  const s=(strValue(state)||"OPEN").toUpperCase();
  return `<span class="badge b-${esc(s.toLowerCase())}">${esc(stateLabel(s))}</span>`;
}

/* tolerant parsing of contract JSON */
function parseMaybe(raw){
  if(typeof raw==="string"){ try{return JSON.parse(raw);}catch(e){return raw;} }
  return raw;
}
function asList(raw){
  const v=parseMaybe(raw);
  if(Array.isArray(v)) return v;
  if(v&&typeof v==="object"){
    for(const k of ["deals","items","results","activity","events","open_deals","data"])
      if(Array.isArray(v[k])) return v[k];
  }
  return [];
}
function pick(obj,keys,fallback){
  if(!obj||typeof obj!=="object") return fallback;
  for(const k of keys) if(obj[k]!==undefined&&obj[k]!==null&&obj[k]!=="") return obj[k];
  return fallback;
}
/* A count/deadline/percent as written, or the fallback:
   a finite number, a safe BigInt, or a plain decimal
   string (the spellings payloads and dataset attributes
   carry). Number() alone coerced far more -- true as 1,
   ["1800000000"] as a deadline, "0x15180" as a delivery
   window, an object through its valueOf -- so a malformed
   payload invented the deal id, deadline and delivery
   version the page then acted on, the same judgement
   weiValue already holds money to. */
function num(v,fallback=0){
  if(typeof v==="number") return Number.isFinite(v)?v:fallback;
  if(typeof v==="bigint")
    return v<=9007199254740991n&&v>=-9007199254740991n
      ?Number(v):fallback;
  if(typeof v==="string"&&v.trim().length<=32
      &&/^-?\d+(?:\.\d+)?$/.test(v.trim())){
    const n=Number(v.trim());
    return Number.isFinite(n)?n:fallback;
  }
  return fallback;
}
/* A payload boolean as written: only true is true. The
   string "false", "0" and [] are all truthy, so !! read a
   malformed paused/disputed/seller_accepted as standing
   and switched the buttons it gates on. */
function boolValue(v){ return v===true; }
/* A payload text field as written, or the fallback: only a
   string is text. String() alone coerced far more -- true
   as "true", ["OPEN"] as the state, [buyer] as the party,
   ["https://..."] as the delivery link -- so a malformed
   payload invented the title, state and counterparty the
   page then acted on, the same judgement num() holds
   counts and boolValue() holds flags to (and normWalletInfo
   already holds extension text to). pickText reads the
   first alias carrying actual text, so a malformed primary
   spelling cannot shadow a well-formed older one. */
function strValue(v,fallback=""){
  return typeof v==="string"?v:fallback;
}
function pickText(obj,keys,fallback=""){
  if(!obj||typeof obj!=="object") return fallback;
  for(const k of keys)
    if(typeof obj[k]==="string"&&obj[k]!=="") return obj[k];
  return fallback;
}
/* Pinned evidence pages (primary first) and file commitments from
   submit_delivery_with_evidence. Absent on older deployments and on
   plain submit_delivery records written before the fields existed:
   both normalize to [] so rendering never has to branch on age.
   List views arrive with excerpts emptied and URLs query-stripped
   by the contract; that redacted form is kept as-is. */
function normEvidenceItems(raw){
  const list=parseMaybe(raw);
  if(!Array.isArray(list)) return [];
  return list.filter(item=>item&&typeof item==="object").map(item=>({
    url:pickText(item,["url","delivery_url"],""),
    evidenceHash:pickText(item,
      ["evidence_hash","snapshot_hash","evidenceHash"],""),
    evidenceExcerpt:pickText(item,
      ["evidence_excerpt","snapshot_excerpt","evidenceExcerpt"],""),
  })).filter(item=>item.url||item.evidenceHash||item.evidenceExcerpt);
}
/* Scheme and host only: the version history records origins,
   and a payload carrying a full signed URL must not render
   its path or query back through the timeline. */
function urlOrigin(value){
  const text=strValue(value).trim();
  if(!text) return "";
  try{
    const parsed=new URL(text);
    return parsed.protocol==="https:"||parsed.protocol==="http:"
      ?parsed.origin:"";
  }catch(e){ return ""; }
}
/* Every landed delivery version (interface 9), oldest first.
   Absent on older deployments: [] -- deliveryHistoryView then
   names only the standing version, flagged incomplete. */
function normDeliveryHistory(raw){
  const list=parseMaybe(raw);
  if(!Array.isArray(list)) return [];
  return list.filter(entry=>entry&&typeof entry==="object")
    .map(entry=>({
      version:num(pick(entry,["version"],0),0),
      submittedAt:num(pick(entry,["submitted_at","submittedAt"],0),0),
      round:num(pick(entry,["round"],0),0),
      resubmission:boolValue(pick(entry,["resubmission"],false)),
      sameEvidence:boolValue(pick(entry,["same_evidence","sameEvidence"],false)),
      deliveryUrlOrigin:urlOrigin(pick(entry,
        ["delivery_url_origin","deliveryUrlOrigin","delivery_url"],"" )),
      deliveryNote:pickText(entry,
        ["delivery_note","deliveryNote"],""),
      evidenceHash:pickText(entry,
        ["evidence_hash","evidenceHash"],""),
      evidencePages:(Array.isArray(entry.evidence_pages)
        ?entry.evidence_pages:[])
        .filter(page=>page&&typeof page==="object")
        .map(page=>({
          urlOrigin:urlOrigin(pick(page,
            ["url_origin","urlOrigin","url"],"" )),
          evidenceHash:pickText(page,
            ["evidence_hash","evidenceHash"],""),
        })),
      deliveryFiles:normDeliveryFiles(entry.delivery_files),
    })).filter(entry=>entry.version>=1&&entry.evidenceHash);
}
/* One milestone's version history as the card renders it:
   the recorded versions when the deployment carries them
   (complete only when they name every counted submission in
   order), an empty complete history before any delivery,
   and -- against older deployments -- the standing version
   only, flagged currentOnly with complete:false instead of
   dressing the one visible snapshot up as the whole record.
   The same derivation the backend and SDK apply. */
function deliveryHistoryView(m){
  const recorded=Array.isArray(m&&m.deliveryHistory)
    ?m.deliveryHistory:[];
  const version=num(m&&m.deliveryVersion,0);
  if(recorded.length){
    return {total:recorded.length,
      complete:recorded.length===version
        &&recorded.every((entry,i)=>entry.version===i+1),
      versions:recorded};
  }
  if(!version) return {total:0,complete:true,versions:[]};
  const items=Array.isArray(m.evidenceItems)?m.evidenceItems:[];
  const pages=items.map(item=>({
    urlOrigin:urlOrigin(item.url),evidenceHash:item.evidenceHash||""}));
  if(!pages.length&&m.evidenceHash)
    pages.push({urlOrigin:urlOrigin(m.deliveryUrl),
      evidenceHash:m.evidenceHash});
  return {total:1,complete:false,versions:[{
    version,submittedAt:m.deliveredAt||0,
    round:(m.revisionCount||0)+1,
    resubmission:(m.resubmitCount||0)>0,sameEvidence:false,
    deliveryUrlOrigin:urlOrigin(m.deliveryUrl),
    deliveryNote:m.deliveryNote||"",
    evidenceHash:m.evidenceHash||"",
    evidencePages:pages,
    deliveryFiles:Array.isArray(m.deliveryFiles)?m.deliveryFiles:[],
    currentOnly:true,
  }]};
}
function normDeliveryFiles(raw){
  const list=parseMaybe(raw);
  if(!Array.isArray(list)) return [];
  return list.filter(item=>item&&typeof item==="object").map(item=>({
    name:pickText(item,["name","file_name"],""),
    sha256:pickText(item,["sha256","hash"],""),
  })).filter(item=>item.name||item.sha256);
}
function normMilestone(m,i,deal){
  m=(m&&typeof m==="object")?m:{};
  const deadlines=(m.deadlines&&typeof m.deadlines==="object")?m.deadlines:{};
  /* A settlement object may arrive with newer contract versions; read
     it defensively, but never depend on it existing. */
  const settle=parseMaybe(pick(m,["settlement","settled_split","payout"],null));
  const settlement=(settle&&typeof settle==="object")?{
    sellerWei:pick(settle,["seller_wei","seller_amount_wei","seller"],null),
    buyerWei:pick(settle,["buyer_wei","buyer_amount_wei","buyer_refund_wei","buyer"],null),
    sellerPercent:pick(settle,["seller_percent","percent"],null),
    verdict:pickText(settle,["verdict"],""),
  }:null;
  const state=pickText(m,["state","status"],deal.state||"OPEN").toUpperCase();
  const verdict=pickText(m,["verdict"],settlement?settlement.verdict:"");
  /* seller_percent defaults to 0 on-chain before any verdict; only a
     closed/verdict milestone has a meaningful share to display. */
  const rawPercent=pick(m,["seller_percent","percent"],
    settlement?settlement.sellerPercent:null);
  const sellerPercent=(verdict||state==="RELEASED"||state==="SETTLED")
    ?(rawPercent===null?null:num(rawPercent)):null;
  /* Who opened the current dispute: "buyer" (dispute_delivery)
     or, on the older deployment only, "review_timeout" (the
     review window lapsed into adjudication; the current
     contract releases in full instead and opens no dispute).
     Only a buyer-opened dispute may be withdrawn; anything
     else the contract reports normalizes to "" (unknown / not
     disputed), which keeps the withdraw action available
     exactly as on deployments that predate the field. */
  const disputeSource=(()=>{ const v=pickText(m,
    ["dispute_source","disputeSource"],"").trim().toLowerCase();
    return v==="buyer"||v==="review_timeout"?v:""; })();
  const disputed=boolValue(pick(m,["disputed"],false));
  /* Buyer attribution for the seller's disputed total: set only
     by a buyer-opened dispute, and it survives withdrawal --
     including a later review-timeout dispute on the same
     milestone, so a present ever_disputed always wins over the
     current dispute source. A review-timeout dispute alone
     never sets it. Payloads that predate the field fall back to
     the source, then to the current-dispute flag. */
  /* Set when a lapsed review window released this milestone
     in full to the seller; absent (false) on older deployments. */
  const reviewTimeoutReleased=boolValue(pick(m,
    ["review_timeout_released","reviewTimeoutReleased"],false));
  const everRaw=pick(m,["ever_disputed","everDisputed"],null);
  const everDisputed=everRaw!==null?boolValue(everRaw)
    :disputeSource==="review_timeout"?false
    :disputeSource==="buyer"?true:disputed;
  /* Partial release (release_partial): amount_wei is only the
     remainder still in escrow once part has paid out early;
     original_amount_wei never moves. Older deployments omit
     all of these: original falls back to remainder + partial
     (the partial itself defaults to 0, so this is the amount),
     and the overall share -- the recorded result's seller
     percent, partial included -- is derived from the closing
     percent only once the milestone has closed, matching the
     contract's 0-while-open. */
  const amountWei=weiString(pick(m,["amount_wei","amount","value_wei","value"],0));
  const partialReleasedWei=weiString(pick(m,
    ["partial_released_wei","partialReleasedWei"],0));
  const partialReleasePercent=Math.max(0,Math.min(100,
    Math.trunc(num(pick(m,
      ["partial_release_percent","partialReleasePercent"],0),0))));
  const originalRaw=weiString(pick(m,
    ["original_amount_wei","originalAmountWei"],0));
  const originalAmountWei=originalRaw!=="0"?originalRaw
    :(BigInt(amountWei)+BigInt(partialReleasedWei)).toString();
  const outcome=pickText(m,["outcome","closed_via"],"");
  const overallRaw=pick(m,
    ["overall_seller_percent","overallSellerPercent"],null);
  const overallSellerPercent=overallRaw!==null
      &&num(overallRaw,0)>0
    ?Math.max(0,Math.min(100,Math.trunc(num(overallRaw,0))))
    :(state==="RELEASED"||state==="SETTLED"
        ||["timeout","abandoned","cancelled"].includes(outcome))
      ?partialReleasePercent
        +Math.floor((sellerPercent===null
            ?(state==="RELEASED"?100:0):num(sellerPercent,0))
          *(100-partialReleasePercent)/100)
      :0;
  return {
    index:i,
    title:pickText(m,["title","name"],""),
    criteria:pickText(m,["criteria","description"],""),
    amountWei,
    originalAmountWei,
    partialReleasedWei,
    partialReleasePercent,
    partialReleaseCount:num(pick(m,
      ["partial_release_count","partialReleaseCount"],0),0),
    overallSellerPercent,
    state,
    deliveryUrl:pickText(m,["delivery_url","url"],""),
    deliveryNote:pickText(m,["delivery_note","note"],""),
    disputeReason:pickText(m,["dispute_reason","reason"],""),
    disputeSource,
    reviewTimeoutReleased,
    disputeResponse:pickText(m,["dispute_response"],""),
    disputeResponseAt:num(pick(m,["dispute_response_at"],0)),
    disputeResponseCount:num(pick(m,["dispute_response_count"],0),0),
    /* Buyer's answer to the seller's response
       (reply_to_dispute_response); absent on older deployments. */
    disputeReply:pickText(m,["dispute_reply"],""),
    disputeReplyAt:num(pick(m,["dispute_reply_at"],0)),
    disputeReplyCount:num(pick(m,["dispute_reply_count"],0),0),
    revisionCount:num(pick(m,["revision_count","revisionCount"],0),0),
    revisionNote:pickText(m,["revision_note","revisionNote"],""),
    disputed,
    everDisputed,
    verdict,
    verdictReason:pickText(m,["verdict_reason","reason_text"],""),
    sellerPercent,
    settlement,
    confidence:num(pick(m,["confidence"],0)),
    /* Evidence snapshot pinned at submission time. */
    evidenceHash:pickText(m,["evidence_hash","snapshot_hash","evidenceHash"],""),
    evidenceExcerpt:pickText(m,["evidence_excerpt","snapshot_excerpt","evidenceExcerpt"],""),
    /* Every pinned page (primary first) and the file commitments;
       [] when the deployment or the record predates them. */
    evidenceItems:normEvidenceItems(
      pick(m,["evidence_items","evidenceItems"],[])),
    deliveryFiles:normDeliveryFiles(
      pick(m,["delivery_files","deliveryFiles"],[])),
    /* Append-only version history (interface 9); [] on older
       deployments, where deliveryHistoryView derives the
       standing version only. */
    deliveryHistory:normDeliveryHistory(
      pick(m,["delivery_history","deliveryHistory"],[])),
    deliveredAt:num(pick(m,["delivered_at","submitted_at","evidence_at"],0)),
    disputedAt:num(pick(m,["disputed_at"],0)),
    judgeDeadline:num(pick(m,["judge_deadline"],pick(deadlines,["judge_deadline"],0))),
    judgeFailures:num(pick(m,["judge_failures","judge_failure_count","failures"],0)),
    lastJudgeError:pickText(m,["last_judge_error","judge_error"],""),
    lastJudgeFailureAt:num(pick(m,["last_judge_failure_at"],0)),
    judgeNextAt:num(pick(m,["judge_next_at","judge_cooldown_until"],0)),
    deliveryVersion:num(pick(m,["delivery_version"],0)),
    resubmitCount:num(pick(m,["resubmit_count"],0)),
    /* Buyer-granted extensions of this round's delivery deadline
       (extend_delivery_deadline, at most 3 per round) and their
       total seconds. Absent on older deployments: 0 / 0, and the
       extend action then fails cleanly with the old-deployment
       message instead of sending anything. */
    deliveryExtensionCount:num(pick(m,
      ["delivery_extension_count","deliveryExtensionCount"],0),0),
    deliveryExtendedSeconds:num(pick(m,
      ["delivery_extended_seconds","deliveryExtendedSeconds"],0),0),
    /* Seller-granted extensions of this round's review deadline
       (extend_review_deadline, at most 3 per delivery round) and
       their cumulative seconds. Absent on older deployments:
       0 / 0, and the extend action then fails cleanly with the
       old-deployment message instead of sending anything. */
    reviewExtensionCount:num(pick(m,
      ["review_extension_count","reviewExtensionCount"],0),0),
    reviewExtendedSeconds:num(pick(m,
      ["review_extended_seconds","reviewExtendedSeconds"],0),0),
    disputeWithdrawCount:num(pick(m,["dispute_withdraw_count"],0)),
    /* Mutual-cancel requests are capped per side per milestone
       (either party may propose); the proposer is who alone may
       withdraw, the other party alone may approve. Absent on
       older deployments: 0 / 0 / "", and a pending request then
       reads as the buyer's, exactly as the contract reads a
       record stored before either side could propose. */
    cancelRequestCount:num(pick(m,
      ["cancel_request_count","cancelRequestCount"],0),0),
    sellerCancelRequestCount:num(pick(m,
      ["seller_cancel_request_count","sellerCancelRequestCount"],0),0),
    cancelRequestProposer:pickText(m,
      ["cancel_request_proposer","cancelRequestProposer"],""),
    settlementProposer:pickText(m,["settlement_proposer"],""),
    settlementPercent:num(pick(m,["settlement_percent"],0)),
    /* Offer counter naming the exact proposal accept_settlement
       confirms; absent on older deployments, where 0 is the only
       value such a milestone can carry. */
    settlementNonce:num(pick(m,["settlement_nonce","settlementNonce"],0),0),
    settlementProposedAt:num(pick(m,["settlement_proposed_at"],0)),
    settlementExpiresAt:num(pick(m,["settlement_expires_at"],0)),
    outcome,
    /* Written buyer review of the recorded result and the
       seller's one reply (leave_review / reply_to_review,
       interface 8). Absent on older deployments: "" / 0, and
       resultRecorded derives the contract's way so the
       review action is offered exactly on the milestones
       that recorded a result. */
    resultRecorded:milestoneResultRecorded({
      state,outcome,
      result_recorded:pick(m,["result_recorded","resultRecorded"],null),
      first_activated_at:pick(m,
        ["first_activated_at","firstActivatedAt"],0),
    }),
    reviewText:pickText(m,["review_text","reviewText"],""),
    reviewAt:num(pick(m,["review_at","reviewAt"],0),0),
    reviewReplyText:pickText(m,
      ["review_reply_text","reviewReplyText"],""),
    reviewReplyAt:num(pick(m,
      ["review_reply_at","reviewReplyAt"],0),0),
    activatedAt:num(pick(m,["activated_at","started_at"],0)),
    /* First activation, never reset by a revision round; the
       cancellation halfway point is anchored to it. Absent on
       older deployments: 0, and cancelMidpoint falls back to
       activatedAt exactly as the contract does. */
    firstActivatedAt:num(pick(m,
      ["first_activated_at","firstActivatedAt"],0),0),
    closedAt:num(pick(m,["closed_at","settled_at"],0)),
    deliveryDeadline:num(pick(m,["delivery_deadline"],
      pick(deadlines,["delivery_deadline"],deal.deliveryDeadline))),
    reviewDeadline:num(pick(m,["review_deadline"],
      pick(deadlines,["review_deadline"],deal.reviewDeadline))),
  };
}
function normDeal(raw){
  const d=parseMaybe(raw);
  if(!d||typeof d!=="object") return null;
  const rawId=num(pick(d,["deal_id","id"],0));
  const deal={
    /* The id is the deal's identity (0 is the first deal):
       a fractional, negative or unsafe spelling names no
       deal and reads as the 0 fallback, never as a card
       whose actions sign against a rounded id. */
    id:Number.isSafeInteger(rawId)&&rawId>=0?rawId:0,
    buyer:pickText(d,["buyer"],"").toLowerCase(),
    seller:pickText(d,["seller"],"").toLowerCase(),
    /* total_amount_wei is the deal total on current deployments;
       amount_wei may be a single milestone amount, so it must
       not win when both are present. */
    amountWei:weiString(pick(d,["total_amount_wei","amount_wei","total_wei","amount","value_wei"],0)),
    title:pickText(d,["title"],""),
    criteria:pickText(d,["criteria","description"],""),
    state:pickText(d,["state","status"],"OPEN").toUpperCase(),
    createdAt:num(pick(d,["created_at","created"],0)),
    deliveryDeadline:num(pick(d,["delivery_deadline"],0)),
    reviewDeadline:num(pick(d,["review_deadline"],0)),
    listingDeadline:num(pick(d,["listing_deadline"],0)),
    deliveryWindow:num(pick(d,["delivery_window_seconds","delivery_window"],0)),
    reviewWindow:num(pick(d,["review_window_seconds","review_window"],0)),
    cancelRequestedBy:pickText(d,["cancel_requested_by","cancellation_requested_by","cancel_requester"],""),
    cancelRequested:boolValue(pick(d,["cancel_requested","cancellation_requested"],false)),
    cancelRequestedAt:num(pick(d,["cancel_requested_at"],0)),
    cancelRequestExpiresAt:num(pick(d,["cancel_request_expires_at"],0)),
    cancelRequestCount:num(pick(d,["cancel_request_count"],0),0),
    sellerAssigned:pick(d,["seller_assigned","assigned"],null),
    /* P1 contract fields, read defensively: absent on older
       deployments, where the defaults below keep every new state
       and button switched off. */
    sellerAccepted:boolValue(pick(d,["seller_accepted"],false)),
    sellerAcceptDeadline:num(pick(d,["accept_deadline",
      "seller_accept_deadline","acceptance_deadline"],0),0),
    acceptExpired:boolValue(pick(d,["accept_expired"],false)),
    minCompleted:num(pick(d,["min_completed"],0),0),
    minWeightedAvg:num(pick(d,["min_weighted_avg","min_seller_score"],0),0),
    /* Anti-wash-trading halves of the rating floor. Absent on older
       deployments: 0 / "0" keeps those listings floor-free here,
       exactly as the contract that wrote them behaves. */
    minDistinctBuyers:num(pick(d,["min_distinct_buyers","minDistinctBuyers"],0),0),
    minSuccessfulScoredAmountWei:weiString(
      pick(d,["min_successful_scored_amount_wei",
        "minSuccessfulScoredAmountWei"],0)),
    paused:boolValue(pick(d,["paused"],false)),
    pausedAt:num(pick(d,["paused_at"],0),0),
    pauseDeadline:num(pick(d,["pause_deadline"],0),0),
    pausedAfterIndex:num(pick(d,["paused_after_milestone_index"],-1),-1),
    pauseExpired:boolValue(pick(d,["pause_expired"],false)),
    listingWindow:num(pick(d,["listing_window","listing_window_seconds"],0),0),
    activeMilestoneIndex:num(pick(d,["active_milestone_index","active_index"],-1),-1),
    deliveredAt:num(pick(d,["delivered_at"],0)),
    listingExpiredFlag:boolValue(pick(d,["listing_expired"],false)),
    /* Audit trail length (get_deal_activity, interface 11);
       absent on older deployments, where 0 means "not
       reported", never an empty trail. */
    activityCount:num(pick(d,["activity_count"],0),0),
    /* Budget range (interface 13): the funded top is
       amountWei while listed and the winning price once a
       bid is accepted, so budgetMaxWei is what tells the
       two apart. Absent on older deployments: "0" / empty
       book reads as the fixed-price deal it is. The book is
       normalized by normBids below, counts derived from it
       so they cannot disagree with the bids shown. */
    budgetMinWei:weiString(pick(d,["budget_min_wei","budgetMinWei"],0)),
    budgetMaxWei:weiString(pick(d,["budget_max_wei","budgetMaxWei"],0)),
    bids:normBids(pick(d,["bids"],[])),
    /* Seller availability (interface 15): absent on older
       deployments, where the seller reads available -- the
       behaviour of the contract that wrote the deal. */
    sellerAvailable:boolValue(pick(d,["seller_available"],true)),
    sellerUnavailableUntil:num(
      pick(d,["seller_unavailable_until"],0),0),
    sellerAvailabilityNote:pickText(
      d,["seller_availability_note"]),
    /* Category tags (interface 17): absent on older
       deployments, where the deal reads untagged. */
    tags:normDealTags(pick(d,["tags"],[])),
    raw:d,
  };
  deal.minSellerScore=deal.minWeightedAvg;
  deal.isBudgetRange=BigInt(deal.budgetMinWei)>0n;
  deal.bidCount=deal.bids.length;
  deal.activeBidCount=deal.bids
    .filter(b=>b.status==="active").length;
  let ms=pick(d,["milestones"],null);
  if(typeof ms==="string") ms=parseMaybe(ms);
  if(Array.isArray(ms)&&ms.length){
    deal.milestones=ms.map((m,i)=>normMilestone(m,i,deal));
  }else{
    deal.milestones=[normMilestone({
      title:deal.title,criteria:deal.criteria,amount_wei:deal.amountWei,state:deal.state,
      delivery_url:pick(d,["delivery_url"],""),delivery_note:pick(d,["delivery_note"],""),
      dispute_reason:pick(d,["dispute_reason"],""),
      dispute_source:pick(d,["dispute_source"],""),
      disputed:pick(d,["disputed"],false),
      ever_disputed:pick(d,["ever_disputed","everDisputed"],null),
      verdict:pick(d,["verdict"],""),
      verdict_reason:pick(d,["verdict_reason"],""),seller_percent:pick(d,["seller_percent"],null),
      evidence_hash:pick(d,["evidence_hash"],""),evidence_excerpt:pick(d,["evidence_excerpt"],""),
      evidence_items:pick(d,["evidence_items"],[]),
      delivery_files:pick(d,["delivery_files"],[]),
      delivery_history:pick(d,["delivery_history"],[]),
      delivered_at:pick(d,["delivered_at"],0),judge_deadline:pick(d,["judge_deadline"],0),
      judge_failures:pick(d,["judge_failures"],0),last_judge_error:pick(d,["last_judge_error"],""),
      delivery_version:pick(d,["delivery_version"],0),
      resubmit_count:pick(d,["resubmit_count"],0),
      delivery_extension_count:pick(d,["delivery_extension_count"],0),
      delivery_extended_seconds:pick(d,["delivery_extended_seconds"],0),
      review_extension_count:pick(d,["review_extension_count"],0),
      review_extended_seconds:pick(d,["review_extended_seconds"],0),
      original_amount_wei:pick(d,["original_amount_wei"],""),
      partial_released_wei:pick(d,["partial_released_wei"],""),
      partial_release_percent:pick(d,["partial_release_percent"],0),
      partial_release_count:pick(d,["partial_release_count"],0),
      overall_seller_percent:pick(d,["overall_seller_percent"],null),
      dispute_response:pick(d,["dispute_response"],""),
      dispute_response_at:pick(d,["dispute_response_at"],0),
      dispute_response_count:pick(d,["dispute_response_count"],0),
      dispute_reply:pick(d,["dispute_reply"],""),
      dispute_reply_at:pick(d,["dispute_reply_at"],0),
      dispute_reply_count:pick(d,["dispute_reply_count"],0),
      cancel_request_proposer:pick(d,["cancel_requested_by"],""),
      settlement_proposer:pick(d,["settlement_proposer"],""),
      settlement_percent:pick(d,["settlement_percent"],0),
      settlement_nonce:pick(d,["settlement_nonce"],0),
      settlement_expires_at:pick(d,["settlement_expires_at"],0),
      outcome:pick(d,["outcome"],""),
      result_recorded:pick(d,["result_recorded"],null),
      review_text:pick(d,["review_text"],""),
      review_at:pick(d,["review_at"],0),
      review_reply_text:pick(d,["review_reply_text"],""),
      review_reply_at:pick(d,["review_reply_at"],0),
      activated_at:pick(d,["activated_at"],deal.createdAt),
      first_activated_at:pick(d,["first_activated_at"],0),
      delivery_deadline:deal.deliveryDeadline,review_deadline:deal.reviewDeadline,
    },0,deal)];
    deal.single=true;
  }
  if(deal.sellerAssigned===null||deal.sellerAssigned===undefined)
    deal.sellerAssigned=!isZero(deal.seller)&&deal.state!=="LISTED";
  else deal.sellerAssigned=boolValue(deal.sellerAssigned);
  if(!deal.amountWei||deal.amountWei==="0"){
    let sum=0n; for(const m of deal.milestones){
      try{sum+=BigInt(m.originalAmountWei||m.amountWei);}catch(e){}}
    deal.amountWei=sum.toString();
  }
  /* Funded range top minus the winning price, refunded
     to the buyer at bid acceptance (interface 27):
     amountWei plus this is what was escrowed. Derived
     from the range and the agreed price, never trusted
     from the payload alone, so pre-27 deals reconcile
     the same way; "0" while listed and fixed-price. */
  deal.budgetExcessRefundedWei=deal.isBudgetRange
    &&deal.sellerAssigned
    &&BigInt(deal.budgetMaxWei)>BigInt(deal.amountWei)
    ?(BigInt(deal.budgetMaxWei)-BigInt(deal.amountWei))
      .toString()
    :"0";
  /* Still-locked vs already-paid-out (locked_amount_wei /
     paid_out_amount_wei): the contract view carries both, and
     they sum to the funded total. Older deployments omit them,
     so derive the same split from the milestones -- unclosed
     remainders are still locked (a partial release already
     reduced its milestone to the remainder), the rest of the
     total has paid out. A present pair that does not add up to
     the total is malformed payload, not money movement: fall
     back to the derived split rather than display amounts
     that never moved. One present field within the total is
     trusted and the other is its remainder. */
  const totalWei=BigInt(deal.amountWei);
  let derivedLocked=0n;
  for(const m of deal.milestones)
    if(!["RELEASED","SETTLED","CANCELLED"].includes(m.state))
      derivedLocked+=BigInt(m.amountWei);
  let lockedWei=derivedLocked;
  let paidOutWei=totalWei>derivedLocked?totalWei-derivedLocked:0n;
  const lockedRaw=pick(d,["locked_amount_wei","lockedAmountWei"],null);
  const paidRaw=pick(d,["paid_out_amount_wei","paidOutAmountWei"],null);
  const lockedField=lockedRaw===null?null:BigInt(weiString(lockedRaw));
  const paidField=paidRaw===null?null:BigInt(weiString(paidRaw));
  if(lockedField!==null&&paidField!==null){
    if(lockedField+paidField===totalWei){
      lockedWei=lockedField; paidOutWei=paidField;
    }
  }else if(lockedField!==null&&lockedField<=totalWei){
    lockedWei=lockedField; paidOutWei=totalWei-lockedField;
  }else if(paidField!==null&&paidField<=totalWei){
    paidOutWei=paidField; lockedWei=totalWei-paidField;
  }
  deal.lockedAmountWei=lockedWei.toString();
  deal.paidOutAmountWei=paidOutWei.toString();
  return deal;
}
/* One row per deal id, first spelling wins: a page that
   repeats a deal (offset ignored upstream, pages spliced
   by hand) otherwise renders the card twice and feeds the
   duplicate into every derivation below -- the statement
   double-counted it, the batch dialog chunked it twice.
   Price guidance and recommendations already dedupe this
   way; the board read now does too. */
const normDeals=raw=>{
  const seen=new Set();
  return asList(raw).map(normDeal).filter(Boolean)
    .filter(d=>!seen.has(d.id)&&seen.add(d.id))
    .sort((a,b)=>b.id-a.id);
};
/* The derivations over normalized deals judge identity the
   same way when handed a spliced list directly: a deal
   with no safe id, or one already seen, contributes once
   at most. Returns true when the deal may contribute. */
function claimDealId(seen,deal){
  if(!deal||typeof deal!=="object"
      ||!Number.isSafeInteger(deal.id)||deal.id<0
      ||seen.has(deal.id)) return false;
  seen.add(deal.id);
  return true;
}

/* ---- money movement derived from milestone states ---- */
const CLOSED_MS=["RELEASED","SETTLED","CANCELLED"];
function msWei(m){ return weiValue(m&&m.amountWei)??0n; }
/* What a cancellation / expiry / timeout refund actually returns:
   only milestones still OPEN or PENDING. Closed ones never refund. */
function refundableWei(deal,fromIndex=0){
  let sum=0n;
  for(const m of deal.milestones)
    if(m.index>=fromIndex&&(m.state==="OPEN"||m.state==="PENDING")) sum+=msWei(m);
  return sum.toString();
}
/* Seller/buyer split of one milestone once it has closed.
   sellerWei is everything the seller got from the milestone,
   any partial release included; buyerWei is only the refund
   of the remainder (the partial release never refunds), and
   percent is the overall share of the original amount. With
   no partial release this is exactly the closing split. */
function closedSplit(m){
  let partial=weiValue(m.partialReleasedWei)??0n;
  if(partial<0n) partial=0n;
  const overall=(m.overallSellerPercent===null
      ||m.overallSellerPercent===undefined)
    ?null:num(m.overallSellerPercent);
  if(m.state==="CANCELLED")
    return {sellerWei:partial.toString(),
      buyerWei:msWei(m).toString(),
      percent:overall!==null?overall:num(m.partialReleasePercent,0)};
  if(m.state!=="RELEASED"&&m.state!=="SETTLED") return null;
  const st=m.settlement;
  if(st&&st.sellerWei!==null&&st.buyerWei!==null){
    const seller=weiValue(st.sellerWei), buyer=weiValue(st.buyerWei);
    if(seller!==null&&buyer!==null){
      /* A settlement split that is negative or does not add up
         to the milestone is malformed payload, not money
         movement: fall through to the percent split instead of
         showing amounts that never moved. A split of the
         remainder gains the partial release on the seller
         side; a split already covering the original amount
         stands as written. */
      if(seller>=0n&&buyer>=0n&&seller+buyer===msWei(m))
        return {sellerWei:(seller+partial).toString(),
          buyerWei:buyer.toString(),
          percent:partial>0n&&overall!==null?overall
            :(m.sellerPercent===null?null:num(m.sellerPercent))};
      if(partial>0n&&seller>=0n&&buyer>=0n
          &&seller+buyer===msWei(m)+partial)
        return {sellerWei:seller.toString(),
          buyerWei:buyer.toString(),
          percent:overall!==null?overall
            :(m.sellerPercent===null?null:num(m.sellerPercent))};
    }
  }
  const pct=m.state==="RELEASED"?100:(m.sellerPercent===null?0:num(m.sellerPercent));
  const split=splitWei(m.amountWei,pct);
  return {sellerWei:(BigInt(split.sellerWei)+partial).toString(),
    buyerWei:split.buyerWei,
    percent:partial>0n&&overall!==null?overall:pct};
}
/* ---- deadline-extension caps (mirror of the contract) ----
   Both extensions share one shape: a round may at most double
   the window it started with, and never pass the maximum
   window for its kind plus a bounded allowance past that
   maximum -- the smaller of 14 days and a quarter of the
   round's window, so a round starting at the maximum (a
   90-day delivery round, a 30-day review window) can still be
   extended instead of being the one window with none. */
const MAX_REVIEW_EXTENSIONS=3;
function extensionRoundCapSeconds(roundWindow,globalCap){
  if(!roundWindow) return globalCap;
  return Math.min(2*roundWindow,
    globalCap+Math.min(14*86400,Math.floor(roundWindow/4)));
}
/* Review-extension seconds still grantable on this milestone,
   or null when the deal payload omits the review window and
   only the contract can judge. The contract caps cumulative
   seconds (not a wall-clock deadline), so time a dispute
   paused the review clock does not consume the allowance. */
function reviewExtensionRemainingSeconds(deal,m){
  const window=deal?deal.reviewWindow:0;
  if(!window) return null;
  const cumulativeCap=Math.min(window,
    30*86400+Math.min(14*86400,Math.floor(window/4))-window);
  return cumulativeCap-((m&&m.reviewExtendedSeconds)||0);
}
/* The seller grants more review time: only on a delivered
   milestone, only before its current review deadline (a
   passed one releases in full and cannot be revived), at
   most 3 extensions per delivery round, and only while at
   least the 1-hour minimum still fits the cumulative cap.
   `now` is seconds, passed in so the check stays pure. */
function canExtendReviewDeadline(deal,m,me,now){
  if(!deal||!m||m.state!=="DELIVERED") return false;
  if(!sameAddr(me||"",deal.seller)) return false;
  const deadline=m.reviewDeadline||deal.reviewDeadline;
  if(!deadline||now>deadline) return false;
  if((m.reviewExtensionCount||0)>=MAX_REVIEW_EXTENSIONS) return false;
  const remaining=reviewExtensionRemainingSeconds(deal,m);
  return remaining===null||remaining>=3600;
}
/* ---- mutual cancellation (either party may propose) ----
   request_cancel is not the buyer's alone: a seller whose buyer
   went silent or changed the scope may propose too, the
   proposer alone may withdraw, and only the other party may
   approve -- assuming the buyer proposed would offer the
   seller an approve button for their own request and the
   buyer a withdraw button for the seller's, both reverts.
   The deal view names the proposer (cancel_requested_by);
   a pending request with no proposer on file predates
   either-side proposals, when only the buyer could file, so
   it reads as the buyer's, as the contract reads it. */
const MAX_CANCEL_REQUESTS=10;
function cancelRequestProposer(deal){
  if(!deal||!deal.cancelRequested) return "";
  return strValue(deal.cancelRequestedBy)
    ||strValue(deal.buyer);
}
/* "proposer" (may withdraw), "approver" (the other party, may
   approve), or "" (no request, or not a party to the deal). */
function cancelRequestRole(deal,me){
  const proposer=cancelRequestProposer(deal);
  if(!proposer||!me) return "";
  if(sameAddr(me,proposer)) return "proposer";
  return sameAddr(me,deal.buyer)||sameAddr(me,deal.seller)
    ?"approver":"";
}
/* Whether `me` may file a mutual-cancel request on the active
   milestone now, mirroring the contract: either party, a
   seller assigned (a listing cancels directly), not paused,
   no delivery waiting for review/judgment, before the
   delivery deadline, no live request already pending, and
   this side's per-milestone request cap not spent (one side
   cycling requests cannot spend the other's allowance).
   `now` is seconds, passed in so the check stays pure. The
   pending-seller-accept state is the caller's branch: such a
   deal is cancelled/rejected directly, never requested. */
function canRequestCancel(deal,active,me,now){
  if(!deal||!active||active.state!=="OPEN"||!me) return false;
  const isBuyer=sameAddr(me,deal.buyer);
  const isSeller=sameAddr(me,deal.seller);
  if(!isBuyer&&!isSeller) return false;
  if(!deal.sellerAssigned||deal.paused) return false;
  if((deal.milestones||[]).some(
    m=>m.state==="DELIVERED"||m.state==="DISPUTED")) return false;
  const deadline=active.deliveryDeadline||deal.deliveryDeadline;
  if(deadline&&now>deadline) return false;
  if(deal.cancelRequested
    &&!(deal.cancelRequestExpiresAt>0
      &&now>deal.cancelRequestExpiresAt)) return false;
  const spent=isBuyer
    ?(active.cancelRequestCount||0)
    :(active.sellerCancelRequestCount||0);
  return spent<MAX_CANCEL_REQUESTS;
}
/* ---- written seller reviews ----
   One immutable buyer review per recorded milestone result,
   with the seller's one reply beside it (leave_review /
   reply_to_review, interface 8) -- the qualitative half of
   the record, beside the outcome and overall percent that
   were actually recorded. Reviews move no reputation
   number. The window mirrors the contract: the buyer writes
   within 90 days of the close, the seller replies within
   90 days of the review. */
const MAX_REVIEW_CHARS=1000;
const REVIEW_WINDOW_SECONDS=90*86400;
/* Whether a milestone's result was recorded against the
   seller -- the same derivation the contract, backend and
   SDK apply. The stored flag decides when present; records
   predating it derive: released/settled recorded their
   close, a timeout or recorded-cancellation outcome was
   only ever stamped on the one active milestone that
   recorded, and an abandoned outcome recorded only when
   the milestone had actually activated (an abandonment
   stamps every refunded milestone, started or not). Takes
   the raw snake_case shape or a normalized milestone. */
function milestoneResultRecorded(m){
  if(!m||typeof m!=="object") return false;
  const flag=m.result_recorded!==undefined
    ?m.result_recorded:m.resultRecorded;
  if(typeof flag==="boolean") return flag;
  const state=strValue(m.state).toUpperCase();
  if(state==="RELEASED"||state==="SETTLED") return true;
  const outcome=strValue(m.outcome);
  if(outcome==="timeout"||outcome==="cancelled") return true;
  if(outcome==="abandoned")
    return num(m.first_activated_at!==undefined
      ?m.first_activated_at:m.firstActivatedAt,0)>0;
  return false;
}
/* Whether `me` may leave the review on this milestone now,
   mirroring the contract: the buyer, a seller assigned, a
   recorded result, no review yet, inside the window.
   `now` is seconds, passed in so the check stays pure. */
function canLeaveReview(deal,m,me,now){
  if(!deal||!m||!me||!deal.sellerAssigned) return false;
  if(!sameAddr(me,deal.buyer)) return false;
  if(!milestoneResultRecorded(m)||m.reviewText) return false;
  return m.closedAt>0&&now<=m.closedAt+REVIEW_WINDOW_SECONDS;
}
/* Whether `me` may answer the review now: the assigned
   seller, a review on file, no reply yet, inside the
   reply window. */
function canReplyToReview(deal,m,me,now){
  if(!deal||!m||!me||!deal.sellerAssigned) return false;
  if(!sameAddr(me,deal.seller)) return false;
  if(!m.reviewText||m.reviewReplyText) return false;
  return m.reviewAt>0&&now<=m.reviewAt+REVIEW_WINDOW_SECONDS;
}
/* A seller's review feed from normalized deals, newest
   first -- the same rows the contract's get_seller_reviews
   returns (interface 8) and the backend/SDK derive, built
   here from the history already read so the profile works
   against deployments that predate the view too. */
function buildSellerReviews(deals,address){
  const seller=strValue(address).toLowerCase();
  const rows=[],seen=new Set();
  for(const deal of deals||[]){
    if(!claimDealId(seen,deal)) continue;
    if(!deal.sellerAssigned||!sameAddr(deal.seller,seller))
      continue;
    for(const [mi,m] of (deal.milestones||[]).entries()){
      if(!m||typeof m!=="object") continue;
      if(typeof m.reviewText!=="string"||!m.reviewText
          ||!milestoneResultRecorded(m)) continue;
      const remainder=BigInt(weiString(m.amountWei));
      const partial=BigInt(weiString(m.partialReleasedWei));
      const original=BigInt(weiString(m.originalAmountWei))
        ||remainder+partial;
      rows.push({
        deal_id:deal.id,deal_title:strValue(deal.title),
        milestone_index:mi,milestone_title:strValue(m.title),
        buyer:strValue(deal.buyer).toLowerCase(),seller,
        outcome:strValue(m.outcome),
        overall_seller_percent:m.overallSellerPercent||0,
        original_amount_wei:original.toString(),
        closed_at:m.closedAt||0,
        review_text:m.reviewText,review_at:m.reviewAt||0,
        review_reply_text:strValue(m.reviewReplyText),
        review_reply_at:m.reviewReplyAt||0,
      });
    }
  }
  rows.sort((a,b)=>b.review_at-a.review_at
    ||b.deal_id-a.deal_id
    ||b.milestone_index-a.milestone_index);
  return {seller,total:rows.length,reviews:rows};
}
/* ---- budget-range bid book ----
   The bids behind a budget-range listing
   (create_open_deal_with_budget_range / place_bid /
   accept_bid, interface 13): the buyer funded the top of
   the range, sellers bid inside it, and the buyer picks
   one bid instead of the first seller locking the job at
   the full amount. The book rides in the deal view; the
   same rows the contract's get_bids returns and the
   backend/SDK derive. Entries the contract would never
   write (a malformed or repeated seller, a zero price, an
   unknown status) drop out rather than being repaired
   into bids nobody placed. */
const BID_STATUSES=["active","withdrawn","rejected",
  "accepted","not_selected","listing_closed"];
const MAX_BID_ENTRIES=200;
const MAX_ACTIVE_BIDS=50;
function normBids(raw){
  const list=typeof raw==="string"?parseMaybe(raw):raw;
  if(!Array.isArray(list)) return [];
  const bids=[], seen=new Set();
  for(const entry of list){
    if(bids.length>=MAX_BID_ENTRIES) break;
    if(!entry||typeof entry!=="object") continue;
    const seller=pickText(entry,["seller"],"").toLowerCase();
    if(!isAddr(seller)||isZero(seller)||seen.has(seller)) continue;
    const amountWei=weiString(pick(entry,["amount_wei","amountWei"],0));
    if(amountWei==="0") continue;
    const status=pickText(entry,["status"],"").toLowerCase();
    if(!BID_STATUSES.includes(status)) continue;
    seen.add(seller);
    bids.push({seller,amountWei,
      note:pickText(entry,["note"],""),
      status,
      placedAt:num(pick(entry,["placed_at","placedAt"],0),0),
      updatedAt:num(pick(entry,["updated_at","updatedAt"],0),0),
      revisions:num(pick(entry,["revisions"],0),0)});
  }
  return bids;
}
/* One listing's book with the standing-bid summary a buyer
   compares by: active bids first, lowest price first (the
   order a buyer weighs them in), then the closed entries
   in placement order. lowest/highest bound the standing
   prices, null when none stand. */
function buildBids(deal){
  const bids=deal&&Array.isArray(deal.bids)?deal.bids:[];
  const active=bids.filter(b=>b.status==="active")
    .slice().sort((a,b)=>{
      const x=BigInt(weiString(a.amountWei)),
        y=BigInt(weiString(b.amountWei));
      return x<y?-1:x>y?1:a.placedAt-b.placedAt;
    });
  const closed=bids.filter(b=>b.status!=="active");
  return {
    total:bids.length,
    activeCount:active.length,
    lowestActiveWei:active.length?active[0].amountWei:null,
    highestActiveWei:active.length
      ?active[active.length-1].amountWei:null,
    bids:[...active,...closed],
  };
}
function myBid(deal,account){
  if(!deal||!account) return null;
  return (deal.bids||[]).find(b=>sameAddr(b.seller,account))||null;
}
/* Whether the connected account may place / revise a bid:
   a live range listing, not the buyer, not past the
   listing deadline. The rating floor is the contract's to
   judge at placement; the form warns instead of guessing
   the seller's record here. */
function canPlaceBid(deal,account,now){
  if(!deal||!account||!deal.isBudgetRange) return false;
  if(deal.state!=="LISTED"||deal.sellerAssigned) return false;
  if(sameAddr(account,deal.buyer)) return false;
  const at=now===undefined?nowSec():now;
  if(deal.listingDeadline>0&&at>deal.listingDeadline) return false;
  return true;
}
function canWithdrawBid(deal,account,now){
  /* The exit lands even after the listing deadline has
     passed, while the listing still stands unrefunded
     (interface 25): an expired listing can no longer be
     bid on or awarded, but its book still reads the bid
     as active and the seller may take it off the table
     without waiting on the expiry refund. The button
     gates that expired case on expiredBidWithdrawal. */
  if(!deal||!account||!deal.isBudgetRange) return false;
  if(deal.state!=="LISTED"||deal.sellerAssigned) return false;
  if(sameAddr(account,deal.buyer)) return false;
  const bid=myBid(deal,account);
  return !!bid&&bid.status==="active";
}
/* Buyer declining a standing bid on a live range listing
   (reject_bid, interface 25): the exact bid read is
   bound by amount and revision, like accept_bid, so a
   revision after the read reverts instead of declining
   terms never seen. */
function canRejectBid(deal,account,now){
  return canAcceptBid(deal,account,now);
}
/* Buyer picking a standing bid on a live range listing. */
function canAcceptBid(deal,account,now){
  if(!deal||!account||!deal.isBudgetRange) return false;
  if(deal.state!=="LISTED"||deal.sellerAssigned) return false;
  if(!sameAddr(account,deal.buyer)) return false;
  const at=now===undefined?nowSec():now;
  if(deal.listingDeadline>0&&at>deal.listingDeadline) return false;
  return deal.activeBidCount>0;
}
/* ---- saved sellers ----
   The following list behind follow_seller / unfollow_seller
   (interface 10): a public bookmark for repeat hiring, at
   most MAX_FOLLOWING sellers per follower, newest follow
   first. It moves no reputation number and clears no
   rating floor. The same rows the contract's get_following
   returns and the backend/SDK derive, replayed here from
   activity entries so the list also reads against
   deployments that predate the view (their log carries no
   bookmarks yet). */
/* Activity entries in replay order: seq is the log's own
   identity, judged as written (a decimal string is the
   tolerant spelling num() accepts; true, ["2"] and "0x2"
   name no position) and deduped, so a malformed or
   page-overlap-duplicated entry cannot reorder the replay
   or spend a change cap twice -- the audit log already
   judges its trail this way. */
function orderedActivity(activity){
  const seen=new Set(),ordered=[];
  for(const entry of activity||[]){
    if(!entry||typeof entry!=="object") continue;
    const seq=num(entry.seq,-1);
    if(!Number.isSafeInteger(seq)||seq<0||seen.has(seq))
      continue;
    seen.add(seq);
    ordered.push(entry);
  }
  return ordered.sort((a,b)=>num(a.seq,0)-num(b.seq,0));
}
const MAX_FOLLOWING=200;
function buildFollowing(activity,address){
  const follower=strValue(address).toLowerCase();
  const follows=new Map();
  const ordered=orderedActivity(activity);
  for(const entry of ordered){
    if(entry.action!=="seller_followed"
      &&entry.action!=="seller_unfollowed") continue;
    const actor=strValue(entry.actor).toLowerCase();
    const match=/(?:^|\s)seller=(0x[0-9a-fA-F]{40})(?:\s|$)/
      .exec(strValue(entry.detail));
    const seller=match?match[1].toLowerCase():null;
    if(!actor||!seller||actor!==follower) continue;
    if(isZero(actor)||isZero(seller)||actor===seller) continue;
    if(entry.action==="seller_followed"){
      if(follows.has(seller)||follows.size>=MAX_FOLLOWING)
        continue;
      follows.set(seller,{seller,
        followed_at:num(entry.ts,0)>0?num(entry.ts,0):0,
        seq:num(entry.seq,0)});
    }else follows.delete(seller);
  }
  const rows=[...follows.values()]
    .sort((a,b)=>b.seq-a.seq||b.followed_at-a.followed_at)
    .map(({seller,followed_at})=>({seller,followed_at}));
  return {follower,total:rows.length,following:rows};
}
/* Whether a following page (on-chain or derived) already
   saves this seller. */
function isFollowingSeller(page,seller){
  const rows=page&&Array.isArray(page.following)
    ?page.following:[];
  return rows.some(row=>row&&sameAddr(row.seller,seller));
}
/* ---- seller availability (interface 15) ----
   Replay of seller_availability_set / _cleared activity,
   mirroring the contract and the backend/SDK derivation:
   only the seller's own entries count, the return time must
   sit 1 hour to 90 days past the entry, the note (carried
   hex-encoded in the detail) at most 280 characters, an
   identical repeat and a clear with nothing live are
   ignored, and at most 20 sets land in any rolling
   30 days. Clearing a standing mark is exempt from that
   cap (interface 22) but still records a change instant.
   A lapsed mark reads available again. */
const AVAILABILITY_MIN_SECONDS=3600;
const AVAILABILITY_MAX_SECONDS=90*24*60*60;
const AVAILABILITY_NOTE_CHARS=280;
const AVAILABILITY_MAX_CHANGES=20;
const AVAILABILITY_CHANGE_WINDOW=30*24*60*60;
function availabilityNoteFromHex(hex){
  if(typeof hex!=="string"||hex.length%2
      ||!/^[0-9a-fA-F]*$/.test(hex)) return null;
  const bytes=new Uint8Array(hex.length/2);
  for(let i=0;i<bytes.length;i++)
    bytes[i]=parseInt(hex.slice(i*2,i*2+2),16);
  try{
    const note=new TextDecoder("utf-8",{fatal:true})
      .decode(bytes);
    /* Round-trip: overlong or surrogate encodings decode
       leniently in some engines; only canonical UTF-8 the
       contract could have written counts. */
    const back=new TextEncoder().encode(note);
    if(back.length!==bytes.length
        ||back.some((b,i)=>b!==bytes[i])) return null;
    return note;
  }catch(_){ return null; }
}
function buildSellerAvailability(activity,address,nowSeconds){
  const seller=strValue(address).toLowerCase();
  const now=Number.isSafeInteger(nowSeconds)
    ?nowSeconds:Math.floor(Date.now()/1000);
  const view={seller,available:true,unavailable:false,
    unavailable_until:0,note:"",set_at:0,
    seconds_remaining:0};
  if(!isAddr(seller)||isZero(seller)) return view;
  let live=null;
  const changes=[];
  const ordered=orderedActivity(activity);
  for(const entry of ordered){
    if(entry.action!=="seller_availability_set"
        &&entry.action!=="seller_availability_cleared")
      continue;
    const actor=strValue(entry.actor).toLowerCase();
    const detail=strValue(entry.detail);
    const match=/(?:^|\s)seller=(0x[0-9a-fA-F]{40})(?:\s|$)/
      .exec(detail);
    if(!match||match[1].toLowerCase()!==seller
        ||actor!==seller) continue;
    const ts=num(entry.ts,0);
    if(!Number.isSafeInteger(ts)||ts<=0) continue;
    while(changes.length
        &&changes[0]<=ts-AVAILABILITY_CHANGE_WINDOW)
      changes.shift();
    if(entry.action==="seller_availability_cleared"){
      /* Exempt from the change cap (interface 22), but the
         instant still records against it. */
      if(!live||live.unavailable_until<=ts) continue;
      live=null; changes.push(ts); continue;
    }
    if(changes.length>=AVAILABILITY_MAX_CHANGES) continue;
    const untilMatch=/(?:^|\s)unavailable_until=(\d+)(?:\s|$)/
      .exec(detail);
    const noteMatch=/(?:^|\s)note_hex=([0-9a-fA-F]*)(?:\s|$)/
      .exec(detail);
    if(!untilMatch||!noteMatch) continue;
    const until=Number(untilMatch[1]);
    const note=availabilityNoteFromHex(noteMatch[1]);
    if(!Number.isSafeInteger(until)||note===null) continue;
    if(until-ts<AVAILABILITY_MIN_SECONDS
        ||until-ts>AVAILABILITY_MAX_SECONDS) continue;
    if(charCount(note)>AVAILABILITY_NOTE_CHARS
        ||textFieldProblem(note)) continue;
    if(live&&live.unavailable_until>ts
        &&live.unavailable_until===until&&live.note===note)
      continue;
    live={unavailable_until:until,note,set_at:ts};
    changes.push(ts);
  }
  if(live&&live.unavailable_until>now){
    view.available=false; view.unavailable=true;
    view.unavailable_until=live.unavailable_until;
    view.note=live.note; view.set_at=live.set_at;
    view.seconds_remaining=live.unavailable_until-now;
  }
  return view;
}
/* ---- buyer spending limits (interface 16) ----
   Replay of buyer_spending_limits_set / _cleared plus the
   creation entries whose amount_wei fills the rolling
   window, mirroring the contract and the backend/SDK
   derivation: only the buyer's own entries count, lowering
   a cap lands at the entry, raising or clearing pends
   24 hours (the pending instant in the detail must match
   that rule), an identical repeat and a clear with nothing
   standing are ignored, at most 20 changes land in any
   rolling 30 days, and a creation past the standing caps
   never landed so it proves no spend. Cancelling a pending
   raise and entering the emergency freeze are exempt from
   that cap (interface 22) but still record a change
   instant. */
const SPENDING_WINDOW_SECONDS=24*60*60;
const SPEND_BUCKET_SECONDS=60*60;
const SPENDING_LIMIT_INCREASE_DELAY=24*60*60;
const SPENDING_MAX_CHANGES=20;
const SPENDING_CHANGE_WINDOW=30*24*60*60;
/* Contract MIN_ESCROW_AMOUNT_WEI: a per-deal cap below it
   freezes new deals (the emergency stop). */
const SPENDING_MIN_ESCROW_WEI=10000000000000000n;
function spendingDetailWei(detail,name){
  const match=new RegExp(
    "(?:^|\\s)"+name+"=(\\d+)(?:\\s|$)").exec(detail);
  return match?BigInt(match[1]):null;
}
function buildBuyerSpendingLimits(activity,address,nowSeconds){
  const buyer=strValue(address).toLowerCase();
  const now=Number.isSafeInteger(nowSeconds)
    ?nowSeconds:Math.floor(Date.now()/1000);
  const view={buyer,limited:false,per_deal_max_wei:"0",
    window_max_wei:"0",window_seconds:SPENDING_WINDOW_SECONDS,
    window_used_wei:"0",window_remaining_wei:null,
    pending_per_deal_max_wei:null,
    pending_window_max_wei:null,pending_effective_at:0,
    set_at:0};
  if(!isAddr(buyer)||isZero(buyer)) return view;
  let perDeal=0n,window=0n,pending=null,pendingAt=0,setAt=0;
  const changes=[],buckets=new Map();
  const promote=at=>{
    if(pending&&pendingAt>0&&pendingAt<=at){
      perDeal=pending[0]; window=pending[1];
      pending=null; pendingAt=0;
    }
  };
  const usedAt=at=>{
    let used=0n;
    for(const [start,amount] of buckets)
      if(start+SPEND_BUCKET_SECONDS
          >at-SPENDING_WINDOW_SECONDS) used+=amount;
    return used;
  };
  const isRaise=(current,next)=>
    current>0n&&(next===0n||next>current);
  const ordered=orderedActivity(activity);
  for(const entry of ordered){
    const isLimit=entry.action==="buyer_spending_limits_set"
      ||entry.action==="buyer_spending_limits_cleared";
    const isCreate=entry.action==="deal_created"
      ||entry.action==="open_deal_created";
    if(!isLimit&&!isCreate) continue;
    const actor=strValue(entry.actor).toLowerCase();
    if(actor!==buyer) continue;
    const ts=num(entry.ts,0);
    if(!Number.isSafeInteger(ts)||ts<=0) continue;
    promote(ts);
    const detail=strValue(entry.detail);
    if(isCreate){
      const amount=spendingDetailWei(detail,"amount_wei");
      if(amount===null||amount===0n) continue;
      if(perDeal>0n&&amount>perDeal) continue;
      if(window>0n&&usedAt(ts)+amount>window) continue;
      const start=Math.floor(ts/SPEND_BUCKET_SECONDS)
        *SPEND_BUCKET_SECONDS;
      buckets.set(start,(buckets.get(start)||0n)+amount);
      continue;
    }
    const named=/(?:^|\s)buyer=(0x[0-9a-fA-F]{40})(?:\s|$)/
      .exec(detail);
    if(!named||named[1].toLowerCase()!==buyer) continue;
    const nextPerDeal=spendingDetailWei(
      detail,"per_deal_max_wei");
    const nextWindow=spendingDetailWei(
      detail,"window_max_wei");
    const nextPendingAt=spendingDetailWei(
      detail,"pending_effective_at");
    if(nextPerDeal===null||nextWindow===null
        ||nextPendingAt===null) continue;
    if(entry.action==="buyer_spending_limits_cleared"
        &&(nextPerDeal!==0n||nextWindow!==0n)) continue;
    if(entry.action==="buyer_spending_limits_cleared"
        &&perDeal===0n&&window===0n&&!pending) continue;
    if(pending&&nextPerDeal===pending[0]
        &&nextWindow===pending[1]) continue;
    if(!pending&&nextPerDeal===perDeal
        &&nextWindow===window) continue;
    const raisePerDeal=isRaise(perDeal,nextPerDeal);
    const raiseWindow=isRaise(window,nextWindow);
    const raise=raisePerDeal||raiseWindow;
    const expected=raise
      ?ts+SPENDING_LIMIT_INCREASE_DELAY:0;
    if(Number(nextPendingAt)!==expected) continue;
    /* Safe-direction exemptions (interface 22), mirroring
       the contract: cancelling a pending raise, or entering
       the emergency freeze from a state not already frozen. */
    const cancelsPending=!!pending
      &&nextPerDeal===perDeal&&nextWindow===window;
    const entersFreeze=!raisePerDeal&&!raiseWindow
      &&nextPerDeal>0n&&nextPerDeal<SPENDING_MIN_ESCROW_WEI
      &&!(perDeal>0n&&perDeal<SPENDING_MIN_ESCROW_WEI);
    while(changes.length
        &&changes[0]<=ts-SPENDING_CHANGE_WINDOW)
      changes.shift();
    if(!cancelsPending&&!entersFreeze
        &&changes.length>=SPENDING_MAX_CHANGES) continue;
    perDeal=isRaise(perDeal,nextPerDeal)?perDeal:nextPerDeal;
    window=isRaise(window,nextWindow)?window:nextWindow;
    pending=raise?[nextPerDeal,nextWindow]:null;
    pendingAt=expected; setAt=ts; changes.push(ts);
  }
  promote(now);
  const used=usedAt(now);
  view.limited=perDeal>0n||window>0n;
  view.per_deal_max_wei=perDeal.toString();
  view.window_max_wei=window.toString();
  view.window_used_wei=used.toString();
  view.window_remaining_wei=window>0n
    ?(window>used?window-used:0n).toString():null;
  view.pending_per_deal_max_wei=pending
    ?pending[0].toString():null;
  view.pending_window_max_wei=pending
    ?pending[1].toString():null;
  view.pending_effective_at=pendingAt;
  view.set_at=setAt;
  return view;
}
/* Which standing cap a funded amount would break, judged
   the way the contract judges a creation: "perDeal" past
   the per-deal cap, "window" past what remains of the
   rolling window, null when it fits (or no caps stand).
   The create flows check this before signing so the buyer
   hears it from the form, not from a revert. */
function spendingLimitBlock(limits,amountWei){
  if(!limits||typeof limits!=="object") return null;
  /* weiValue, not BigInt: a hex/boolean/array cap spelling
     is a malformed limits read (no cap stands), and the
     raw BigInt on the cap fields threw out of the create
     form's validation instead of naming no block. */
  const amount=weiValue(amountWei);
  if(amount===null) return null;
  const perDeal=weiValue(limits.per_deal_max_wei)??0n;
  if(perDeal>0n&&amount>perDeal) return "perDeal";
  const window=weiValue(limits.window_max_wei)??0n;
  if(window>0n
      &&(weiValue(limits.window_used_wei)??0n)+amount>window)
    return "window";
  return null;
}
/* ---- deal audit trail ----
   Every activity entry naming one deal, oldest first --
   the chronological record the contract's get_deal_activity
   returns (interface 11) and the backend/SDK export derive.
   Built here from activity entries already read (or paged
   in by the app), so the export also works against
   deployments that predate the view: there the app scopes
   the global log to the deal and flags the file incomplete
   if the walk could not cover it. Deal-less entries belong
   to no trail; the detail is what the log records publicly
   (a delivery URL's origin, never a full signed URL). */
const AUDIT_LOG_CSV_COLUMNS=[
  "seq","ts","ts_iso","deal_id","milestone_index",
  "action","actor","detail",
];
function buildAuditLog(activity,dealId,complete=true){
  const id=num(dealId,0);
  const seen=new Set(), entries=[];
  for(const entry of activity||[]){
    if(!entry||typeof entry!=="object") continue;
    if(num(entry.deal_id,-1)!==id) continue;
    const seq=num(entry.seq,-1);
    if(!Number.isSafeInteger(seq)||seq<0||seen.has(seq)) continue;
    seen.add(seq);
    entries.push({
      seq,
      ts:num(entry.ts,0)>0?num(entry.ts,0):0,
      deal_id:id,
      milestone_index:num(entry.milestone_index,-1),
      action:strValue(entry.action),
      actor:strValue(entry.actor).toLowerCase(),
      detail:strValue(entry.detail),
    });
  }
  entries.sort((a,b)=>a.seq-b.seq);
  return {deal_id:id,total:entries.length,
    complete:complete!==false,
    first_seq:entries.length?entries[0].seq:null,
    last_seq:entries.length?entries[entries.length-1].seq:null,
    entries};
}
function auditLogCsv(auditLog){
  const iso=seconds=>{
    const at=num(seconds,0);
    if(!(at>0)||at>MAX_ISO_SECONDS) return "";
    const d=new Date(at*1000);
    return Number.isNaN(d.getTime())?"":d.toISOString();
  };
  const lines=[AUDIT_LOG_CSV_COLUMNS.join(",")];
  for(const entry of (auditLog&&auditLog.entries)||[]){
    if(!entry||typeof entry!=="object") continue;
    const values={...entry,ts_iso:iso(entry.ts)};
    lines.push(AUDIT_LOG_CSV_COLUMNS
      .map(column=>statementCsvCell(values[column])).join(","));
  }
  return "\uFEFF"+lines.join("\r\n")+"\r\n";
}
/* ---- deadline reminder schedule ----
   One party's live deadlines, soonest first -- the rows
   the contract's get_deadline_reminders returns
   (interface 12) and the backend/SDK derive, built here
   from the normalized deals already read so the schedule
   also works against deployments that predate the view.
   Only deadlines the address must act on are listed, each
   with the reminder instants (7 days, 1 day and 1 hour
   before) a calendar alarm fires at. Lapsed but still
   actionable deadlines stay, flagged overdue, naming
   claim_timeout -- the call that can still land -- rather
   than the pre-deadline action that would now only revert
   (interface 22; a listing expiry keeps cancel_deal, and a
   judge row at the failure cap names claim_timeout even
   before its deadline); expired offers and review windows
   drop out. */
const REMINDER_LEAD_SECONDS=[7*86400,86400,3600];
const DEFAULT_REMINDER_HORIZON_SECONDS=30*86400;
const MAX_REMINDER_HORIZON_SECONDS=90*86400;
const REMINDER_KINDS=[
  "listing_expiry","seller_accept_due","pause_expiry",
  "delivery_due","review_due","dispute_response_due",
  "dispute_reply_due","judge_due","cancel_request_expiry",
  "settlement_offer_expiry","review_write_due",
  "review_reply_due",
];
/* ---- bulk deal actions (interface 14) ----
   One party's loaded deals grouped by the housekeeping
   action batch_deal_actions could settle for each right
   now -- cancel (the buyer's unilateral cancel), expire
   (a lapsed listing / seller-accept / pause deadline) and
   accept_delivery (a delivered milestone inside its
   review window, or a disputed one inside its judge
   window, named at its current delivery version) -- with
   ready-made chunks of at most MAX_BATCH_ITEMS whose
   itemsJson is the exact contract argument. Eligibility
   mirrors the contract, boundary included, so the bulk
   bar never offers a deal the batch would only refuse;
   a deal that moves between render and signing still
   reports its reason per item instead of reverting the
   rest. Pure: the app owns the loaded deals and signing. */
const MAX_BATCH_ITEMS=20;
const BATCH_ACTIONS=["cancel","expire","accept_delivery"];
function buildBatchActions(deals,address,nowSeconds){
  const me=strValue(address).toLowerCase();
  const now=num(nowSeconds,0)>0?num(nowSeconds,0)
    :Math.floor(Date.now()/1000);
  const found={cancel:[],expire:[],accept_delivery:[]};
  const seen=new Set();
  for(const deal of deals||[]){
    if(!claimDealId(seen,deal)) continue;
    const isBuyer=sameAddr(me,deal.buyer);
    const isParty=isBuyer
      ||(deal.sellerAssigned&&sameAddr(me,deal.seller));
    if(!isParty) continue;
    const milestones=(deal.milestones||[])
      .filter(m=>m&&typeof m==="object");
    const waiting=milestones.some(
      m=>m.state==="DELIVERED"||m.state==="DISPUTED");
    let refundable=0n;
    for(const m of milestones)
      if(m.state==="OPEN"||m.state==="PENDING")
        refundable+=BigInt(weiString(m.amountWei));
    const base={dealId:deal.id,title:strValue(deal.title),
      state:strValue(deal.state)};
    if(isBuyer&&!waiting){
      let eligible=false;
      if(!deal.sellerAssigned) eligible=deal.state==="LISTED";
      else if(!deal.sellerAccepted)
        eligible=deal.state==="PENDING_SELLER_ACCEPT";
      else if(!deal.paused){
        const active=milestones.find(m=>m.state==="OPEN");
        if(active&&!(active.deliveryVersion>0)){
          const anchor=active.firstActivatedAt||active.activatedAt;
          eligible=anchor>0&&deal.deliveryWindow>0
            &&now<=anchor+Math.floor(deal.deliveryWindow/2);
        }
      }
      if(eligible) found.cancel.push(
        {...base,amountWei:refundable.toString()});
    }
    if(!waiting){
      let kind=null;
      if(!deal.sellerAssigned&&deal.state==="LISTED"
          &&deal.listingDeadline>0&&now>deal.listingDeadline)
        kind="listing_expired";
      else if(deal.sellerAssigned&&!deal.sellerAccepted
          &&deal.state==="PENDING_SELLER_ACCEPT"
          &&now>deal.sellerAcceptDeadline)
        kind="seller_accept_expired";
      else if(deal.paused&&deal.state==="PAUSED"
          &&now>deal.pauseDeadline)
        kind="pause_expired";
      if(kind) found.expire.push(
        {...base,kind,amountWei:refundable.toString()});
    }
    if(isBuyer){
      for(const [mi,m] of (deal.milestones||[]).entries()){
        if(!m||typeof m!=="object") continue;
        if(m.state!=="DELIVERED"&&m.state!=="DISPUTED") continue;
        const deadline=m.state==="DISPUTED"
          ?m.judgeDeadline:(m.reviewDeadline||deal.reviewDeadline);
        if(deadline>0&&now<=deadline)
          found.accept_delivery.push({...base,
            milestoneIndex:mi,milestoneState:m.state,
            expectedDeliveryVersion:m.deliveryVersion||0,
            amountWei:weiString(m.amountWei)});
        break;
      }
    }
  }
  const groups=BATCH_ACTIONS.map(action=>{
    const items=found[action].sort((a,b)=>a.dealId-b.dealId);
    const chunks=[];
    for(let i=0;i<items.length;i+=MAX_BATCH_ITEMS){
      const slice=items.slice(i,i+MAX_BATCH_ITEMS);
      chunks.push({
        count:slice.length,
        totalAmountWei:slice.reduce(
          (sum,item)=>sum+BigInt(item.amountWei),0n).toString(),
        items:slice,
        itemsJson:JSON.stringify(slice.map(item=>
          action==="accept_delivery"
            ?{deal_id:item.dealId,
              milestone_index:item.milestoneIndex,
              expected_delivery_version:
                item.expectedDeliveryVersion}
            :{deal_id:item.dealId})),
      });
    }
    return {action,total:items.length,
      totalAmountWei:items.reduce(
        (sum,item)=>sum+BigInt(item.amountWei),0n).toString(),
      items,chunks};
  });
  return {address:me,maxBatchItems:MAX_BATCH_ITEMS,groups};
}
/* The batch dialog confirms a named set of deals at named
   amounts; before sending, every confirmed item must still
   be eligible at the same amount (and, for accept_delivery,
   the same delivery version) in a fresh grouping. A deal
   that newly becomes eligible meanwhile does not block the
   confirmed set -- sending exactly what was confirmed is
   the point -- but one that moved, closed or changed
   amount stops the batch instead of signing terms the
   dialog never showed. */
function batchConfirmedStillEligible(confirmed,fresh){
  if(!confirmed||!fresh||confirmed.action!==fresh.action)
    return false;
  const standing=new Map((fresh.items||[]).map(
    item=>[item.dealId,item]));
  return (confirmed.items||[]).every(item=>{
    const now=standing.get(item.dealId);
    return !!now
      &&String(now.amountWei)===String(item.amountWei)
      &&(confirmed.action!=="accept_delivery"
        ||(now.milestoneIndex===item.milestoneIndex
          &&now.expectedDeliveryVersion
            ===item.expectedDeliveryVersion));
  });
}
function buildReminders(deals,address,nowSeconds,horizonSeconds){
  const me=strValue(address).toLowerCase();
  const now=num(nowSeconds,0)>0?num(nowSeconds,0)
    :Math.floor(Date.now()/1000);
  let horizon=num(horizonSeconds,0);
  if(horizon<=0) horizon=DEFAULT_REMINDER_HORIZON_SECONDS;
  if(horizon>MAX_REMINDER_HORIZON_SECONDS)
    horizon=MAX_REMINDER_HORIZON_SECONDS;
  const rows=[],seen=new Set();
  for(const deal of deals||[]){
    if(!claimDealId(seen,deal)) continue;
    const isBuyer=sameAddr(me,deal.buyer);
    const isSeller=deal.sellerAssigned&&sameAddr(me,deal.seller);
    if(!isBuyer&&!isSeller) continue;
    const role=isBuyer?"buyer":"seller";
    const counterparty=strValue(
      role==="buyer"?deal.seller:deal.buyer).toLowerCase();
    const locked=deal.lockedAmountWei||"0";
    const add=(m,kind,action,deadline,amountWei,hardExpiry,
        overdueAction,mi=-1)=>{
      const at=num(deadline,0);
      if(at<=0||at>now+horizon) return;
      if(hardExpiry&&now>at) return;
      if(overdueAction&&now>at) action=overdueAction;
      const remaining=at-now;
      const remindAt=REMINDER_LEAD_SECONDS
        .map(lead=>at-lead).filter(instant=>instant>0);
      let nextRemindAt=remindAt.find(instant=>instant>now)||0;
      if(!nextRemindAt&&at>now) nextRemindAt=now;
      rows.push({
        deal_id:deal.id,deal_title:strValue(deal.title),
        milestone_index:m?mi:-1,
        milestone_title:m?strValue(m.title):"",
        kind,role,actor:me,counterparty,action,
        deadline:at,seconds_remaining:remaining,
        overdue:now>at,
        urgency:remaining<0?"overdue"
          :remaining<=3600?"within_1h"
          :remaining<=86400?"within_24h"
          :remaining<=7*86400?"within_7d":"scheduled",
        remind_at:remindAt,next_remind_at:nextRemindAt,
        amount_wei:weiString(amountWei),
        deal_state:strValue(deal.state),
        milestone_state:m?strValue(m.state):"",
      });
    };
    if(deal.state==="LISTED"&&role==="buyer")
      add(null,"listing_expiry","cancel_deal",
        deal.listingDeadline,locked);
    /* The party who owes the pre-deadline action carries
       the row from the start; the counterparty joins once
       the deadline has lapsed (interface 25), when
       claim_timeout is theirs to make as much as the
       silent party's. */
    const lapsed=deadline=>num(deadline,0)>0
      &&now>num(deadline,0);
    if(deal.state==="PENDING_SELLER_ACCEPT"
        &&(role==="seller"||lapsed(deal.sellerAcceptDeadline)))
      add(null,"seller_accept_due","accept_deal",
        deal.sellerAcceptDeadline,locked,false,"claim_timeout");
    if(deal.paused&&(role==="buyer"||lapsed(deal.pauseDeadline)))
      add(null,"pause_expiry","continue_deal",
        deal.pauseDeadline,locked,false,"claim_timeout");
    if(deal.cancelRequested&&deal.sellerAssigned){
      const proposer=cancelRequestProposer(deal).toLowerCase();
      const activeIndex=(deal.milestones||[]).findIndex(
        m=>m&&typeof m==="object"&&!CLOSED_MS.includes(m.state));
      const active=activeIndex>=0
        ?deal.milestones[activeIndex]:null;
      if(proposer&&proposer!==me&&active)
        add(active,"cancel_request_expiry","approve_cancel",
          deal.cancelRequestExpiresAt,locked,true,null,
          activeIndex);
    }
    for(const [mi,m] of (deal.milestones||[]).entries()){
      if(!m||typeof m!=="object") continue;
      if(m.state==="OPEN"
          &&(role==="seller"
            ||lapsed(m.deliveryDeadline||deal.deliveryDeadline)))
        add(m,"delivery_due","submit_delivery",
          m.deliveryDeadline||deal.deliveryDeadline,locked,
          false,"claim_timeout",mi);
      else if(m.state==="DELIVERED"
          &&(role==="buyer"
            ||lapsed(m.reviewDeadline||deal.reviewDeadline)))
        add(m,"review_due","accept_delivery",
          m.reviewDeadline||deal.reviewDeadline,m.amountWei,
          false,"claim_timeout",mi);
      else if(m.state==="DISPUTED"){
        if(role==="seller"&&!m.disputeResponse
          &&!(m.judgeDeadline>0&&now>m.judgeDeadline))
          /* Due before adjudication unlocks, but the filing
             still lands until the judge deadline: once the
             unlock has passed the row points at that last
             filing moment instead of standing overdue
             (interface 26). */
          add(m,"dispute_response_due","respond_to_dispute",
            now<=m.judgeNextAt?m.judgeNextAt:m.judgeDeadline,
            m.amountWei,false,null,mi);
        if(role==="buyer"&&m.disputeResponse&&!m.disputeReply)
          /* The exchange's last filing is the buyer's, and
             it closes at the judge deadline (interface 26);
             past it the reply reverts, so the row drops
             out and the judge row remains. */
          add(m,"dispute_reply_due",
            "reply_to_dispute_response",m.judgeDeadline,
            m.amountWei,true,null,mi);
        /* At the failure cap (contract MAX_JUDGE_FAILURES)
           adjudication is exhausted and only the fallback
           claim remains, whatever the clock says. From
           interface 27 the row then points at when that
           claim becomes available, not the judge deadline
           days later: the last failure, when the cap was
           reached inside this dispute, or judgeNextAt,
           when the cap was spent in an earlier withdrawn
           dispute and this dispute's evidence period still
           gates the split. */
        const failures=num(m.judgeFailures,0);
        let judgeRowDeadline=m.judgeDeadline;
        if(failures>=3){
          const lastFailure=num(m.lastJudgeFailureAt,0);
          const disputedAt=num(m.disputedAt,0);
          const unlock=num(m.judgeNextAt,0);
          if(disputedAt>0&&lastFailure<=disputedAt&&unlock>0)
            judgeRowDeadline=unlock;
          else if(lastFailure>0)
            judgeRowDeadline=lastFailure;
        }
        add(m,"judge_due",
          failures>=3?"claim_timeout":"judge_delivery",
          judgeRowDeadline,m.amountWei,false,"claim_timeout",mi);
      }
      const proposer=strValue(m.settlementProposer).toLowerCase();
      if(proposer&&proposer!==me&&!CLOSED_MS.includes(m.state)
        &&deal.sellerAssigned)
        add(m,"settlement_offer_expiry","accept_settlement",
          m.settlementExpiresAt,m.amountWei,true,null,mi);
      if(role==="buyer"&&deal.sellerAssigned
        &&milestoneResultRecorded(m)&&!m.reviewText&&m.closedAt>0)
        add(m,"review_write_due","leave_review",
          m.closedAt+REVIEW_WINDOW_SECONDS,
          m.originalAmountWei||m.amountWei,true,null,mi);
      if(role==="seller"&&deal.sellerAssigned
        &&m.reviewText&&!m.reviewReplyText&&m.reviewAt>0)
        add(m,"review_reply_due","reply_to_review",
          m.reviewAt+REVIEW_WINDOW_SECONDS,
          m.originalAmountWei||m.amountWei,true,null,mi);
    }
  }
  rows.sort((a,b)=>(a.deadline-b.deadline)
    ||(a.deal_id-b.deal_id)
    ||(a.milestone_index-b.milestone_index)
    ||(a.kind<b.kind?-1:a.kind>b.kind?1:0));
  return {address:me,now,horizon_seconds:horizon,
    total:rows.length,offset:0,limit:rows.length,
    reminders:rows};
}
/* Reminder schedule as an iCalendar file: one VEVENT per
   deadline, a VALARM at each lead instant. Text escaped
   per RFC 5545 and lines folded at 75 octets, so a
   counterparty-written title cannot inject a second
   event into the calendar a party imports. */
function remindersIcs(schedule,nowSeconds){
  const now=num(nowSeconds,0)>0?num(nowSeconds,0)
    :(schedule&&schedule.now)||Math.floor(Date.now()/1000);
  const escape=text=>String(text??"")
    .replace(/\\/g,"\\\\").replace(/;/g,"\\;")
    .replace(/,/g,"\\,").replace(/\r\n|\r|\n/g,"\\n")
    /* Other C0/C1 controls are not valid iCalendar text; a
       title carrying one must not smuggle raw bytes into the
       calendar a party imports. */
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g," ");
  const stamp=seconds=>{
    const at=num(seconds,0);
    const d=new Date(at*1000);
    /* Past MAX_ISO_SECONDS the stamp would carry a signed
       six-digit year, not an iCalendar DATE-TIME. */
    return Number.isNaN(d.getTime())||at>MAX_ISO_SECONDS
      ?"19700101T000000Z"
      :d.toISOString().replace(/[-:]/g,"").replace(/\.\d{3}/,"");
  };
  const fold=line=>{
    const bytes=new TextEncoder().encode(line);
    if(bytes.length<=75) return line;
    const parts=[]; let start=0, budget=75;
    while(start<bytes.length){
      let end=Math.min(start+budget,bytes.length);
      while(end>start&&end<bytes.length
        &&(bytes[end]&0xc0)===0x80) end--;
      parts.push(new TextDecoder()
        .decode(bytes.subarray(start,end)));
      start=end; budget=74;
    }
    return parts.join("\r\n ");
  };
  const lines=["BEGIN:VCALENDAR","VERSION:2.0",
    "PRODID:-//Agent Escrow//Deadline Reminders//EN",
    "CALSCALE:GREGORIAN"];
  for(const row of (schedule&&schedule.reminders)||[]){
    /* Only rows the builder could have written become events:
       the UID fields are interpolated unescaped, so a crafted
       deal_id carrying CRLF would otherwise inject a second
       VEVENT into the imported calendar. */
    if(!row||typeof row!=="object"
        ||!Number.isSafeInteger(row.deal_id)||row.deal_id<0
        ||!Number.isSafeInteger(row.milestone_index)
        ||row.milestone_index<-1
        ||!REMINDER_KINDS.includes(row.kind)
        ||!Number.isSafeInteger(row.deadline)||row.deadline<=0
        ||row.deadline>MAX_ISO_SECONDS
        ||Number.isNaN(new Date(row.deadline*1000).getTime()))
      continue;
    const title=row.deal_title||("Deal #"+row.deal_id);
    const summary=row.kind.replace(/_/g," ")+": "+title;
    const description=[
      "Deal #"+row.deal_id+(row.milestone_index>=0
        ?" milestone "+(row.milestone_index+1):""),
      "Action: "+row.action,"Role: "+row.role,
      "Amount at stake (wei): "+row.amount_wei,
    ].join("\n");
    lines.push("BEGIN:VEVENT",
      "UID:agent-escrow-"+row.deal_id+"-"+row.milestone_index
        +"-"+row.kind+"-"+row.deadline+"@agent-escrow",
      "DTSTAMP:"+stamp(now),
      "DTSTART:"+stamp(row.deadline),
      "DTEND:"+stamp(row.deadline),
      "SUMMARY:"+escape(summary),
      "DESCRIPTION:"+escape(description));
    for(const trigger of ["-P7D","-P1D","-PT1H"])
      lines.push("BEGIN:VALARM","ACTION:DISPLAY",
        "TRIGGER:"+trigger,
        "DESCRIPTION:"+escape(summary),"END:VALARM");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n")+"\r\n";
}
/* ---- deal category tags (interface 17) ----
   The buyer's public classification of a deal: up to five
   canonical labels (2-24 chars, lowercase letters, digits,
   single inner hyphens), stored sorted. The same spelling
   rule the contract, backend and SDK enforce, so a tag the
   form accepts is a tag the chain stores, and board
   filtering by tag is exact -- "logo" never matches
   "logo-design". */
const MAX_DEAL_TAGS=5;
const DEAL_TAG_RE=/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,22}[a-z0-9]$/;
function isDealTag(value){
  return typeof value==="string"&&DEAL_TAG_RE.test(value);
}
/* A deal payload's tag set, canonicalized the way every
   layer serves it: valid labels only, deduplicated,
   sorted. Older deployments omit the field: untagged. */
function normDealTags(value){
  if(!Array.isArray(value)) return [];
  const tags=[];
  for(const entry of value){
    if(tags.length>=MAX_DEAL_TAGS) break;
    if(typeof entry!=="string") continue;
    const tag=entry.trim().toLowerCase();
    if(!isDealTag(tag)||tags.includes(tag)) continue;
    tags.push(tag);
  }
  tags.sort();
  return tags;
}
/* The tag editor's comma/space separated input ->
   {tags} canonical, or {error} naming the refusal the
   contract would give: "format" for a malformed label,
   "duplicate", "tooMany". An empty input is the empty set
   (clearing), not an error. */
function parseDealTagInput(text){
  const parts=String(text??"").split(/[\s,]+/)
    .map(part=>part.trim().toLowerCase()).filter(Boolean);
  if(parts.length>MAX_DEAL_TAGS) return {error:"tooMany"};
  const tags=[];
  for(const tag of parts){
    if(!isDealTag(tag)) return {error:"format"};
    if(tags.includes(tag)) return {error:"duplicate"};
    tags.push(tag);
  }
  tags.sort();
  return {tags};
}
function dealHasTag(deal,tag){
  const wanted=String(tag||"").trim().toLowerCase();
  if(!wanted) return true;
  return normDealTags(deal&&deal.tags).includes(wanted);
}
/* Interface 26 freezes the classification once any
   milestone has been delivered -- setting, changing and
   clearing alike -- so a buyer who has seen the work
   cannot select which completed deals price guidance
   samples or ranking history reads for a category.
   deliveryVersion counts every submission and never
   resets, revision rounds included. */
function dealTagsFrozen(deal){
  return !!deal&&Array.isArray(deal.milestones)
    &&deal.milestones.some(m=>m&&typeof m==="object"
      &&num(m.deliveryVersion!==undefined
        ?m.deliveryVersion:m.delivery_version,0)>0);
}

/* Whether a normalized deal ran to a successful
   completion -- the contract test (interface 21) the
   price-guidance sample and the recommendation history
   read: every milestone closed RELEASED / SETTLED with
   an accepted, judged or settlement outcome at an
   overall seller share of at least half. Deal state
   alone is not completion: a 0-percent settlement, the
   50/50 fallback and a partly-paid deal whose remainder
   timed out, was abandoned or was cancelled all read
   SETTLED with most or all of the price back with the
   buyer. A missing milestone record, or a malformed
   outcome / share, never counts. */
function dealSuccessfullyCompleted(deal){
  if(!deal||typeof deal!=="object"||Array.isArray(deal))
    return false;
  if(deal.sellerAssigned===false
      ||deal.seller_assigned===false) return false;
  const milestones=deal.milestones;
  if(!Array.isArray(milestones)||!milestones.length)
    return false;
  return milestones.every(m=>{
    if(!m||typeof m!=="object"||Array.isArray(m))
      return false;
    if(m.state!=="RELEASED"&&m.state!=="SETTLED")
      return false;
    if(!["accepted","judged","settlement"]
        .includes(m.outcome)) return false;
    const overall=m.overallSellerPercent!==undefined
      ?m.overallSellerPercent:m.overall_seller_percent;
    return Number.isSafeInteger(overall)
      &&overall>=50&&overall<=100;
  });
}

/* ---- price guidance (interface 19) ----
   The typical rate for one category: the agreed amount
   of deals that ran to a successful completion (see
   dealSuccessfullyCompleted, interface 21; per-seller
   sample cap interface 23) among the
   newest PRICE_GUIDANCE_SCAN_LIMIT deals. A merely
   SETTLED deal, cancelled deals and live asking prices
   never enter, a
   self-deal contributes nothing, one buyer contributes
   at most PRICE_GUIDANCE_MAX_PER_BUYER samples and one
   seller at most PRICE_GUIDANCE_MAX_PER_SELLER (their
   newest), so neither a wash pair nor one seller
   fronted by several buyer addresses can paint a
   category's rate alone. A suggestion stands only once
   the sample clears its size and distinct-buyer floors.
   The same semantics the contract view, backend and SDK
   serve; deriving it from deal pages works against
   deployments that predate the view. */
const PRICE_GUIDANCE_SCAN_LIMIT=500;
const PRICE_GUIDANCE_MIN_SAMPLE=5;
const PRICE_GUIDANCE_MIN_DISTINCT_BUYERS=3;
const PRICE_GUIDANCE_MAX_PER_BUYER=3;
const PRICE_GUIDANCE_MAX_PER_SELLER=3;
/* One canonical category tag, "" for the whole board, or
   null for a spelling the contract would refuse. */
function normPriceGuidanceTag(value){
  if(value===undefined||value===null) return "";
  if(typeof value!=="string") return null;
  const tag=value.trim().toLowerCase();
  if(!tag) return "";
  return isDealTag(tag)?tag:null;
}
/* Guidance from normalized deals ({id, buyer, seller,
   state, amountWei, tags}); a malformed tag reads as the
   whole board here -- the form validates before asking. */
function buildPriceGuidance(deals,tag){
  const cleanTag=normPriceGuidanceTag(tag)||"";
  /* Dedupe before the scan slice, not inside it: a repeated
     page (offset ignored upstream) otherwise crowds unique
     deals out of the newest-500 window and scanned_deals
     reports 500 for a scan that saw 100 distinct deals. */
  const seenIds=new Set();
  const rows=(Array.isArray(deals)?deals:[])
    .filter(d=>d&&typeof d==="object"
      &&Number.isSafeInteger(d.id)&&d.id>=0)
    .sort((a,b)=>b.id-a.id)
    .filter(d=>!seenIds.has(d.id)&&seenIds.add(d.id));
  const amounts=[],buyers=new Set(),sellers=new Set();
  const perBuyer=new Map(),perSeller=new Map();
  for(const deal of rows.slice(0,PRICE_GUIDANCE_SCAN_LIMIT)){
    if(deal.state!=="RELEASED"&&deal.state!=="SETTLED")
      continue;
    if(!dealSuccessfullyCompleted(deal)) continue;
    const buyer=isAddr(deal.buyer)
      ?String(deal.buyer).trim().toLowerCase():null;
    const seller=isAddr(deal.seller)
      ?String(deal.seller).trim().toLowerCase():null;
    if(!buyer||!seller||isZero(buyer)||isZero(seller)
        ||buyer===seller) continue;
    if(cleanTag&&!normDealTags(deal.tags).includes(cleanTag))
      continue;
    if(typeof deal.amountWei!=="string"
        ||!/^[1-9]\d{0,77}$/.test(deal.amountWei)) continue;
    if((perBuyer.get(buyer)||0)>=PRICE_GUIDANCE_MAX_PER_BUYER)
      continue;
    if((perSeller.get(seller)||0)
        >=PRICE_GUIDANCE_MAX_PER_SELLER) continue;
    perBuyer.set(buyer,(perBuyer.get(buyer)||0)+1);
    perSeller.set(seller,(perSeller.get(seller)||0)+1);
    buyers.add(buyer); sellers.add(seller);
    amounts.push(BigInt(deal.amountWei));
  }
  amounts.sort((a,b)=>a<b?-1:a>b?1:0);
  const count=amounts.length;
  const rank=p=>count
    ?amounts[Math.max(1,Math.ceil(p*count/100))-1]:0n;
  let median=0n;
  if(count){
    const mid=Math.floor(count/2);
    median=count%2?amounts[mid]
      :(amounts[mid-1]+amounts[mid])/2n;
  }
  const p25=rank(25),p75=rank(75);
  const enough=count>=PRICE_GUIDANCE_MIN_SAMPLE
    &&buyers.size>=PRICE_GUIDANCE_MIN_DISTINCT_BUYERS;
  return {tag:cleanTag,
    scanned_deals:Math.min(rows.length,
      PRICE_GUIDANCE_SCAN_LIMIT),
    scan_limit:PRICE_GUIDANCE_SCAN_LIMIT,
    sample_count:count,
    distinct_buyers:buyers.size,
    distinct_sellers:sellers.size,
    min_amount_wei:(count?amounts[0]:0n).toString(),
    p25_amount_wei:p25.toString(),
    median_amount_wei:median.toString(),
    p75_amount_wei:p75.toString(),
    max_amount_wei:(count?amounts[count-1]:0n).toString(),
    enough_data:enough,
    suggested_amount_wei:(enough?median:0n).toString(),
    suggested_min_wei:(enough?p25:0n).toString(),
    suggested_max_wei:(enough?p75:0n).toString()};
}
/* A get_price_guidance payload, checked the way the
   contract computes it; null when the statistics do not
   agree with each other (the caller then derives the
   guidance from deal pages instead of showing it). */
function normPriceGuidance(value){
  const v=parseMaybe(value);
  if(!v||typeof v!=="object"||Array.isArray(v)) return null;
  const tag=normPriceGuidanceTag(v.tag);
  if(tag===null||tag!==v.tag) return null;
  const counts=["scanned_deals","scan_limit","sample_count",
    "distinct_buyers","distinct_sellers"];
  for(const field of counts)
    if(!Number.isSafeInteger(v[field])||v[field]<0)
      return null;
  const weiFields=["min_amount_wei","p25_amount_wei",
    "median_amount_wei","p75_amount_wei","max_amount_wei",
    "suggested_amount_wei","suggested_min_wei",
    "suggested_max_wei"];
  for(const field of weiFields)
    if(typeof v[field]!=="string"
        ||!/^(0|[1-9]\d{0,77})$/.test(v[field])) return null;
  if(typeof v.enough_data!=="boolean") return null;
  const min=BigInt(v.min_amount_wei),p25=BigInt(v.p25_amount_wei);
  const median=BigInt(v.median_amount_wei);
  const p75=BigInt(v.p75_amount_wei),max=BigInt(v.max_amount_wei);
  const enough=v.sample_count>=PRICE_GUIDANCE_MIN_SAMPLE
    &&v.distinct_buyers>=PRICE_GUIDANCE_MIN_DISTINCT_BUYERS;
  if(v.scan_limit!==PRICE_GUIDANCE_SCAN_LIMIT
      ||v.scanned_deals>v.scan_limit
      ||v.sample_count>v.scanned_deals
      ||v.distinct_buyers>v.sample_count
      ||v.distinct_sellers>v.sample_count
      ||(v.sample_count===0&&(min!==0n||median!==0n||max!==0n))
      ||!(min<=p25&&p25<=median&&median<=p75&&p75<=max)
      ||v.enough_data!==enough
      ||BigInt(v.suggested_amount_wei)!==(enough?median:0n)
      ||BigInt(v.suggested_min_wei)!==(enough?p25:0n)
      ||BigInt(v.suggested_max_wei)!==(enough?p75:0n))
    return null;
  return {tag,scanned_deals:v.scanned_deals,
    scan_limit:v.scan_limit,sample_count:v.sample_count,
    distinct_buyers:v.distinct_buyers,
    distinct_sellers:v.distinct_sellers,
    min_amount_wei:v.min_amount_wei,
    p25_amount_wei:v.p25_amount_wei,
    median_amount_wei:v.median_amount_wei,
    p75_amount_wei:v.p75_amount_wei,
    max_amount_wei:v.max_amount_wei,
    enough_data:v.enough_data,
    suggested_amount_wei:v.suggested_amount_wei,
    suggested_min_wei:v.suggested_min_wei,
    suggested_max_wei:v.suggested_max_wei};
}

/* ---- recommended deals (interface 20) ----
   Won-bid tag de-duplication is interface 23; a
   withdrawn bid is no interest and the per-buyer
   history cap cannot be bypassed through interest
   from interface 24; a budget listing whose active
   bid book stands at MAX_ACTIVE_BIDS drops out from
   interface 30, place_bid refusing a seller holding
   no active bid there.
   The ranked live listings for one seller address: every
   LISTED deal among the newest RECOMMENDATION_SCAN_LIMIT
   deals that the address could still take or bid on (not
   its own listing, not expired, no active bid of its own
   standing, no full active bid book), scored out of 100. Personal points (55):
   category tags successfully completed under (see
   dealSuccessfullyCompleted, interface 21 -- a 0-percent
   settlement or a fallback earns no history) or bid on
   (up to 30; a withdrawn bid is no interest -- a
   buyer-rejected bid still is, and ranks for that
   seller again since they may re-bid -- and a
   successfully completed deal the seller also bid on
   counts its tags through history alone -- counted or
   capped out -- never again as bid interest),
   repeat buyers (up to 15) and an amount
   near the median successfully completed amount (up to
   10), one buyer contributing at most
   RECOMMENDATION_MAX_PER_BUYER counted completions to
   the tag / amount history. Generic points (45):
   freshness, low bid competition and listing runway.
   Each row names its reasons; a cold or zero address
   ranks on the generic half alone. The same semantics
   the contract view, backend and SDK serve; deriving it
   from deal pages works against deployments that predate
   the view. Ranking gates nothing and moves no funds. */
const RECOMMENDATION_SCAN_LIMIT=500;
const RECOMMENDATION_MAX_PER_BUYER=3;
const RECOMMENDATION_REASONS=["tag_match","repeat_buyer",
  "amount_fit","fresh","low_competition","long_runway"];
/* Recommendations from normalized deals ({id, buyer,
   seller, state, amountWei, tags, bids, createdAt,
   listingDeadline, budgetMinWei, budgetMaxWei, title});
   a malformed viewer reads as the zero address (the form
   validates before asking), and `now` is unix seconds
   (0 = no readable clock, neutral freshness / runway). */
function buildRecommendedDeals(deals,address,options){
  const opts=options||{};
  const viewer=isAddr(address)
    ?String(address).trim().toLowerCase():ZERO;
  const skip=Number.isSafeInteger(opts.offset)&&opts.offset>0
    ?opts.offset:0;
  const count=Number.isSafeInteger(opts.limit)
    ?Math.min(Math.max(opts.limit,0),100):100;
  const clock=Number.isSafeInteger(opts.now)&&opts.now>0
    ?opts.now:0;
  const seenIds=new Set();
  const rows=(Array.isArray(deals)?deals:[])
    .filter(d=>d&&typeof d==="object"
      &&Number.isSafeInteger(d.id)&&d.id>=0)
    .sort((a,b)=>b.id-a.id)
    .filter(d=>!seenIds.has(d.id)&&seenIds.add(d.id));
  const day=86400;
  const tagCounts=new Map(),buyerRepeats=new Map(),
    countedPerBuyer=new Map(),historyAmounts=[],
    candidates=[];
  let historyDeals=0,interestDeals=0;
  for(const deal of rows.slice(0,RECOMMENDATION_SCAN_LIMIT)){
    const buyer=isAddr(deal.buyer)
      ?String(deal.buyer).trim().toLowerCase():null;
    const seller=isAddr(deal.seller)
      ?String(deal.seller).trim().toLowerCase():null;
    if(!buyer||isZero(buyer)
        ||typeof deal.amountWei!=="string"
        ||!/^[1-9]\d{0,77}$/.test(deal.amountWei)) continue;
    const tags=normDealTags(deal.tags);
    const historyCandidate=viewer!==ZERO
      &&seller===viewer&&buyer!==viewer
      &&(deal.state==="RELEASED"||deal.state==="SETTLED")
      &&dealSuccessfullyCompleted(deal);
    if(historyCandidate){
      buyerRepeats.set(buyer,(buyerRepeats.get(buyer)||0)+1);
      if((countedPerBuyer.get(buyer)||0)
          <RECOMMENDATION_MAX_PER_BUYER){
        countedPerBuyer.set(buyer,
          (countedPerBuyer.get(buyer)||0)+1);
        historyDeals++;
        historyAmounts.push(BigInt(deal.amountWei));
        for(const tag of tags)
          tagCounts.set(tag,(tagCounts.get(tag)||0)+1);
      }
    }
    const bids=Array.isArray(deal.bids)?deal.bids:[];
    const viewerBid=viewer===ZERO?null
      :bids.find(b=>b&&sameAddr(b.seller,viewer))||null;
    const activeBids=bids
      .filter(b=>b&&b.status==="active").length;
    if(viewerBid&&viewerBid.status!=="withdrawn"
        &&buyer!==viewer){
      interestDeals++;
      /* One deal, one tag signal (interfaces 23, 24):
         history alone, counted or capped out; a
         withdrawn bid is no interest, a rejected one
         still is (interface 25). */
      if(!historyCandidate)
        for(const tag of tags)
          tagCounts.set(tag,(tagCounts.get(tag)||0)+1);
    }
    if(deal.state!=="LISTED"||buyer===viewer) continue;
    const deadline=Number.isSafeInteger(deal.listingDeadline)
      &&deal.listingDeadline>0?deal.listingDeadline:0;
    if(clock>0&&deadline>0&&clock>deadline) continue;
    if(viewerBid&&viewerBid.status==="active") continue;
    if(/^[1-9]\d{0,77}$/.test(deal.budgetMinWei||"")
        &&activeBids>=MAX_ACTIVE_BIDS) continue;
    candidates.push({deal,buyer,tags,activeBids,deadline});
  }
  let median=0n;
  if(historyAmounts.length){
    const ordered=[...historyAmounts]
      .sort((a,b)=>a<b?-1:a>b?1:0);
    const mid=Math.floor(ordered.length/2);
    median=ordered.length%2?ordered[mid]
      :(ordered[mid-1]+ordered[mid])/2n;
  }
  const ranked=candidates.map(
    ({deal,buyer,tags,activeBids,deadline})=>{
    const matched=tags.filter(tag=>tagCounts.has(tag));
    const tagPoints=Math.min(30,matched.reduce(
      (sum,tag)=>sum+Math.min(tagCounts.get(tag),3)*5,0));
    const repeats=buyerRepeats.get(buyer)||0;
    const repeatPoints=repeats>=3?15
      :repeats===2?12:repeats===1?8:0;
    const value=BigInt(deal.amountWei);
    /* A budget listing is biddable across its whole
       range, so amount fit reads the interval, not the
       funded top amountWei carries while listed
       (interface 27): a range overlapping the fit band
       holds a bid at a fitting price. A fixed listing's
       interval is its price. */
    const budgetMin=/^[1-9]\d{0,77}$/
      .test(deal.budgetMinWei||"")?deal.budgetMinWei:"0";
    const budgetMax=/^[1-9]\d{0,77}$/
      .test(deal.budgetMaxWei||"")?deal.budgetMaxWei:"0";
    const amountLow=budgetMin!=="0"?BigInt(budgetMin):value;
    const amountHigh=budgetMax!=="0"?BigInt(budgetMax):value;
    let amountPoints=0;
    if(median>0n){
      if(2n*amountHigh>=median&&amountLow<=2n*median)
        amountPoints=10;
      else if(4n*amountHigh>=median&&amountLow<=4n*median)
        amountPoints=5;
    }
    const created=Number.isSafeInteger(deal.createdAt)
      &&deal.createdAt>0?deal.createdAt:0;
    let freshPoints=7;
    if(clock>0&&created>0&&created<=clock){
      const age=clock-created;
      freshPoints=age<=day?15:age<=3*day?12
        :age<=7*day?9:age<=14*day?6:age<=30*day?3:0;
    }
    const competitionPoints=activeBids===0?15
      :activeBids===1?12:activeBids===2?9
      :activeBids<=4?6:activeBids<=9?3:0;
    let runwayPoints=9;
    if(clock>0&&deadline>0){
      const left=deadline-clock;
      runwayPoints=left>=7*day?15:left>=3*day?12
        :left>=day?9:left>=43200?6:3;
    }
    const reasons=[];
    if(tagPoints>0) reasons.push("tag_match");
    if(repeatPoints>0) reasons.push("repeat_buyer");
    if(amountPoints>0) reasons.push("amount_fit");
    if(freshPoints>=9) reasons.push("fresh");
    if(activeBids<=2) reasons.push("low_competition");
    if(runwayPoints>=12) reasons.push("long_runway");
    return {deal_id:deal.id,
      title:typeof deal.title==="string"?deal.title:"",
      buyer,amount_wei:deal.amountWei,
      budget_min_wei:budgetMin,budget_max_wei:budgetMax,
      is_budget_range:budgetMin!=="0",
      tags,matched_tags:matched,
      score:tagPoints+repeatPoints+amountPoints
        +freshPoints+competitionPoints+runwayPoints,
      reasons,buyer_repeat_deals:repeats,
      active_bid_count:activeBids,
      created_at:created,listing_deadline:deadline};
  }).sort((a,b)=>b.score-a.score
    ||b.created_at-a.created_at||b.deal_id-a.deal_id);
  return {address:viewer,
    scanned_deals:Math.min(rows.length,
      RECOMMENDATION_SCAN_LIMIT),
    scan_limit:RECOMMENDATION_SCAN_LIMIT,
    history_deals:historyDeals,
    interest_deals:interestDeals,
    personalized:historyDeals>0||interestDeals>0,
    total:ranked.length,offset:skip,limit:count,
    recommendations:ranked.slice(skip,skip+count)};
}
/* A get_recommended_deals payload, checked the way the
   contract computes it; null when the ranking does not
   agree with itself (the caller then derives the ranking
   from deal pages instead of showing it). */
function normRecommendedDeals(value){
  const v=parseMaybe(value);
  if(!v||typeof v!=="object"||Array.isArray(v)) return null;
  if(!isAddr(v.address)
      ||String(v.address).toLowerCase()!==v.address)
    return null;
  for(const field of ["scanned_deals","scan_limit",
      "history_deals","interest_deals","total","offset",
      "limit"])
    if(!Number.isSafeInteger(v[field])||v[field]<0)
      return null;
  if(v.scan_limit!==RECOMMENDATION_SCAN_LIMIT
      ||v.scanned_deals>v.scan_limit
      ||v.limit>100
      ||typeof v.personalized!=="boolean"
      ||v.personalized
        !==(v.history_deals>0||v.interest_deals>0)
      ||!Array.isArray(v.recommendations)
      ||v.recommendations.length
        >Math.min(v.limit,Math.max(v.total-v.offset,0)))
    return null;
  const rows=[],seen=new Set();
  let previous=null;
  for(const row of v.recommendations){
    if(!row||typeof row!=="object"||Array.isArray(row))
      return null;
    if(!Number.isSafeInteger(row.deal_id)||row.deal_id<0
        ||seen.has(row.deal_id)
        ||typeof row.title!=="string"
        ||!isAddr(row.buyer)||isZero(row.buyer)
        ||String(row.buyer).toLowerCase()!==row.buyer
        ||row.buyer===v.address
        ||typeof row.amount_wei!=="string"
        ||!/^[1-9]\d{0,77}$/.test(row.amount_wei)
        ||typeof row.budget_min_wei!=="string"
        ||!/^(0|[1-9]\d{0,77})$/.test(row.budget_min_wei)
        ||typeof row.budget_max_wei!=="string"
        ||!/^(0|[1-9]\d{0,77})$/.test(row.budget_max_wei)
        ||row.is_budget_range!==(row.budget_min_wei!=="0")
        ||row.title!==row.title.normalize("NFC")
        ||!Number.isSafeInteger(row.score)
        ||row.score<0||row.score>100
        ||!Number.isSafeInteger(row.buyer_repeat_deals)
        ||row.buyer_repeat_deals<0
        ||!Number.isSafeInteger(row.active_bid_count)
        ||row.active_bid_count<0
        ||(row.is_budget_range
          &&row.active_bid_count>=MAX_ACTIVE_BIDS)
        ||!Number.isSafeInteger(row.created_at)
        ||row.created_at<0
        ||!Number.isSafeInteger(row.listing_deadline)
        ||row.listing_deadline<0)
      return null;
    const tags=normDealTags(row.tags);
    const matched=normDealTags(row.matched_tags);
    if(JSON.stringify(tags)!==JSON.stringify(row.tags)
        ||JSON.stringify(matched)
          !==JSON.stringify(row.matched_tags)
        ||matched.some(tag=>!tags.includes(tag)))
      return null;
    if(!Array.isArray(row.reasons)
        ||row.reasons.some(reason=>
          !RECOMMENDATION_REASONS.includes(reason))
        ||JSON.stringify(row.reasons)!==JSON.stringify(
          RECOMMENDATION_REASONS.filter(
            reason=>row.reasons.includes(reason))))
      return null;
    if(previous&&(previous.score<row.score
        ||(previous.score===row.score
          &&(previous.created_at<row.created_at
            ||(previous.created_at===row.created_at
              &&previous.deal_id<row.deal_id)))))
      return null;
    seen.add(row.deal_id);
    previous=row;
    rows.push({deal_id:row.deal_id,title:row.title,
      buyer:row.buyer,amount_wei:row.amount_wei,
      budget_min_wei:row.budget_min_wei,
      budget_max_wei:row.budget_max_wei,
      is_budget_range:row.is_budget_range,
      tags,matched_tags:matched,score:row.score,
      reasons:[...row.reasons],
      buyer_repeat_deals:row.buyer_repeat_deals,
      active_bid_count:row.active_bid_count,
      created_at:row.created_at,
      listing_deadline:row.listing_deadline});
  }
  return {address:v.address,
    scanned_deals:v.scanned_deals,scan_limit:v.scan_limit,
    history_deals:v.history_deals,
    interest_deals:v.interest_deals,
    personalized:v.personalized,total:v.total,
    offset:v.offset,limit:v.limit,recommendations:rows};
}

/* ---- saved searches (interface 18) ----
   One address's named board filters: keyword query, one
   category tag, one deal state, a sort order and a wei
   amount range (zero leaves a bound open) -- exactly the
   filter set the board and the discovery API serve, so
   applying a saved search is setting those controls.
   Public, and purely a bookmark: nothing is reserved. */
const MAX_SAVED_SEARCHES=20;
const SAVED_SEARCH_NAME_CHARS=40;
const SAVED_SEARCH_QUERY_CHARS=200;
const SAVED_SEARCH_SORTS=["newest","oldest","amount_desc",
  "amount_asc","ending_soon"];
const SAVED_SEARCH_STATES=["LISTED","PENDING_SELLER_ACCEPT",
  "OPEN","DELIVERED","DISPUTED","PAUSED","RELEASED",
  "SETTLED","CANCELLED"];
/* Board sort spellings <-> the canonical discovery
   spellings a saved search stores. */
const BOARD_SORT_TO_SAVED={newest:"newest",oldest:"oldest",
  amountDesc:"amount_desc",amountAsc:"amount_asc",
  endingSoon:"ending_soon"};
const SAVED_SORT_TO_BOARD={newest:"newest",oldest:"oldest",
  amount_desc:"amountDesc",amount_asc:"amountAsc",
  ending_soon:"endingSoon"};
function savedSearchCriteria(row){
  return [String(row.query||"").normalize("NFC").toLowerCase(),row.tag||"",
    row.state||"",row.sort||"newest",
    String(row.min_amount_wei||"0"),
    String(row.max_amount_wei||"0")].join("\n");
}
/* Validate one saved search the way the contract does:
   {search} canonical, or {error} naming the refusal --
   "name", "query", "tag", "state", "sort", "range" or
   "empty" (no criterion stands). Wei bounds arrive as
   BigInt or decimal strings; zero is an open bound. */
function validateSavedSearch(input){
  const src=input||{};
  const name=String(src.name??"").trim().normalize("NFC");
  if(!name||[...name].length>SAVED_SEARCH_NAME_CHARS
      ||name.includes("\n")||hasFormatControls(name))
    return {error:"name"};
  const query=String(src.query??"").trim().normalize("NFC")
    .split(/\s+/).filter(Boolean).join(" ");
  if([...query].length>SAVED_SEARCH_QUERY_CHARS
      ||hasFormatControls(query))
    return {error:"query"};
  const tag=String(src.tag??"").trim().toLowerCase();
  if(tag&&!isDealTag(tag)) return {error:"tag"};
  let state=String(src.state??"").trim().toUpperCase();
  if(state==="ALL") state="";
  if(state&&!SAVED_SEARCH_STATES.includes(state))
    return {error:"state"};
  const sort=String(src.sort??"").trim().toLowerCase()
    ||"newest";
  if(!SAVED_SEARCH_SORTS.includes(sort))
    return {error:"sort"};
  /* A bound is a u256 wei amount: a BigInt from the form, a
     safe-integer number, or the canonical decimal string a
     payload row carries. BigInt() alone coerced far more --
     "0x10" and "0b101" read as 16 and 5, true as 1, ["10"]
     as 10, "" as an open bound -- and accepted a
     hundred-digit bound no u256 field ever held, which
     normSavedSearches then served as a standing search
     whose amount filter silently dropped on apply. */
  const bound=value=>{
    if(value===undefined||value===null) return 0n;
    const cap=(1n<<256n)-1n;
    if(typeof value==="bigint")
      return value>=0n&&value<=cap?value:null;
    if(typeof value==="number")
      return Number.isSafeInteger(value)&&value>=0
        ?BigInt(value):null;
    if(typeof value==="string"&&value.length<=78
        &&/^(0|[1-9]\d*)$/.test(value)){
      const parsed=BigInt(value);
      return parsed<=cap?parsed:null;
    }
    return null;
  };
  const min=bound(src.min_amount_wei);
  const max=bound(src.max_amount_wei);
  if(min===null||max===null||(min>0n&&max>0n&&min>max))
    return {error:"range"};
  if(!query&&!tag&&!state&&min===0n&&max===0n)
    return {error:"empty"};
  return {search:{name,query,tag,state,sort,
    min_amount_wei:min.toString(),
    max_amount_wei:max.toString()}};
}
/* A get_saved_searches payload's rows, canonicalized the
   way every layer serves them: valid rows only, no
   repeated name or criteria, at most the cap, in the
   order served (newest-updated first). Older deployments
   have no view: the caller reads that as no searches. */
function normSavedSearches(value){
  const rows=Array.isArray(value)?value
    :Array.isArray(value&&value.searches)?value.searches:[];
  const out=[],names=new Set(),criteria=new Set();
  for(const row of rows){
    if(out.length>=MAX_SAVED_SEARCHES) break;
    if(!row||typeof row!=="object") continue;
    const checked=validateSavedSearch(row);
    if(!checked.search) continue;
    const search=checked.search;
    /* The stored form is already canonical; a row that
       needed rewriting was never written by the contract. */
    if(search.name!==String(row.name).normalize("NFC")
        ||search.query!==String(row.query).normalize("NFC")
        ||search.tag!==row.tag||search.state!==row.state
        ||search.sort!==row.sort
        ||search.min_amount_wei!==String(row.min_amount_wei)
        ||search.max_amount_wei!==String(row.max_amount_wei))
      continue;
    const nameKey=search.name.toLowerCase();
    const identity=savedSearchCriteria(search);
    if(names.has(nameKey)||criteria.has(identity)) continue;
    names.add(nameKey); criteria.add(identity);
    const stamp=v=>Number.isSafeInteger(v)&&v>0?v:0;
    out.push({...search,
      created_at:stamp(row.created_at),
      updated_at:stamp(row.updated_at)});
  }
  return out;
}
/* Amount-range board filter: a deal stands inside the
   bounds (zero leaves a bound open), compared in wei so
   no GEN rounding can include or exclude a boundary deal. */
function dealMatchesAmount(deal,minWei,maxWei){
  const amount=weiValue(deal&&deal.amountWei);
  const min=weiValue(minWei??0), max=weiValue(maxWei??0);
  if(amount===null||min===null||max===null) return false;
  return (min===0n||amount>=min)&&(max===0n||amount<=max);
}
/* ---- capability probe (interface_version) ----
   get_stats reports interface_version on deployments that
   carry it (31 in the current contract source); the older
   live deployment omits the field, which reads as version 0
   -- the pre-versioning baseline, not "unknown". Unknown is
   only the not-yet-probed / probe-failed state (null), and
   it disables nothing: a stats hiccup must not grey out
   actions that would have worked, and the next refresh
   probes again. Once a version is known, an action the
   deployment cannot run is shown disabled with the reason
   instead of being offered into a revert. The feature table
   mirrors the contract's own version notes (and the SDK's
   FEATURE_MIN_INTERFACE_VERSION). */
const SUPPORTED_INTERFACE_VERSION=31;
const FEATURE_MIN_INTERFACE_VERSION={
  releasePartial:3,replyToDisputeResponse:3,
  claimable:3,withdrawPayments:3,
  extendReviewDeadline:4,
  sellerRequestCancel:5,releasePartialWhileDisputed:5,
  userStatement:6,
  dealTemplate:7,
  sellerReviews:8,
  deliveryHistory:9,
  sellerFollowing:10,
  dealAuditLog:11,
  deadlineReminders:12,
  budgetRangeBids:13,
  batchDealActions:14,
  sellerAvailability:15,
  buyerSpendingLimits:16,
  dealTags:17,
  savedSearches:18,
  priceGuidance:19,
  recommendedDeals:20,
  /* Interface 21 adds no method: it tightens both reads
     above to successful completions only, so the panels
     read the contract view only from 21 and derive the
     successful-only answer from deal pages below it. */
  successfulCompletionHistory:21,
  /* Interface 22 adds no method: the anti-churn caps no
     longer trap the safe-direction exit they guard
     (withdrawing a bid, clearing an availability mark,
     cancelling a pending spending-limit raise, entering
     the emergency freeze) and overdue reminder rows name
     claim_timeout. The derivations above always apply both
     rules; this names the deployment behaviour. */
  safeExitActions:22,
  /* Interface 23 extends that exit rule to clearing a
     deal's tags and deleting a saved search at their
     spent change caps, and balances the discovery
     reads: price guidance caps one seller's samples at
     three and a won bid's tags count once in the
     ranking. The derivations above always apply both;
     these name the deployment behaviour, and the panels
     read the contract views only from 23. */
  discoveryExitActions:23,
  balancedDiscoveryReads:23,
  /* Interface 24 binds bid acceptance to the exact bid
     read (accept_bid takes the expected amount and bid
     revision, so a revision after the read reverts) and
     prunes a full bid book's oldest withdrawn entries
     to admit a new seller; recommended deals read a
     withdrawn bid as no interest and the per-buyer
     history cap cannot be bypassed through interest.
     The ranking derivation above always applies the
     interest rules; these name the deployment
     behaviour, the accept button gates on the bound
     signature, and the panel reads the contract view
     only from 24. */
  boundBidAcceptance:24,
  bidInterestIntegrity:24,
  /* Interface 25 lets the buyer decline the exact bid
     read (reject_bid, bound by amount and revision like
     accept_bid), freeing its active slot -- fifty
     costless bids could otherwise fill the live cap --
     with the entry staying marked rejected, the seller
     free to bid again against the same revision cap, a
     full book pruning rejected tombstones beside
     withdrawn ones, and the rejected bid still counting
     as recommendation interest while ranking again.
     Withdrawing a bid also lands after the listing
     deadline while the listing stands unrefunded. An
     overdue delivery, review, seller-confirmation or
     pause reminder row also stands on the
     counterparty's schedule once lapsed, naming
     claim_timeout. And settling at 100 percent from
     DISPUTED counts as a dispute the buyer lost, the
     same full concession accept_delivery from DISPUTED
     already counted. The derivations above always
     apply the rejected / counterparty rules; these name
     the deployment behaviour, and the reject and
     expired-withdraw buttons gate on them. */
  bidRejection:25,
  expiredBidWithdrawal:25,
  counterpartyOverdueReminders:25,
  settlementDisputeLost:25,
  /* Interface 26 freezes deal tags once any milestone
     has been delivered (setting, changing and clearing
     alike), and completes the dispute-exchange
     reminders: the buyer's schedule carries a
     dispute_reply_due row once the seller has responded
     and no reply stands, naming
     reply_to_dispute_response against the judge
     deadline, and the seller's response row points at
     that deadline once the evidence period has passed
     instead of standing overdue. The derivations above
     always apply both rules; these name the deployment
     behaviour, and the tag editor freezes only where
     the deployment does. */
  tagFreezeAfterDelivery:26,
  disputeReplyReminders:26,
  /* Interface 27 closes five audit gaps: following
     compares and stores the canonical lowercase seller,
     so a checksum-cased spelling cannot duplicate a
     follow or strand the unfollow; a bid closed by its
     listing's expiry or cancellation carries that
     closure instant in updated_at; a judge reminder at
     the failure cap points at when the fallback claim
     becomes available (the last failure, or judge_next_at
     when the cap was spent in an earlier withdrawn
     dispute) instead of the judge deadline; deal views,
     the bid book and statement totals name
     budget_excess_refunded_wei, the funded range top
     minus the winning price refunded at acceptance; and
     recommended-deals amount fit reads a budget
     listing's whole range against the median band. The
     derivations above always apply the reminder,
     statement and ranking rules; these name the
     deployment behaviour. */
  canonicalFollowIdentity:27,
  listingClosedBidStamp:27,
  judgeCapReminderDeadline:27,
  budgetExcessRefunded:27,
  budgetRangeAmountFit:27,
  /* Interface 28 makes party identity one canonical
     lowercase spelling in every view and log entry,
     however the runtime cases the sender; reminder
     amount_wei names what the deadline stakes (the
     locked remainder where it refunds every unclosed
     milestone, the original amount on written-review
     rows); re-placing the standing bid exactly refuses
     as a repeat; and re-filing the standing dispute
     response or reply word for word refuses. The
     derivations above always apply the identity and
     reminder rules; these name the deployment
     behaviour. */
  canonicalAddressIdentity:28,
  reminderAmountAtStake:28,
  identicalBidRepeatRefusal:28,
  identicalDisputeFilingRefusal:28,
  /* Interface 29 closes the remaining repeat and identity
     gaps: re-proposing the percent a live settlement offer
     already stands at refuses by either side (a lapsed or
     revoked offer may be re-proposed at the same percent),
     an exact delivery resubmission -- same URLs in order,
     same note, same file commitments, same pinned
     evidence -- refuses, and the canonical lowercase
     identity reaches the log details and profile views
     28 missed. The derivations above always apply the
     identity rule; these name the deployment behaviour. */
  identicalSettlementOfferRefusal:29,
  identicalDeliveryResubmissionRefusal:29,
  canonicalLogProfileIdentity:29,
  /* Interface 30 makes text identity canonical under
     Unicode equivalence and keeps the shortlist to
     listings the address can still act on: stored party
     text and pinned evidence excerpts are NFC, so a
     composed and a decomposed spelling hash, compare and
     duplicate-check as one text (a saved search, a file
     commitment and an evidence page included; a delivery
     URL is not rewritten); file commitment names also
     duplicate-check case-insensitively; and a budget
     listing whose active bid book stands at the cap
     drops out of recommended deals for an address
     holding no active bid there. The derivations above
     always apply all three rules; these name the
     deployment behaviour. */
  unicodeCanonicalText:30,
  caseInsensitiveFileCommitmentNames:30,
  fullBidBookRecommendationExclusion:30,
  /* Interface 31 canonicalises the evidence-page
     duplicate key the way a fetcher requests it (a
     non-ASCII character and its UTF-8 percent-encoding,
     a literal the fetch layer encodes and its escape, a
     stray percent sign and %25, a backslash path
     separator), requires portable file commitment names
     (no Windows-invalid or alternate-data-stream
     characters, no reserved device name, no trailing
     dot) duplicate-checked by Unicode case folding, and
     counts a judge answer whose verdict category
     contradicts its seller_percent -- or whose JSON
     repeats a key -- as a failed adjudication. The
     derivations above always apply the URL and file-name
     rules; these name the deployment behaviour. */
  iriUrlDuplicateCanonicalization:31,
  portableFileCommitmentNames:31,
  consistentJudgeVerdict:31,
};
/* Stats payload -> probed version: a number when the read
   answered (0 when the field is absent), null when there is
   no usable answer yet (no payload, or a malformed field --
   guessing a version from garbage either disables working
   actions or waves through reverting ones). */
function interfaceVersionFromStats(stats){
  if(!stats||typeof stats!=="object"||Array.isArray(stats))
    return null;
  const version=stats.interface_version;
  if(version===undefined) return 0;
  return Number.isSafeInteger(version)&&version>=0?version:null;
}
/* true / false once probed, null while unknown. An unknown
   feature name is a programming error, answered false so a
   typo disables rather than enables. */
function featureAvailable(version,feature){
  if(!Object.prototype.hasOwnProperty.call(
    FEATURE_MIN_INTERFACE_VERSION,feature)) return false;
  if(version===null||version===undefined) return null;
  return version>=FEATURE_MIN_INTERFACE_VERSION[feature];
}
function unavailableFeatures(version){
  if(version===null||version===undefined) return [];
  return Object.keys(FEATURE_MIN_INTERFACE_VERSION)
    .filter(f=>!featureAvailable(version,f));
}
/* ---- board / My Deals filtering ----
   One keyword matcher for both lists, and the filter state as a
   URL query string so a filtered view can be bookmarked, shared
   and restored on reload or back/forward navigation. Only
   non-default values are written, so the plain page URL stays
   clean; unknown or invalid values fall back to the defaults
   instead of filtering everything out. Pure functions: the app
   owns the live variables and history writes. */
const BOARD_STATES=["LISTED","PENDING_SELLER_ACCEPT","OPEN","DELIVERED","DISPUTED","PAUSED","RELEASED","SETTLED","CANCELLED"];
const MINE_STATES=BOARD_STATES;
const TERMINAL_STATES=["RELEASED","SETTLED","CANCELLED"];
const BOARD_SORTS=["newest","endingSoon","amountDesc","amountAsc","oldest"];
/* The deadline that currently bounds a deal, for "ending soon":
   a listing deadline left behind by an earlier state is in the
   past for every live deal and must not sort them all first.
   Deals with no live deadline sort last. */
function dealSortDeadline(deal){
  if(!deal) return Number.MAX_SAFE_INTEGER;
  const milestones=Array.isArray(deal.milestones)
    ?deal.milestones:[];
  const active=milestones.find(
    m=>m&&typeof m==="object"
      &&["OPEN","DELIVERED","DISPUTED"].includes(m.state));
  let ts=0;
  if(deal.state==="LISTED") ts=deal.listingDeadline;
  else if(deal.state==="PENDING_SELLER_ACCEPT")
    ts=deal.sellerAcceptDeadline;
  else if(deal.state==="PAUSED") ts=deal.pauseDeadline;
  else if(active&&active.state==="OPEN")
    ts=active.deliveryDeadline||deal.deliveryDeadline;
  else if(active&&active.state==="DELIVERED")
    ts=active.reviewDeadline||deal.reviewDeadline;
  else if(active&&active.state==="DISPUTED") ts=active.judgeDeadline;
  ts=num(ts,0);
  return ts>0?ts:Number.MAX_SAFE_INTEGER;
}
const MINE_ROLES=["BUYER","SELLER"];
const MINE_STATE_FILTERS=["ALL","ACTIVE","TERMINAL",...MINE_STATES];
const DEFAULT_FILTER_STATE=Object.freeze({
  boardQuery:"",boardState:"LISTED",boardSort:"newest",boardTag:"",
  boardMinGen:"",boardMaxGen:"",
  mineQuery:"",mineRole:"BUYER",mineState:"ALL",mineNeedsAction:false,
});
/* Every whitespace-separated word must appear somewhere in the
   title, criteria, deal id, party addresses or milestone text. */
function dealMatchesQuery(deal,query){
  /* NFKC both sides: a full-width query (＃１２, ＡＢＣ from a
     Chinese IME) must match the half-width text on the card. */
  const q=String(query??"").normalize("NFKC").trim().toLowerCase();
  if(!q||!deal) return true;
  /* A malformed cached row (null milestone, milestones or
     tags spliced in as a string) must not throw the whole
     board render away on every keystroke; a string tags
     value spread into single letters also matched queries
     no tag ever carried. */
  const tags=Array.isArray(deal.tags)?deal.tags:[];
  const milestones=Array.isArray(deal.milestones)
    ?deal.milestones:[];
  /* Text fields only: joining a missing title/criteria raw
     splices the literal words "undefined" / "null" (and an
     object's "[object Object]") into the haystack, so those
     queries matched every malformed row on the board. */
  const text=value=>typeof value==="string"?value:"";
  const hay=[text(deal.title),text(deal.criteria),
    "#"+deal.id,text(deal.buyer),text(deal.seller),
    ...tags.filter(tag=>typeof tag==="string"),
    ...milestones.flatMap(m=>m&&typeof m==="object"
      ?[text(m.title),text(m.criteria)]:[])]
    .join("\n").normalize("NFKC").toLowerCase();
  return q.split(/\s+/).every(word=>hay.includes(word));
}
const FILTER_QUERY_KEYS={
  boardQuery:"bq",boardState:"bs",boardSort:"bsort",boardTag:"btag",
  boardMinGen:"bmin",boardMaxGen:"bmax",
  mineQuery:"mq",mineRole:"mrole",mineState:"ms",mineNeedsAction:"mact",
};
function filterStateToQuery(state){
  const s={...DEFAULT_FILTER_STATE,...(state||{})};
  const params=new URLSearchParams();
  /* Write only what parseFilterQuery reads back: the query
     text capped at the same 200 code points (an uncapped
     paste rode into the URL whole, then silently truncated
     on reload/share, changing the filter it named) and
     enum values from the allowed sets (an invalid one
     written here fell back to the default on read, so the
     shared link never showed the view it was copied from). */
  const queryText=value=>[...String(value||"").trim()]
    .slice(0,200).join("");
  if(queryText(s.boardQuery))
    params.set(FILTER_QUERY_KEYS.boardQuery,queryText(s.boardQuery));
  if(s.boardState!==DEFAULT_FILTER_STATE.boardState
      &&["ALL",...BOARD_STATES].includes(s.boardState))
    params.set(FILTER_QUERY_KEYS.boardState,s.boardState);
  if(s.boardSort!==DEFAULT_FILTER_STATE.boardSort
      &&BOARD_SORTS.includes(s.boardSort))
    params.set(FILTER_QUERY_KEYS.boardSort,s.boardSort);
  if(isDealTag(String(s.boardTag||"").trim().toLowerCase()))
    params.set(FILTER_QUERY_KEYS.boardTag,
      String(s.boardTag).trim().toLowerCase());
  for(const field of ["boardMinGen","boardMaxGen"]){
    const raw=String(s[field]||"").trim();
    /* Only a real positive GEN bound rides in the URL; a
       malformed or zero bound filters nothing. */
    if(raw&&parseGen(raw)!==null)
      params.set(FILTER_QUERY_KEYS[field],raw);
  }
  if(queryText(s.mineQuery))
    params.set(FILTER_QUERY_KEYS.mineQuery,queryText(s.mineQuery));
  if(s.mineRole!==DEFAULT_FILTER_STATE.mineRole
      &&MINE_ROLES.includes(s.mineRole))
    params.set(FILTER_QUERY_KEYS.mineRole,s.mineRole);
  if(s.mineState!==DEFAULT_FILTER_STATE.mineState
      &&MINE_STATE_FILTERS.includes(s.mineState))
    params.set(FILTER_QUERY_KEYS.mineState,s.mineState);
  if(s.mineNeedsAction) params.set(FILTER_QUERY_KEYS.mineNeedsAction,"1");
  return params.toString();
}
function parseFilterQuery(search){
  const state={...DEFAULT_FILTER_STATE};
  let params;
  try{ params=new URLSearchParams(String(search??"").replace(/^\?/,"")); }
  catch(e){ return state; }
  const pick=(key,allowed,field)=>{
    const value=params.get(key);
    if(value!==null&&allowed.includes(value)) state[field]=value;
  };
  const query=(key,field)=>{
    const value=params.get(key);
    /* Cap in code points: a UTF-16 slice can split a surrogate
       pair and leave a lone half-character in the search box. */
    if(value!==null) state[field]=[...value].slice(0,200).join("");
  };
  query(FILTER_QUERY_KEYS.boardQuery,"boardQuery");
  pick(FILTER_QUERY_KEYS.boardState,["ALL",...BOARD_STATES],"boardState");
  pick(FILTER_QUERY_KEYS.boardSort,BOARD_SORTS,"boardSort");
  const tag=params.get(FILTER_QUERY_KEYS.boardTag);
  if(tag!==null&&isDealTag(tag.trim().toLowerCase()))
    state.boardTag=tag.trim().toLowerCase();
  for(const field of ["boardMinGen","boardMaxGen"]){
    const raw=params.get(FILTER_QUERY_KEYS[field]);
    if(raw!==null&&parseGen(raw.trim())!==null)
      state[field]=raw.trim();
  }
  query(FILTER_QUERY_KEYS.mineQuery,"mineQuery");
  pick(FILTER_QUERY_KEYS.mineRole,MINE_ROLES,"mineRole");
  /* "ACTION" was the needs-action entry in the state dropdown
     before it became its own toggle; old links keep working. */
  if(params.get(FILTER_QUERY_KEYS.mineState)==="ACTION")
    state.mineNeedsAction=true;
  else pick(FILTER_QUERY_KEYS.mineState,MINE_STATE_FILTERS,"mineState");
  const action=params.get(FILTER_QUERY_KEYS.mineNeedsAction);
  if(action==="1"||action==="true") state.mineNeedsAction=true;
  return state;
}

/* ---- statement export ----
   One row per milestone of every deal where the address is
   buyer or assigned seller, original amount split into
   paid-to-seller / refunded-to-buyer / still-locked -- the
   same ledger the contract's get_user_statement returns
   (interface 6) and the backend/SDK exports derive. Built
   here from the normalized deals already read, so the export
   works against the older live deployment too; the app
   pages in the rest of the history before building it. A
   partial release counts as paid from the moment it lands,
   a closed remainder splits at its closing percent, a
   cancelled remainder refunds in full, an open remainder is
   locked, and the three columns always add up to the
   original amount. */
function buildStatement(deals,address){
  const me=strValue(address).toLowerCase();
  const rows=[],seen=new Set();
  const totals={};
  for(const role of ["buyer","seller"])
    totals[role]={milestone_count:0,closed_count:0,original:0n,
      paid:0n,refunded:0n,locked:0n,excess:0n};
  for(const deal of deals||[]){
    if(!claimDealId(seen,deal)) continue;
    const isBuyer=sameAddr(deal.buyer,me);
    const isSeller=deal.sellerAssigned&&sameAddr(deal.seller,me);
    if(!isBuyer&&!isSeller) continue;
    const role=isBuyer?"buyer":"seller";
    /* Once per deal, not per milestone (interface 27):
       the funded range top above the winning price,
       refunded at bid acceptance. Buyer bucket only --
       the excess was never the seller's money. */
    if(role==="buyer")
      totals.buyer.excess+=BigInt(
        weiString(deal.budgetExcessRefundedWei));
    for(const [mi,m] of (deal.milestones||[]).entries()){
      if(!m||typeof m!=="object") continue;
      /* weiString clamps a malformed/negative amount to 0
         instead of BigInt throwing the export away, and the
         closing percent is clamped to a whole 0-100 so a
         spliced 150 or 50.5 cannot refund a negative share. */
      const remainder=BigInt(weiString(m.amountWei));
      let partial=BigInt(weiString(m.partialReleasedWei));
      /* The three money columns must add up to the original
         (the ledger's whole point). A stated original past
         remainder + partial is a partial release the payload
         omitted the field for, so the difference is the
         partial already paid; a stated original below that
         sum contradicts the amounts that moved and the
         derived sum stands instead. Either way the row
         reconciles -- it used to print paid + refunded
         beside an original they did not sum to. */
      const statedOriginal=BigInt(weiString(m.originalAmountWei));
      if(statedOriginal>remainder+partial)
        partial=statedOriginal-remainder;
      const original=remainder+partial;
      let paid,refunded,locked;
      if(m.state==="RELEASED"||m.state==="SETTLED"){
        const pct=Math.max(0,Math.min(100,
          Math.floor(num(m.sellerPercent,0))));
        const closing=remainder*BigInt(pct)/100n;
        paid=partial+closing; refunded=remainder-closing; locked=0n;
      }else if(m.state==="CANCELLED"){
        paid=partial; refunded=remainder; locked=0n;
      }else{
        paid=partial; refunded=0n; locked=remainder;
      }
      rows.push({
        deal_id:deal.id,deal_title:strValue(deal.title),
        milestone_index:mi,milestone_title:strValue(m.title),
        role,
        counterparty:strValue(
          role==="buyer"?deal.seller:deal.buyer).toLowerCase(),
        deal_state:strValue(deal.state),
        milestone_state:strValue(m.state),
        outcome:strValue(m.outcome),
        original_amount_wei:original.toString(),
        partial_released_wei:partial.toString(),
        paid_to_seller_wei:paid.toString(),
        refunded_to_buyer_wei:refunded.toString(),
        locked_wei:locked.toString(),
        overall_seller_percent:m.overallSellerPercent||0,
        created_at:deal.createdAt||0,closed_at:m.closedAt||0,
      });
      const bucket=totals[role];
      bucket.milestone_count++;
      if(CLOSED_MS.includes(m.state)) bucket.closed_count++;
      bucket.original+=original; bucket.paid+=paid;
      bucket.refunded+=refunded; bucket.locked+=locked;
    }
  }
  const totalsOut={};
  for(const role of ["buyer","seller"]){
    const b=totals[role];
    totalsOut[role]={milestone_count:b.milestone_count,
      closed_count:b.closed_count,
      original_amount_wei:b.original.toString(),
      paid_to_seller_wei:b.paid.toString(),
      refunded_to_buyer_wei:b.refunded.toString(),
      locked_wei:b.locked.toString(),
      budget_excess_refunded_wei:b.excess.toString()};
  }
  return {address:me,total_rows:rows.length,rows,totals:totalsOut};
}
const STATEMENT_CSV_COLUMNS=[
  "deal_id","deal_title","milestone_index","milestone_title",
  "role","counterparty","deal_state","milestone_state","outcome",
  "original_amount_gen","paid_to_seller_gen",
  "refunded_to_buyer_gen","locked_gen",
  "original_amount_wei","partial_released_wei",
  "paid_to_seller_wei","refunded_to_buyer_wei","locked_wei",
  "overall_seller_percent","created_at","created_at_iso",
  "closed_at","closed_at_iso",
];
/* Exact wei -> GEN decimal text for the accounting columns. */
function weiToGenText(wei){
  const value=BigInt(wei);
  const whole=value/10n**18n;
  const fraction=(value%10n**18n).toString().padStart(18,"0")
    .replace(/0+$/,"");
  return fraction?whole+"."+fraction:String(whole);
}
/* RFC 4180 quoting plus spreadsheet formula-injection
   defence: a counterparty-written title ("=HYPERLINK(...)")
   opens as text, not as a formula. Pure numbers stay bare. */
function statementCsvCell(value){
  let text=value===null||value===undefined?"":String(value);
  /* Leading invisibles (BOM, zero-width, soft hyphen,
     Mongolian vowel separator, controls) do not disarm a
     formula in every spreadsheet, and | / % open DDE-style
     entries in some; full-width spellings and the Unicode
     minus are normalized by others -- the same opener set
     the backend exporter disarms. All read as text once
     prefixed. */
  if(/^[\s\u0000-\u001f\u007f\u00ad\u180e\u200b-\u200f\u2060\ufeff]*[=+\-@|%\uff1d\uff0b\uff0d\uff20\uff5c\uff05\u2212]/.test(text)
    &&!/^-?\d+(\.\d+)?$/.test(text.trim()))
    text="'"+text;
  return /[",\r\n]/.test(text)
    ?'"'+text.replace(/"/g,'""')+'"':text;
}
function statementCsv(statement){
  const iso=seconds=>{
    const at=num(seconds,0);
    if(!(at>0)||at>MAX_ISO_SECONDS) return "";
    const d=new Date(at*1000);
    return Number.isNaN(d.getTime())?"":d.toISOString();
  };
  const lines=[STATEMENT_CSV_COLUMNS.join(",")];
  for(const row of (statement&&statement.rows)||[]){
    if(!row||typeof row!=="object") continue;
    const values={...row,
      original_amount_gen:weiToGenText(weiString(row.original_amount_wei)),
      paid_to_seller_gen:weiToGenText(weiString(row.paid_to_seller_wei)),
      refunded_to_buyer_gen:weiToGenText(weiString(row.refunded_to_buyer_wei)),
      locked_gen:weiToGenText(weiString(row.locked_wei)),
      created_at_iso:iso(row.created_at),
      closed_at_iso:iso(row.closed_at)};
    lines.push(STATEMENT_CSV_COLUMNS
      .map(column=>statementCsvCell(values[column])).join(","));
  }
  /* BOM so spreadsheet apps read UTF-8 titles as UTF-8. */
  return "\uFEFF"+lines.join("\r\n")+"\r\n";
}

/* ---- deal template / repeat deal ----
   The reusable creation terms of one deal -- title, criteria,
   the milestone split at each milestone's ORIGINAL amount,
   the delivery / review windows, and for a deal that started
   as an open listing its listing window and rating floor --
   the same shape the contract's get_deal_template returns
   (interface 7) and the backend/SDK derive. Built here from
   the normalized deal already read, so reuse works against
   the older live deployment too. State, delivery evidence,
   dispute filings and verdicts are stripped: how the source
   deal went must not leak into the next deal's terms. A
   partial release shrinks a milestone's live remainder,
   never its template amount, and the milestone amounts
   always add up to total_amount_wei. */
function buildDealTemplate(deal){
  if(!deal||typeof deal!=="object") deal={};
  const milestones=(deal.milestones||[])
    .filter(m=>m&&typeof m==="object").map((m,i)=>{
    const remainder=BigInt(weiString(m.amountWei));
    const partial=BigInt(weiString(m.partialReleasedWei));
    const original=BigInt(weiString(m.originalAmountWei))
      ||remainder+partial;
    return {index:i,
      title:strValue(m.title),criteria:strValue(m.criteria),
      amount_wei:original.toString()};
  });
  const total=milestones.reduce(
    (sum,m)=>sum+BigInt(m.amount_wei),0n);
  const listingDeadline=deal.listingDeadline||0;
  const createdAt=deal.createdAt||0;
  return {
    source_deal_id:Number.isSafeInteger(deal.id)
      &&deal.id>=0?deal.id:-1,
    /* How the source deal started, not where it ended up: a
       listing a seller took still templates as "open" with
       its floor, while seller / seller_assigned name who
       took it so a rehire can prefill them instead. */
    kind:listingDeadline>0?"open":"assigned",
    title:strValue(deal.title),criteria:strValue(deal.criteria),
    seller:(strValue(deal.seller)||ZERO).toLowerCase(),
    seller_assigned:deal.sellerAssigned===true,
    total_amount_wei:total.toString(),
    delivery_window_seconds:deal.deliveryWindow||0,
    review_window_seconds:deal.reviewWindow||0,
    listing_window_seconds:listingDeadline>createdAt
      ?listingDeadline-createdAt:0,
    min_completed:deal.minCompleted||0,
    min_weighted_avg:deal.minWeightedAvg||0,
    min_distinct_buyers:deal.minDistinctBuyers||0,
    min_successful_scored_amount_wei:
      deal.minSuccessfulScoredAmountWei||"0",
    /* The range the source listing offered ("0" when
       fixed-price); milestones sum to the agreed price. */
    budget_min_wei:deal.budgetMinWei||"0",
    budget_max_wei:deal.budgetMaxWei||"0",
    /* The classification rides with the terms (interface
       17); the buyer re-applies it on the new deal. */
    tags:normDealTags(deal.tags),
    milestones,
  };
}
/* Template -> create-form values. The default mode rehires
   the assigned seller; when that seller is the connected
   account itself (reusing a deal you sold on) it re-posts
   open instead -- you cannot hire yourself -- and says so
   via selfSeller so the app can explain the switch. A
   single milestone that merely restates the deal is the
   single-payment form; any other split keeps milestones.
   Window and floor values are the template's exact numbers
   as strings: the app inserts a select option for a value
   the preset list does not carry instead of snapping the
   terms to a neighbouring preset. */
function templateFormValues(template,account){
  if(!template||typeof template!=="object") template={};
  const seller=strValue(template.seller)||ZERO;
  const selfSeller=template.seller_assigned&&sameAddr(account,seller);
  const mode=template.seller_assigned&&!selfSeller?"seller":"open";
  const rawMilestones=(template.milestones||[])
    .filter(m=>m&&typeof m==="object");
  const milestones=rawMilestones.map(m=>({
    title:strValue(m.title),criteria:strValue(m.criteria),
    amount:weiToInput(m.amount_wei||"0"),
  }));
  const single=milestones.length===1
    &&milestones[0].title===strValue(template.title)
    &&milestones[0].criteria===strValue(template.criteria);
  const floorWei=BigInt(
    weiString(template.min_successful_scored_amount_wei));
  /* A source that listed at a budget range re-posts as one
     in open mode: fund the top again, rescale the split
     from the agreed price back up to it in proportion
     (last milestone takes the remainder, the contract's
     scaling), and carry the range bottom. A rehire keeps
     the agreed price and no range. */
  const budgetMinWei=BigInt(weiString(template.budget_min_wei));
  const budgetMaxWei=BigInt(weiString(template.budget_max_wei));
  const totalWei=BigInt(weiString(template.total_amount_wei));
  const repostRange=mode==="open"&&budgetMinWei>0n
    &&budgetMaxWei>budgetMinWei&&totalWei>0n;
  let formMilestones=milestones;
  if(repostRange){
    let running=0n;
    formMilestones=milestones.map((m,i)=>{
      const agreed=BigInt(weiString(rawMilestones[i].amount_wei));
      const scaled=i===milestones.length-1
        ?budgetMaxWei-running
        :agreed*budgetMaxWei/totalWei;
      running+=scaled;
      return {...m,amount:weiToInput(scaled)};
    });
  }
  const countText=value=>{
    const n=num(value,0);
    return Number.isSafeInteger(n)&&n>=0?String(n):"0";
  };
  return {
    mode,selfSeller,
    payMode:single?"single":"milestones",
    seller:mode==="seller"?seller:"",
    title:strValue(template.title),
    criteria:strValue(template.criteria),
    amount:weiToInput(repostRange?budgetMaxWei:totalWei),
    budgetMin:repostRange?weiToInput(budgetMinWei):"",
    milestones:formMilestones,
    deliveryWindow:countText(template.delivery_window_seconds),
    reviewWindow:countText(template.review_window_seconds),
    listingWindow:countText(template.listing_window_seconds),
    minCompleted:countText(template.min_completed),
    minWeighted:countText(template.min_weighted_avg),
    minDistinctBuyers:countText(template.min_distinct_buyers),
    minSuccessfulAmount:floorWei>0n?weiToInput(floorWei):"",
  };
}

/* ---- receipt / broadcast helpers ----
   Finalized is not succeeded, and enum names do not all keep
   their case through the transport layers: normalize before
   comparing, so a verified outcome is never left pending (or
   a consensus failure read as success) over casing alone. A
   boolean txExecutionResult is not 1, however Number() reads
   it. */
const EXECUTION_RESULT_NAMES={0:"NOT_VOTED",1:"FINISHED_WITH_RETURN",
  2:"FINISHED_WITH_ERROR",3:"TIMEOUT",4:"NONDET_DISAGREE",
  5:"DETERMINISTIC_VIOLATION"};
const CONSENSUS_FAILURE_NAMES=new Set(["DISAGREE","MAJORITY_DISAGREE",
  "NO_MAJORITY","MAJORITY_TIMEOUT","DETERMINISTIC_VIOLATION"]);
const CONSENSUS_RESULT_NAMES={0:"IDLE",1:"MAJORITY_AGREE",
  2:"MAJORITY_DISAGREE",3:"MAJORITY_TIMEOUT",
  4:"DETERMINISTIC_VIOLATION",5:"NO_MAJORITY"};
function normalizedEnumName(value){
  return typeof value==="string"&&value.trim()
    ?value.trim().toUpperCase():null;
}
function receiptExecutionName(receipt){
  if(!receipt||typeof receipt!=="object") return null;
  const named=normalizedEnumName(receipt.txExecutionResultName);
  const numeric=receipt.txExecutionResult;
  const fromNumeric=(typeof numeric==="number"
      ||typeof numeric==="bigint"
      ||(typeof numeric==="string"&&/^\d+$/.test(numeric)))
    ?EXECUTION_RESULT_NAMES[Number(numeric)]||null:null;
  /* Name and number disagreeing is a malformed transport:
     the numeric chain value wins, so a RETURN name can never
     mask a FINISHED_WITH_ERROR number. */
  if(named&&fromNumeric&&named!==fromNumeric) return fromNumeric;
  return named||fromNumeric
    ||normalizedEnumName(receipt.executionResult);
}
function receiptConsensusName(receipt){
  if(!receipt||typeof receipt!=="object") return null;
  const named=normalizedEnumName(receipt.resultName);
  const numeric=receipt.result;
  const fromNumeric=(typeof numeric==="number"
      ||typeof numeric==="bigint"
      ||(typeof numeric==="string"&&/^\d+$/.test(numeric)))
    ?CONSENSUS_RESULT_NAMES[Number(numeric)]||null:null;
  if(named&&fromNumeric&&named!==fromNumeric) return fromNumeric;
  return named||fromNumeric;
}
const isTxHash=value=>typeof value==="string"
  &&/^0x[0-9a-fA-F]{64}$/.test(value);
/* A fee estimate is only usable in the promised shape: an
   object carrying a distribution and a non-negative whole
   feeValue, messageAllocations an array when present.
   Anything else is a failed estimate (null), never undefined
   fee fields handed to the wallet or a negative "fee" that
   makes an unaffordable escrow look covered. */
function feeEstimateWei(estimate){
  if(!estimate||typeof estimate!=="object"||Array.isArray(estimate))
    return null;
  if(estimate.distribution===undefined||estimate.distribution===null)
    return null;
  if(estimate.messageAllocations!==undefined
      &&!Array.isArray(estimate.messageAllocations)) return null;
  const fee=estimate.feeValue;
  /* Past uint256 (or 78 digits, its longest spelling) the
     estimate is malformed, not a fee: converting a
     hundred-thousand-digit string and comparing balances
     against it made every escrow look unaffordable. */
  const maxFee=(1n<<256n)-1n;
  if(typeof fee==="bigint")
    return fee>=0n&&fee<=maxFee?fee:null;
  if(typeof fee==="number")
    return Number.isSafeInteger(fee)&&fee>=0?BigInt(fee):null;
  if(typeof fee==="string"&&fee.length<=78&&/^\d+$/.test(fee)){
    const value=BigInt(fee);
    return value<=maxFee?value:null;
  }
  return null;
}
/* #deal=<id> deep link: only a safe-integer id names a deal.
   Number() would round a longer digit string onto a different
   deal (or Infinity, which BigInt then throws on), so an
   out-of-range id is simply not a deal link. */
function dealIdFromHash(hash){
  const m=/^#deal=(\d+)$/.exec(String(hash||""));
  if(!m) return null;
  const id=Number(m[1]);
  return Number.isSafeInteger(id)?id:null;
}
