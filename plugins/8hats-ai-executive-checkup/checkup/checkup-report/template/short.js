// The Short report's own behaviour. It does nothing on a page without it.
function initShort(root){
if(!root.querySelector('[data-short]'))return;
const id=x=>root.querySelector('#'+x),$=s=>[...root.querySelectorAll(s)];
const host=()=>document.querySelector('dialog[open]')||document.body;
const old=t=>{const a=document.createElement('textarea');a.value=t;a.setAttribute('readonly','');a.style.cssText='position:fixed;top:0;opacity:0';host().appendChild(a);a.select();let ok=false;try{ok=document.execCommand('copy')}catch{}a.remove();return ok};
const copy=async t=>{if(window.isSecureContext&&navigator.clipboard?.writeText){try{await navigator.clipboard.writeText(t);return true}catch{}}return old(t)};
$('[data-copy]').forEach(b=>{b.hidden=false;const was=b.textContent;b.onclick=async()=>{const src=id(b.dataset.copy),ok=await copy(src.textContent.trim());
 if(!ok){const r=document.createRange();r.selectNodeContents(src);getSelection().removeAllRanges();getSelection().addRange(r)}
 b.textContent=ok?'Copied':'Text selected. Use Copy on your device.';b.focus();setTimeout(()=>b.textContent=was,2500)}});
// The main action: show the upload instruction, then copy it within the same click. Without scripts it is already on the page.
const box=id('detail-prompt');
// A box inside a collapsed row is already out of the way.
if(box){if(location.hash!=='#detail-prompt'&&!box.closest('details'))box.hidden=true;
 $('[data-detail]').forEach(a=>a.addEventListener('click',e=>{if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;e.preventDefault();
  box.hidden=false;for(let d=box.closest('details');d;d=d.parentElement.closest('details'))d.open=true;
  box.scrollIntoView({block:'nearest'});const field=id('detail-phrase'),button=id('copy-detail-again');
  if(field)field.focus({preventScroll:true});if(button)button.click()}))}
const save=(blob,name)=>{const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;host().appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000)};
$('[data-ics]').forEach(b=>{b.hidden=false;b.onclick=()=>{
 const pad=n=>String(n).padStart(2,'0'),local=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
 const on=b.dataset.on||local(new Date(Date.now()+14*864e5));
 const next=new Date(on+'T00:00:00Z');next.setUTCDate(next.getUTCDate()+1);
 const day=s=>s.replace(/-/g,''),esc=s=>s.replace(/([,;\\])/g,'\\$1');
 const fold=l=>{const o=[];while(l.length>73){o.push(l.slice(0,73));l=' '+l.slice(73)}o.push(l);return o.join('\r\n')};
 const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//8Hats Lab//AI Executive Checkup//EN','CALSCALE:GREGORIAN','METHOD:PUBLISH','BEGIN:VEVENT',
  'UID:checkup-'+day(on)+'@8hats.ai','DTSTAMP:'+new Date().toISOString().replace(/[-:]|\.\d+/g,''),
  'DTSTART;VALUE=DATE:'+day(on),'DTEND;VALUE=DATE:'+day(next.toISOString().slice(0,10)),
  'SUMMARY:Run your 8Hats AI Executive Checkup again','DESCRIPTION:'+esc(b.dataset.ics)+'\\nhttps://8hats.ai/checkup','URL:https://8hats.ai/checkup','TRANSP:TRANSPARENT','END:VEVENT','END:VCALENDAR'];
 save(new Blob([lines.map(fold).join('\r\n')+'\r\n'],{type:'text/calendar'}),'8hats-checkup-'+on+'.ics');
 const note=b.closest('section').querySelector('[data-ics-note]'),name=new Date(on+'T00:00:00Z').toLocaleDateString('en-US',{month:'long',day:'numeric',timeZone:'UTC'});
 if(note){note.dataset.was||=note.textContent;note.textContent='Reminder file downloaded. Open it to add '+name+' to your calendar. '+note.dataset.was}}});
const dlg=id('result-dlg');
if(dlg){const cv=id('result-cv'),car=id('result-car'),data=JSON.parse(cv.dataset.result);let opener;
 const draw=()=>{const c=cv.getContext('2d'),F=(w,s)=>w+' '+s+'px Mulish,system-ui,sans-serif';
  c.fillStyle='#33332F';c.fillRect(0,0,1200,630);c.fillStyle='#3d3d38';for(let y=10;y<630;y+=22)for(let x=10;x<1200;x+=22)c.fillRect(x,y,2,2);
  c.fillStyle='#C7E2D8';c.fillRect(70,74,10,44);c.fillStyle='#F4F1E8';c.textBaseline='alphabetic';c.font=F(800,36);c.fillText('8Hats AI Executive Checkup',100,110);
  if(data.sample){c.font=F(700,30);c.fillText('Sample, illustrative data',100,160)}
  const column=1060/data.stats.length;
  data.stats.forEach((stat,i)=>{const x=70+i*column;c.fillStyle='#fff';c.font=F(800,104);c.fillText(stat[0],x,310,column-60);
   c.fillStyle='#E3EFEA';c.font=F(700,36);c.fillText(stat[1],x+4,368,column-30);c.fillText(stat[2],x+4,412,column-30)});
  c.fillStyle='#F4F1E8';c.font=F(800,36);c.fillText('8hats.ai/checkup',70,566);
  if(car.naturalWidth){const h=130,w=h*car.naturalWidth/car.naturalHeight;for(let k=0;k<data.cars;k++)c.drawImage(car,1130-(k+1)*(w+16),462,w,h)}};
 $('[data-result-share]').forEach(b=>{b.hidden=false;b.onclick=()=>{opener=b;dlg.showModal();dlg.scrollTop=0;draw();
  if(document.fonts?.load)Promise.all([document.fonts.load('800 120px Mulish'),car.decode?car.decode().catch(()=>{}):0]).then(draw,draw)}});
 dlg.addEventListener('close',()=>opener?.focus());
 id('result-save').onclick=()=>cv.toBlob(blob=>save(blob,'my-8hats-checkup.png'),'image/png')}
// Paper shows everything the page holds.
let shut=[];
window.addEventListener('beforeprint',()=>{shut=$('details:not([open])');shut.forEach(d=>d.open=true)});
window.addEventListener('afterprint',()=>{shut.forEach(d=>d.open=false);shut=[]})}
