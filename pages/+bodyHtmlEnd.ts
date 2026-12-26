import type { PageContextServer } from "vike/types";

const sellerCapture = `<script>(function(){try{var r=new URLSearchParams(location.search).get("ref");var n=r&&["Aix","Bix","Cix","Dix","Eix"].find(function(s){return s.toLowerCase()===r.trim().toLowerCase()});if(n){localStorage.setItem("cffk-seller-ref",n);document.cookie="cffk-seller-ref="+n+"; path=/; max-age=7776000; samesite=lax";}}catch(e){}})();</script>`;

export default function bodyHtmlEnd(pageContext: PageContextServer) {
  return sellerCapture + (pageContext.siteCustomCode?.footerCode ?? "");
}
