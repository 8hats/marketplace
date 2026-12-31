function initReport(root){const id=x=>root.querySelector('#'+x);const $=s=>[...root.querySelectorAll(s)];
$('[data-i]').forEach(e=>{if(e.dataset.i==='card')return;const u=IMG[e.dataset.i];if(e.tagName==='image')e.setAttribute('href',u);else e.src=u});
const pv=id('preview'),img=pv&&pv.querySelector('img');if(!pv)window.cardReady=Promise.resolve('');else{window.cardReady=drawCard(CARD).then(u=>{$('[data-i=card]').forEach(e=>e.src=u);id('download').href=u;return u}).catch(()=>{id('imagehint').textContent='The image could not be drawn in this browser. Open the report in Chrome to get it.'});
$('[data-share]').forEach(b=>b.onclick=()=>{if(!pv.open)pv.showModal();pv.scrollTop=0})}
$('[data-close]').forEach(b=>b.onclick=()=>b.closest('dialog').close());$('[data-print]').forEach(b=>b.onclick=()=>print());
const dialog=id('share-card');
if(dialog&&CARD){
 const status=id('card-status'),save=id('card-save'),send=id('card-send'),copyImage=id('card-copy');
 let file;
 const prepare=async()=>{
  status.textContent='Preparing your image…';
  const url=await drawCard(CARD);
  id('card-art').src=url;
  save.href=url;
  save.hidden=false;
  status.textContent='';
  const bytes=Uint8Array.from(atob(url.split(',')[1]),ch=>ch.charCodeAt(0));
  file=new File([bytes],'8Hats-Checkup.png',{type:'image/png'});
  copyImage.hidden=!(navigator.clipboard?.write&&window.ClipboardItem);
  send.hidden=!(navigator.share&&navigator.canShare?.({files:[file]}));
  return url;
 };
 let ready;
 $('[data-card-open]').forEach(button=>{
  button.hidden=false;
  button.onclick=()=>{
   dialog.showModal();
   dialog.scrollTop=0;
   if(!ready)ready=prepare().catch(()=>{
    ready=null;
    status.textContent=save.hidden?'Open this report in a desktop browser to create your image.':'Use Download PNG to save your card.';
   });
  };
 });
 send.onclick=async()=>{
  try{await navigator.share({files:[file]})}
  catch(e){if(e.name!=='AbortError')status.textContent='Sharing is unavailable. Download the PNG instead.'}
 };
 copyImage.onclick=async()=>{
  try{await navigator.clipboard.write([new ClipboardItem({'image/png':file})]);status.textContent='Image copied.'}
  catch{status.textContent='Copy is unavailable. Download the PNG instead.'}
 };
}
const copy=async(box,hint,ok)=>{try{await navigator.clipboard.writeText(id(box).value);id(hint).textContent=ok}catch{id(box).focus();id(box).select();id(hint).textContent='Text selected. Use Copy on your device.'}};
if(pv){id('postcopy').onclick=()=>copy('post','posthint','Post copied. Paste it into LinkedIn.');
id('imagecopy').onclick=async()=>{try{await navigator.clipboard.write([new ClipboardItem({'image/png':fetch(img.src).then(r=>r.blob())})]);id('imagehint').textContent='Image copied. Paste it into LinkedIn before copying the text.'}catch{id('imagehint').textContent='Image copy is unavailable here. Download the PNG and add it as a photo.'}}}
const copyFallback=(t,title)=>{const d=id('fallback'),box=d.querySelector('textarea');d.querySelector('h2').textContent=title;box.value=t;if(!d.open)d.showModal();box.select()};
$('[data-prompt]').forEach(b=>b.onclick=async()=>{const t=id(b.dataset.prompt).innerText,status=b.closest('.tr')?.querySelector('.prompt-copy-status');try{await navigator.clipboard.writeText(t);b.textContent='Copied';if(status)status.textContent='Prompt copied.'}catch{copyFallback(t,'Copy this prompt');if(status)status.textContent='Prompt selected. Use Copy on your device.'}});
const copyCommand=async text=>{
 try{await navigator.clipboard.writeText(text);return true}catch{}
 const field=document.createElement('textarea');
 field.value=text;
 field.readOnly=true;
 field.style.cssText='position:fixed;top:0;opacity:0';
 document.body.appendChild(field);
 try{field.select();return document.execCommand('copy')}catch{return false}finally{field.remove()}
};
$('[data-copy-cmd]').forEach(b=>b.onclick=async()=>{
 const t=id(b.dataset.copyCmd).textContent,status=b.closest('.bt-cmd-row').querySelector('.bt-copy-status');
 if(await copyCommand(t)){status.textContent='Command copied.';b.focus()}
 else{copyFallback(t,'Copy this command');status.textContent='Command selected. Use Copy on your device.'}
});
$('[data-feedback]').forEach(b=>b.onclick=()=>{id('draft').value=b.dataset.draft||'I think a Checkup result may be incorrect. Here’s what I noticed: ';id('draftstatus').textContent='';id('response').showModal()});id('copydraft').onclick=()=>copy('draft','draftstatus','Note copied. Open Feedback to paste and send.');
const v=$('[data-vote]');v.forEach(b=>b.onclick=()=>{v.forEach(e=>e.setAttribute('aria-pressed',e===b));root.querySelector('.votestatus').textContent='Selected for this preview. No feedback sent.'});
$('[data-pause]').forEach(b=>b.onclick=()=>{$('[data-pause]').forEach(x=>x.setAttribute('aria-pressed',x===b));$('[data-pd]').forEach(d=>d.hidden=d.dataset.pd!==b.dataset.pause)});
const io=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.add('go');io.unobserve(e.target)}}),{threshold:.15});$('.deck,.cmp').forEach(e=>io.observe(e))}
