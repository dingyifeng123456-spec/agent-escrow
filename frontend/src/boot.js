/* If the module below fails to start, say so instead of leaving skeletons. */
window.__aeBootTimer=setTimeout(function(){
  if(window.__aeReady)return;
  var zh=false;try{zh=localStorage.getItem("agent-escrow-lang")==="zh";}catch(e){}
  var el=document.getElementById("errorBanners");
  el.innerHTML="<div class=\"error-banner\" role=\"alert\"><span class=\"eb-msg\">"+(zh?"页面脚本未能启动，链上数据暂时读不到。":
    "The page script could not start, so on-chain data is unavailable.")+"</span>"
    +"<span class=\"eb-acts\"><button type=\"button\" class=\"btn btn-gold btn-sm\" id=\"aeBootReload\">"
    +(zh?"刷新页面":"Reload page")+"</button></span></div>";
  el.style.display="flex";
  document.getElementById("aeBootReload").addEventListener("click",function(){location.reload();});
},9000);
