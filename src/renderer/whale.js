// 兩層共用同一個時鐘。暫停期間不建模型，也不累積待畫的漣漪。
(function (host) {
  const $ = id => host.document?.getElementById?.(id);
  const holds = new Set();
  let mood = 'calm', isEmpty = true, mounted = false, failed = false;
  let Whale, Water, raf = null, dirty = true, calmM = {};
  function schedule() {
    if (mounted && !failed && !holds.size && raf == null && (dirty || !calmM.matches))
      raf = host.requestAnimationFrame(frame);
  }
  function frame(now) {
    raf = null;
    if (holds.size) return;
    try {
      Water ||= waterLayer();
      Whale ||= whaleLayer();
      Whale.frame(now);
      Water.frame(now);
      dirty = false;
    } catch {
      failed = true;
      $('water').hidden = $('whale').hidden = true;
    }
    schedule();
  }
  function pause(reason, on) {
    if (on) {
      holds.add(reason);
      if (raf != null) host.cancelAnimationFrame(raf);
      raf = null;
      Whale?.reset();
    } else {
      holds.delete(reason);
      schedule();
    }
  }
  function clear() { Water?.clear(); Whale?.clear(); }
  function redraw() { dirty = true; schedule(); }
  function mount() {
    if (mounted || !$('water')?.getContext || !$('whale')?.getContext || !host.requestAnimationFrame) return;
    mounted = true;
    calmM = host.matchMedia?.('(prefers-reduced-motion: reduce)') || {};
    for (const id of ['water','whale']) {
      const cv = $(id);
      cv.addEventListener?.('webglcontextlost', e => {
        e.preventDefault();
        pause(id, true);
        $('water').hidden = $('whale').hidden = true;
        if (id === 'water') Water = null; else Whale = null;
        clear();
      });
      cv.addEventListener?.('webglcontextrestored', () => {
        failed = false;
        dirty = true;
        pause(id, false);
        if (!holds.has('water') && !holds.has('whale')) $('water').hidden = $('whale').hidden = false;
      });
    }
    host.addEventListener?.('resize', redraw);
    calmM.addEventListener?.('change', () => { clear(); redraw(); });
    const visibility = () => pause('hidden', host.document.hidden);
    host.document.addEventListener?.('visibilitychange', visibility);
    visibility();
  }
  host.TFSea = { mount, pause, clear, redraw,
    drop(...args) { if (Whale && !holds.size && !calmM.matches && !failed) Water?.drop(...args); },
    from(el, ...args) { if (Whale && !holds.size && !calmM.matches && !failed) Water?.from(el, ...args); },
    setMood(value) { mood = value; if ($('sea')) $('sea').dataset.s = value; },
    setEmpty(value) { if (isEmpty !== value) { isEmpty = value; redraw(); } }
  };
/* ---------- 水面漣漪：只在有動作時畫，平靜時完全停下 ---------- */
function waterLayer(){const cv=$('water'),g=cv.getContext('webgl',{alpha:true,antialias:false}),N=12;let drops=[],on=0,U;
 if(!g) throw Error();
 {const mk=(t,s)=>{const o=g.createShader(t);g.shaderSource(o,s);g.compileShader(o);if(!g.getShaderParameter(o,g.COMPILE_STATUS))throw Error();return o},pr=g.createProgram();
 g.attachShader(pr,mk(g.VERTEX_SHADER,'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'));
 g.attachShader(pr,mk(g.FRAGMENT_SHADER,`precision highp float;uniform vec2 R;uniform vec4 D[${N}];
 void main(){vec2 q=vec2(gl_FragCoord.x,R.y-gl_FragCoord.y),n=vec2(0.);
 for(int i=0;i<${N};i++){float s=D[i].w;if(s<=0.)continue;float a=D[i].z;vec2 v=q-D[i].xy;v.y*=1.18;float d=length(v)+.01;
  float r=a*(95.+45.*s),w=26.+a*34.,x=(d-r)/w,k=.21-.022*a;
  float e=exp(-x*x*1.6)*smoothstep(0.,.15,a)*pow(max(0.,1.-a/4.6),1.6);
  n+=v/d*cos((d-r)*k)*e*s*min(1.,14./sqrt(d+40.)+.15);}
 float l=dot(n,normalize(vec2(-.55,-.83))),hi=pow(max(l,0.),1.5),lo=max(-l,0.);
 float A=clamp(hi*.62+lo*.5,0.,.8);vec3 c=mix(vec3(.01,.04,.1),vec3(.68,.83,1.),hi*.62/(hi*.62+lo*.5+.0001));
 gl_FragColor=vec4(c*A,A);}`));
 g.bindBuffer(g.ARRAY_BUFFER,g.createBuffer());g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),g.STATIC_DRAW);
 g.enableVertexAttribArray(0);g.bindAttribLocation(pr,0,'a');g.linkProgram(pr);if(!g.getProgramParameter(pr,g.LINK_STATUS))throw Error();g.useProgram(pr);g.vertexAttribPointer(0,2,g.FLOAT,false,0,0);U={R:g.getUniformLocation(pr,'R'),D:g.getUniformLocation(pr,'D')}}
 function draw(now){const w=cv.clientWidth,h=cv.clientHeight;if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
  drops=drops.filter(d=>now-d.t<4600);const a=new Float32Array(N*4);drops.forEach((d,i)=>a.set([d.x,d.y,Math.max(0,now-d.t)/1000,now<d.t?0:d.s],i*4));
  g.viewport(0,0,w,h);g.uniform2f(U.R,w,h);g.uniform4fv(U.D,a);g.drawArrays(g.TRIANGLES,0,3);
  on=drops.length}
 return{drop(x,y,s=1,late=0){if(!g||calmM.matches||host.document.hidden)return;if(drops.length>=N)drops.shift();drops.push({x,y,s,t:performance.now()+late});Whale.push(x,y,s,late);on=1},
  from(el,s,late){if(!el)return;const b=el.getBoundingClientRect();this.drop(b.left+b.width/2,b.top+b.height/2,s,late)},clear(){drops=[]},frame(t){if(on)draw(t)}}}

/* ---------- 點雲鯨魚：曲面撒點，照光線決定哪些點看得見 ---------- */
function whaleLayer(){const cv=$('whale'),g=cv.getContext('webgl',{alpha:true,antialias:false,premultipliedAlpha:true});if(!g) throw Error();
 const lerp=(a,b,t)=>a+(b-a)*t,sm=(a,b,x)=>{x=Math.min(1,Math.max(0,(x-a)/(b-a)));return x*x*(3-2*x)};
 const S=[0,.03,.08,.16,.26,.37,.48,.59,.7,.8,.89,.96,1],TOP=[.03,.2,.35,.5,.68,.8,.8,.7,.53,.38,.27,.2,.15],BOT=[.05,.3,.55,.86,1.04,1.05,.93,.73,.5,.32,.21,.16,.12],WID=[.05,.34,.55,.76,.92,.95,.86,.69,.48,.3,.17,.11,.08];
 const at=(A,s)=>{let i=0;while(i<S.length-2&&s>S[i+1])i++;const h=S[i+1]-S[i],t=(s-S[i])/h,m=k=>k<=0?(A[1]-A[0])/(S[1]-S[0]):k>=S.length-1?(A[k]-A[k-1])/(S[k]-S[k-1]):(A[k+1]-A[k-1])/(S[k+1]-S[k-1]);const a=t*t*t,b=t*t;return(2*a-3*b+1)*A[i]+(a-2*b+t)*h*m(i)+(3*b-2*a)*A[i+1]+(a-b)*h*m(i+1)};
 /* 每個曲面回傳 [x,y,z,亮度,鰭的位置]；頭朝 +x，z 朝上 */
 const body=(u,v)=>{const s=u*u*.35+u*.65,a=v*2*Math.PI,c=Math.cos(a),n=Math.sin(a);let k=1,L=.86;
  const under=sm(-.12,-.5,n)*sm(.03,.1,s)*(1-sm(.42,.56,s));const gr=Math.pow(Math.abs(Math.sin(a*17)),.6);k-=under*.045*(1-gr);L*=1+under*(gr>.75?.9:-.9);
  const jaw=-.12-.3*sm(.02,.2,s)-.34*sm(.17,.225,s);if(s<.225){const j=(n-jaw)/.05;L*=1-Math.exp(-j*j);L*=1+.7*Math.exp(-((j-2.4)**2))};
  const e=Math.hypot((s-.215)*10,(n+.2)*1.05);if(e<.13)L=e<.06?0:2.2;
  if(n>.3&&s<.16)L*=.75+.6*(Math.sin(s*170)*Math.sin(a*9)>.5);
  return[5-10*s,at(WID,s)*c*k,(n>0?at(TOP,s):at(BOT,s))*n*k+(s<.2?-.12*(1-s/.2):0),L,0]};
 const fin=q=>(u,v)=>{const a=v*2*Math.PI,c=Math.cos(a),n=Math.sin(a),ch=(.3*(1-u)**.5+.2)*Math.sqrt(1-u**6)*(1+.07*Math.sin(u*34)*(c>0)),x=2.2-u*2.1-u*u*.7+c*ch;return[x,q*(.72+u*2.75-u*u*.35),-.62-u*.95+.1*n*(1-u*.8),.62+.3*(Math.abs(c)>.82),u]};
 const fluke=q=>(u,v)=>{const a=v*2*Math.PI,c=Math.cos(a),n=Math.sin(a),ch=.56*(1-u)**.62+.03+.1*Math.sin(u*Math.PI),mid=-4.82-.95*u**1.35-.14*(1-u);return[mid+c*ch+.12*Math.sin(u*Math.PI),q*(.02+u*2.05),.02+.075*n*(1-u*.8),1.1,0]};
 const dors=(u,v)=>{const a=v*2*Math.PI,c=Math.cos(a),n=Math.sin(a);return[-1.55-u*.42+c*.42*(1-u)**.75,n*.07*(1-u),.58+u*.4,1,0]};
 const parts=[[body,150,96],[fin(1),46,24],[fin(-1),46,24],[fluke(1),40,20],[fluke(-1),40,20],[dors,12,16]];
 const V=[],I=[],T=[];
 for(const[fn,N,M]of parts){const o=V.length/8;for(let i=0;i<=N;i++)for(let j=0;j<=M;j++){const u=Math.min(.999,i/N),v=j/M,e=.003,p=fn(u,v),a=fn(Math.min(.9995,u+e),v),b=fn(Math.max(0,u-e),v),c=fn(u,v+e),d=fn(u,v-e);
   const ux=a[0]-b[0],uy=a[1]-b[1],uz=a[2]-b[2],vx=c[0]-d[0],vy=c[1]-d[1],vz=c[2]-d[2];let x=uy*vz-uz*vy,y=uz*vx-ux*vz,z=ux*vy-uy*vx;const l=Math.hypot(x,y,z)||1;V.push(p[0],p[1],p[2],x/l,y/l,z/l,p[3],p[4])}
  /* 法線一律朝外：用曲面中心判斷 */
  for(let i=0;i<=N;i++){let mx=0,my=0,mz=0;for(let j=0;j<M;j++){const k=(o+i*(M+1)+j)*8;mx+=V[k]/M;my+=V[k+1]/M;mz+=V[k+2]/M}for(let j=0;j<=M;j++){const k=(o+i*(M+1)+j)*8;if((V[k]-mx)*V[k+3]+(V[k+1]-my)*V[k+4]+(V[k+2]-mz)*V[k+5]<0){V[k+3]*=-1;V[k+4]*=-1;V[k+5]*=-1}}}
  for(let i=0;i<N;i++)for(let j=0;j<M;j++){const a=o+i*(M+1)+j,b=a+M+1;I.push(a,b,a+1,a+1,b,b+1)}}
 let sum=0;for(let i=0;i<I.length;i+=3){const[a,b,c]=[I[i]*8,I[i+1]*8,I[i+2]*8],e=[0,1,2].map(k=>V[b+k]-V[a+k]),f=[0,1,2].map(k=>V[c+k]-V[a+k]);sum+=Math.hypot(e[1]*f[2]-e[2]*f[1],e[2]*f[0]-e[0]*f[2],e[0]*f[1]-e[1]*f[0]);T.push(sum)}
 let seed=9;const R=()=>(seed=seed*16807%2147483647)/2147483647,small=window.innerWidth<700,NP=small?42000:88000,ND=small?2600:6000,P=new Float32Array((NP+ND)*10);
 for(let i=0,t=0;i<NP;i++){const q=(i+R())/NP*sum;while(T[t]<q)t++;let a=R(),b=R();if(a+b>1){a=1-a;b=1-b}const w=[1-a-b,a,b],k=[0,1,2].map(m=>I[t*3+m]*8);for(let m=0;m<8;m++)P[i*10+m]=w[0]*V[k[0]+m]+w[1]*V[k[1]+m]+w[2]*V[k[2]+m];P[i*10+8]=R();P[i*10+9]=R()<.09?R():0}
 /* 打散順序，慢的電腦可以只畫其中一部分 */
 for(let i=NP-1;i>0;i--){const j=Math.floor(R()*(i+1))*10,k=i*10;for(let m=0;m<10;m++){const t=P[k+m];P[k+m]=P[j+m];P[j+m]=t}}
 for(let i=NP;i<NP+ND;i++){P.set([R()*26-13,R()*14-9,(R()**.8*2-1)*7,0,0,0,-1,0,R(),0],i*10)}
 const COM=`precision highp float;uniform vec2 R;uniform float W,Z,Y;uniform vec3 O;uniform float K;
 vec3 swim(vec3 p,float fin){float s=(5.-p.x)*.1;float a=smoothstep(.28,1.12,s);p.z+=a*a*1.5*sin(W-s*3.4)-.1*sin(W-.6)*(1.-smoothstep(0.,.4,s));
  p.z+=fin*fin*.75*sin(W*.5+.8)+fin*.12*sin(W*.5);p.x-=fin*fin*.3*cos(W*.5+.8);return p;}
 vec3 turn(vec3 p){float c=cos(Y),s=sin(Y);p=vec3(c*p.x-s*p.y,s*p.x+c*p.y,p.z);float d=cos(Z),e=sin(Z);p=vec3(p.x,d*p.y-e*p.z,e*p.y+d*p.z);return p;}
 vec4 proj(vec3 q){float d=17.+q.y;vec2 xy=(vec2(-q.x,q.z)*17./d)*K+O.xy;return vec4(xy/R*2.,(q.y+14.)/60.,1.);}`;
 const prog=(v,f)=>{const p=g.createProgram();for(const[t,c]of[[g.VERTEX_SHADER,v],[g.FRAGMENT_SHADER,f]]){const o=g.createShader(t);g.shaderSource(o,c);g.compileShader(o);if(!g.getShaderParameter(o,g.COMPILE_STATUS))throw Error();g.attachShader(p,o)}['p','n','m','r'].forEach((a,i)=>g.bindAttribLocation(p,i,a));g.linkProgram(p);if(!g.getProgramParameter(p,g.LINK_STATUS))throw Error();const u={};return{p,u:n=>u[n]??=g.getUniformLocation(p,n)}};
 const solid=prog(COM+'attribute vec3 p,n;attribute vec2 m;void main(){vec3 q=turn(swim(p-n*.035,m.y));gl_Position=proj(q);}','void main(){gl_FragColor=vec4(0.);}');
 const pts=prog(COM+`uniform float A,Q,D,F;uniform float C;uniform vec4 J[4];attribute vec3 p,n;attribute vec2 m,r;varying float a;varying float b;
 void main(){vec4 c;float l;vec3 q;
 if(m.x<0.){q=p;q.x=mod(p.x+13.-F*.55-r.x*F*.2,26.)-13.;q.z+=sin(F*.4+r.x*40.)*.25;c=proj(vec3(q.x,q.y,q.z));l=(.12+.3*smoothstep(-1.,6.,q.z))*step(.25,r.x);a=l;gl_PointSize=D*(1.+r.x*.5);}
 else{q=p;float go=0.;if(r.y>0.){float t=fract(F*.07+r.x*7.);go=t;q+=n*t*(.25+r.y*.9);q.x-=t*t*(1.6+r.y*3.2);q+=.28*t*vec3(sin(r.x*90.+F),sin(r.y*80.+F*.8),cos(r.x*70.+F*.7));}
  q=turn(swim(q,m.y));vec3 N=turn(n);vec3 eye=normalize(q-vec3(0.,-17.,0.));float f=-dot(N,eye);
  float k=max(0.,dot(N,normalize(vec3(-.42,-.42,.8)))),rim=pow(1.-clamp(f,0.,1.),2.6),fill=max(0.,dot(N,normalize(vec3(.75,-.5,-.45))));
  l=(.13+.9*pow(k,1.2)+.6*rim+.34*fill+.1*max(f,0.))*m.x;if(go>0.)l=.75*(1.-go)*(.4+l);
  a=step(r.x*.92+.04,l+.03)*(.42+.58*min(l,1.))*(go>0.?1.:smoothstep(-.02,.1,f));
  c=proj(q);gl_PointSize=D*(1.+.45*l)*(17./(17.+q.y));}
 vec2 s=c.xy*R*.5;vec2 push=vec2(0.);for(int i=0;i<4;i++){float t=J[i].z;if(J[i].w<=0.||t<=0.)continue;vec2 v=s-J[i].xy;float d=length(v)+1.,x=(d-t*330.)/(40.+t*40.);push+=v/d*exp(-x*x)*22.*J[i].w*max(0.,1.-t/3.2);}
 s+=push*Q;c.xy=s/R*2.;float side=smoothstep(A,A*1.3,abs(s.x-C));b=mix(1.,.1+.9*side,step(1.,A));gl_Position=c;}`,
 `precision mediump float;varying float a;varying float b;void main(){vec2 v=gl_PointCoord-.5;float k=a*b*(1.-smoothstep(.3,.52,length(v)));if(k<.01)discard;gl_FragColor=vec4(vec3(.84,.92,1.)*k,k);}`);
 const buf=(t,d)=>{const b=g.createBuffer();g.bindBuffer(t,b);g.bufferData(t,d,g.STATIC_DRAW);return b},bV=buf(g.ARRAY_BUFFER,new Float32Array(V)),bI=buf(g.ELEMENT_ARRAY_BUFFER,new Uint16Array(I)),bP=buf(g.ARRAY_BUFFER,P);
 let part=1,slow=0,seen=0,w=2.2,f=0,sp=1,last=0,J=[];
 function frame(now){if(!last)last=now;const dt=Math.min(.05,(now-last)/1000);slow+=now-last>42&&now-last<900;if(++seen===45){if(slow>22&&part>.3)part=Math.max(.3,part*.55);seen=slow=0}last=now;const busy=mood==='work';sp=lerp(sp,busy?1.5:mood==='err'?.45:.85,dt*1.2);w+=dt*sp*1.15;f+=dt*sp;
  const dpr=Math.min(2,window.devicePixelRatio||1),cw=cv.clientWidth,ch=cv.clientHeight,W=Math.round(cw*dpr),H=Math.round(ch*dpr);
  // 在寫入畫布尺寸前一起讀取版面，跟上側欄動畫。
  const column=!isEmpty && $('C')?.getBoundingClientRect();
  const C=column ? column.left+column.width/2-cw/2 : 0;
  if(cv.width!==W||cv.height!==H){cv.width=W;cv.height=H}
  const empty=isEmpty,kk=Math.min(cw*.075,ch*.16);
  g.viewport(0,0,W,H);g.clearColor(0,0,0,0);g.clearDepth(1);g.colorMask(true,true,true,true);g.depthMask(true);g.clear(g.COLOR_BUFFER_BIT|g.DEPTH_BUFFER_BIT);g.enable(g.DEPTH_TEST);
  const uni=o=>{g.useProgram(o.p);g.uniform2f(o.u('R'),cw,ch);g.uniform1f(o.u('W'),w);g.uniform1f(o.u('Y'),-.36+.17*Math.sin(f*.11));g.uniform1f(o.u('Z'),-.2+.09*Math.sin(f*.17+1));g.uniform3f(o.u('O'),Math.sin(f*.09)*cw*.015-kk*.3,ch*(empty?-.07:.03)+Math.sin(f*.21)*ch*.02,0);g.uniform1f(o.u('K'),kk)};
  const attr=(o,st,four)=>{[[0,3,0],[1,3,12],[2,2,24],[3,2,32]].forEach(([i,n,off])=>{if(i<3||four){g.enableVertexAttribArray(i);g.vertexAttribPointer(i,n,g.FLOAT,false,st,off)}else g.disableVertexAttribArray(i)})};
  uni(solid);g.bindBuffer(g.ARRAY_BUFFER,bV);g.bindBuffer(g.ELEMENT_ARRAY_BUFFER,bI);attr(solid,32);g.colorMask(false,false,false,false);g.disable(g.BLEND);g.drawElements(g.TRIANGLES,I.length,g.UNSIGNED_SHORT,0);
  uni(pts);J=J.filter(j=>now-j.t<3200);const a=new Float32Array(16);J.slice(-4).forEach((j,i)=>a.set([j.x-cw/2,ch/2-j.y,(now-j.t)/1000,j.s],i*4));g.uniform4fv(pts.u('J'),a);g.uniform1f(pts.u('Q'),1);g.uniform1f(pts.u('A'),empty?0:Math.min((document.getElementById('box')?.offsetWidth||720)/2,cw/2));g.uniform1f(pts.u('D'),dpr*Math.max(1.15,Math.min(1.7,kk/62)));g.uniform1f(pts.u('F'),f);
  g.uniform1f(pts.u('C'),C);
  g.bindBuffer(g.ARRAY_BUFFER,bP);attr(pts,40,1);g.colorMask(true,true,true,true);g.depthMask(false);g.enable(g.BLEND);g.blendFunc(g.ONE,g.ONE_MINUS_SRC_ALPHA);g.drawArrays(g.POINTS,0,Math.floor(NP*part));g.drawArrays(g.POINTS,NP,ND);
 }
 return {frame,reset(){last=0},clear(){J=[]},push(x,y,s,late=0){J.push({x,y,s,t:performance.now()+late})}};
}
})(typeof window === 'undefined' ? globalThis : window);
