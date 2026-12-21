// Draws the approved 1200 x 1500 LinkedIn card from the reader's numbers, inside the page. Returns a PNG as a data URL.
async function drawCard(d){
const load=n=>new Promise((ok,no)=>{const i=new Image();i.onload=()=>ok(i);i.onerror=()=>no(Error('picture '+n));i.src=IMG[n]});
const [pic,logo]=await Promise.all([load(d.picture),load('logo'),...[700,800,900].map(w=>document.fonts.load(w+' 40px Mulish','A'))]);
const c=document.createElement('canvas');c.width=1200;c.height=1500;const g=c.getContext('2d');g.textBaseline='alphabetic';const spaced='letterSpacing' in g;
const box=(y,h,col)=>{g.fillStyle=col;g.fillRect(0,y,1200,h)};
const wide=(t,z,w,ls)=>{g.font=`${w} ${z}px Mulish`;if(spaced)g.letterSpacing=ls*z+'px';return g.measureText(t).width+(spaced?0:ls*z*t.length)};
// text, x, top of the line, size, weight, letter spacing in em, line height, colour, right-aligned, widest allowed (longer text shrinks)
const put=(t,x,y,s,w,ls,lh,col,right,max)=>{let z=s;while(max&&wide(t,z,w,ls)>max&&z>20)z-=2;const W=wide(t,z,w,ls),base=y+(lh*s-1.255*s)/2+1.005*s;g.fillStyle=col;x=right?x-W:x;
if(spaced)g.fillText(t,x,base);else for(const ch of t){g.fillText(ch,x,base);x+=g.measureText(ch).width+ls*z}};
const ink='#1C1C1A',n=1.255;box(0,1500,'#EAF0F2');
put('I took the 8Hats AI Executive Checkup',60,40,40,800,-.02,n,ink);{const h=200*logo.height/logo.width;g.drawImage(logo,940,40+(50.2-h)/2,200,h)}
const scope=d.sample?'Illustrative data':d.partial?'Based on available history from supported tools':d.partial===false?'Supported tools only':'';
const head=(scope?43.65:0)+(d.title?88.2:0),top=Math.round(1393.8-(42+head+28+132+8+111.36+44)),y0=124;
{const h=top-y0,s=Math.max(1200/pic.width,h/pic.height),w=1200/s,k=h/s;g.drawImage(pic,(pic.width-w)*.08,(pic.height-k)/2,w,k,0,y0,1200,h)}
box(top,1394-top,'#00695E');let y=top+42;
if(scope){put(scope,60,y,30,800,0,n,'#C7E2D8');y+=43.65}
if(d.title){put(d.title,60,y,84,900,-.04,1.05,'#fff',0,1082);y+=88.2}
y+=28;let L=48,W;const size=()=>W=d.numbers.map(([,a,b])=>Math.max(wide(a,L,800,-.015),wide(b,L,800,-.015)));size();while(L>36&&W.length>2&&1080-W[0]-W[1]-W[2]<52){L-=1;size()}
const gap=W.length<3?90:(1080-W[0]-W[1]-W[2])/2;let x=60;d.numbers.forEach(([v,a,b],i)=>{put(v,x,y,132,900,-.055,1,'#fff',0,W[i]+gap-14);put(a,x,y+140+(48-L)*.5,L,800,-.015,1.16,'#fff');put(b,x,y+195.68-(48-L)*.5,L,800,-.015,1.16,'#fff');x+=W[i]+gap});
box(1394,106,'#FAE5C4');put('What kind of AI driver are you?',60,1422,40,900,0,n,ink);put('8hats.ai/checkup',1140,1422,40,900,0,n,ink,1);
return c.toDataURL('image/png')}
