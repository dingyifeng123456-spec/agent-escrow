async function __loadGenlayer(){
  const bin=atob(__GL_B64);
  const bytes=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const code=await new Response(stream).text();
  const url=URL.createObjectURL(new Blob([code],{type:"text/javascript"}));
  try{ return await import(url); } finally { URL.revokeObjectURL(url); }
}
let createClient, testnetClarke;
try{
  const __mod=await __loadGenlayer();
  createClient=__mod.createClient;
  testnetClarke=__mod.chains && __mod.chains.testnetClarke;
  if(typeof createClient!=="function"||!testnetClarke) throw new Error("unexpected bundle shape");
}catch(err){
  clearTimeout(window.__aeBootTimer);
  const zh=(()=>{try{return localStorage.getItem("agent-escrow-lang")==="zh";}catch(e){return false;}})();
  const el=document.getElementById("errorBanners");
  el.innerHTML="<div class=\"error-banner\" role=\"alert\"><span class=\"eb-msg\">"+(zh?"页面脚本未能启动，链上数据暂时读不到。":
    "The page script could not start, so on-chain data is unavailable.")+"</span>"
    +"<span class=\"eb-acts\"><button type=\"button\" class=\"btn btn-gold btn-sm\" id=\"aeBootReload\">"
    +(zh?"刷新页面":"Reload page")+"</button></span></div>";
  el.style.display="flex";
  document.getElementById("aeBootReload").addEventListener("click",()=>location.reload());
  throw err;
}
