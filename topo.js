'use strict';
const topo = (() => {
  const area=$('area'), save=$('saveMap'), remove=$('removeMap'), info=$('message');
  if(typeof featureReader!=='function'||typeof MapCodec==='undefined'){
    info.textContent='Map files missing. Reopen online to finish updating.';
    throw Error('Missing map libraries');
  }
  area.closest('section').querySelector('h2').textContent='Offline maps · v4';
  const store='alps-topography-1', prefix=new URL('./offline-tiles/',location.href).href;
  const saved=new Set(), loaded=new Map(), pending=new Set();
  const world=()=>2*Math.PI*radius(), size=z=>world()/2**z;
  const latitude=y=>Math.atan(Math.sinh(y/radius()))/rad;
  const keyOf=(z,x,y)=>[z,x,y].join('/');
  const selected=()=>area.value==='all'?sections:[sections[Number(area.value)]].filter(Boolean);
  let cache, plan=[], running=false, controller, frame, generation=0;
  function redraw(){
    if(!frame) frame=requestAnimationFrame(()=>{frame=0;drawMap()});
  }

  // Cover every segment, including long straight spans between sparse GPX points.
  function corridor(){
    const keys=new Set();
    for(const section of selected()) for(const part of section.parts){
      let prev=project(part[0]);
      for(const point of part){
        const next=project(point), dx=next[0]-prev[0], dy=next[1]-prev[1];
        const steps=Math.max(1,Math.ceil(Math.hypot(dx,dy)/500));
        const pad=2000/Math.min(ground(prev[1]),ground(next[1]))+251;
        for(let i=0;i<=steps;i++){
          const u=world()/2+prev[0]+dx*i/steps, v=world()/2-prev[1]-dy*i/steps;
          for(const z of [8,10,12,14]){
            const side=size(z);
            for(let x=Math.floor((u-pad)/side);x<=Math.floor((u+pad)/side);x++)
              for(let y=Math.floor((v-pad)/side);y<=Math.floor((v+pad)/side);y++)
                keys.add(keyOf(z,x,y));
          }
        }
        prev=next;
      }
    }
    return [...keys];
  }
  const features=k=>k.startsWith('14/');
  function legacy(k){
    const [,x,y]=k.split('/').map(Number);
    return keyOf(11,x>>3,y>>3);
  }
  const ready=k=>saved.has(k)||(features(k)&&saved.has(legacy(k)));
  function update(){
    let maps=0,terrain=0,details=0;
    for(const k of plan){
      if(features(k)){maps++;if(ready(k))details++}
      else if(saved.has(k))terrain++;
    }
    const done=terrain+details;
    $('count').textContent=plan.length?
      (done===plan.length?'Saved offline · ':'')+'Terrain '+terrain+'/'+(plan.length-maps)+' · Features '+details+'/'+maps:
      'Import a GPX to select a map area.';
    $('meter').max=plan.length||1;
    $('meter').value=done;
    save.disabled=!cache||!plan.length||(!running&&done===plan.length);
    save.textContent=running?'Pause':done===plan.length&&done?'Downloaded':done?'Resume download':'Download maps';
    remove.disabled=running||!saved.size;
    $('preview').disabled=!plan.length;
    for(const id of ['file','clear','area']) $(id).disabled=running;
  }
  function reset(){
    area.replaceChildren(new Option('Full route','all'));
    sections.forEach((s,i)=>area.add(new Option(s.name,String(i))));
    $('coverage').textContent='';
    area.onchange();
  }
  area.onchange=()=>{plan=corridor();info.textContent='';update()};
  $('preview').onclick=()=>{
    follow=false;
    const parts=selected().flatMap(s=>s.parts);
    const part=parts[Math.floor(parts.length/2)];
    center=project(part[Math.floor(part.length/2)]);
    scale=.16;drawMap();$('map').scrollIntoView({block:'center'});
  };
  async function open(){
    cache=await caches.open(store);
    saved.clear();
    for(const req of await cache.keys()) if(req.url.startsWith(prefix)) saved.add(req.url.slice(prefix.length));
    update();redraw();
  }
  Promise.resolve().then(open).catch(()=>{info.textContent='Map storage unavailable. Check browser settings.'});
  remove.onclick=async()=>{
    if(!confirm('Delete all offline maps on this device? Your route will be kept.'))return;
    generation++;loaded.clear();saved.clear();cache=null;update();redraw();
    await caches.delete(store);await open();info.textContent='Maps deleted.';
  };

  async function decode(blob){
    const img=new Image(), url=URL.createObjectURL(blob);
    try{
      img.src=url;await img.decode();
      if(img.naturalWidth!==256||img.naturalHeight!==256)throw Error('Unexpected terrain image');
      return img;
    }finally{URL.revokeObjectURL(url)}
  }
  async function storeTile(k,response){
    await cache.put(prefix+k,response);
    saved.add(k);update();
  }
  async function terrain(k,signal){
    const ac=new AbortController(), cancel=()=>ac.abort();
    signal.addEventListener('abort',cancel);
    const timer=setTimeout(cancel,20000);
    try{
      const r=await fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/'+k+'.png',{signal:ac.signal,referrerPolicy:'no-referrer'});
      if(!r.ok)throw Error('Terrain HTTP '+r.status);
      const blob=await r.blob();await decode(blob);await storeTile(k,new Response(blob));
    }finally{clearTimeout(timer);signal.removeEventListener('abort',cancel)}
  }
  save.onclick=async()=>{
    if(running){controller.abort();return}
    running=true;controller=new AbortController();update();
    const signal=controller.signal;
    navigator.storage?.persist?.().catch(()=>{});
    let issue='',failure='',retrying=false,stage='Reading the feature index',last=Date.now();
    function progress(){
      const remaining=plan.filter(k=>!ready(k)).length;
      const seconds=Math.floor((Date.now()-last)/1000);
      info.textContent=(retrying?'Retrying missing areas':stage)+' · '+remaining+' left'+(seconds>=5?' · Waiting '+seconds+' s':'')+'. Keep this screen open.';
    }
    progress();
    const timer=setInterval(progress,1000);
    function problem(e){
      if(signal.aborted)return;
      issue=e.name==='AbortError'?'Request timed out':String(e.message||e).slice(0,100);
      if(e.name==='QuotaExceededError')failure='Storage full';
      else if(!navigator.onLine)failure='Offline';
      else if(String(e).includes('429'))failure='Server is busy. Try later';
      else if(String(e).includes('archive updated'))failure='Map archive updated';
      if(failure)controller.abort();
    }
    async function workers(jobs,n){
      async function run(){
        while(jobs.length&&!signal.aborted){
          const task=jobs.shift();
          try{await task(storeTile);last=Date.now()}
          catch(e){problem(e)}
        }
      }
      await Promise.all(Array.from({length:n},run));
    }
    try{
      for(let pass=0;pass<2&&!signal.aborted;pass++){
        const missing=plan.filter(k=>!ready(k));
        if(!missing.length)break;
        retrying=pass===1;
        const detail=missing.filter(features);
        const base=missing.filter(k=>!features(k)).map(k=>()=>terrain(k,signal));
        async function fetchFeatures(){
          if(!detail.length){stage='Saving terrain';return}
          try{
            const jobs=await featureReader(signal)(detail);
            stage='Saving maps';progress();
            await workers(jobs,3);
          }catch(e){problem(e)}
        }
        await Promise.all([workers(base,2),fetchFeatures()]);
      }
    }finally{
      clearInterval(timer);running=false;update();redraw();
      info.textContent=plan.every(ready)?'Download complete. Reopen in aeroplane mode to check.':
        (failure||(signal.aborted?'Paused':'Some areas are missing. '+issue))+'. Progress saved. Resume to download only missing areas.';
    }
  };

  // Terrarium RGB metres. Bilinear sampling keeps contours smooth when zoomed in.
  async function relief(blob,z,y){
    const img=await decode(blob), c=document.createElement('canvas');
    const n=z===12?768:256;
    c.width=c.height=n;
    const g=c.getContext('2d',{willReadFrequently:true});
    g.drawImage(img,0,0);
    const pixels=g.getImageData(0,0,256,256).data, heights=new Float32Array(65536);
    for(let i=0;i<65536;i++)heights[i]=pixels[4*i]*256+pixels[4*i+1]+pixels[4*i+2]/256-32768;
    const output=g.createImageData(n,n), row=new Float32Array(n), labels=[];
    const spacing=size(z)*ground(world()/2-(y+.5)*size(z))/256;
    const interval=z===12?20:z===10?100:500;
    for(let j=0;j<n;j++){
      const v=Math.max(0,Math.min(254.999,(j+.5)*256/n-.5)), b=Math.floor(v), fy=v-b;
      let left;
      for(let i=0;i<n;i++){
        const u=Math.max(0,Math.min(254.999,(i+.5)*256/n-.5)),a=Math.floor(u),fx=u-a;
        const p=b*256+a,h=heights[p],r=heights[p+1],s=heights[p+256],t=heights[p+257];
        const dx=(r-h)*(1-fy)+(t-s)*fy,dy=(s-h)*(1-fx)+(t-r)*fx;
        const value=h+(s-h)*fy+dx*fx;
        const shade=Math.max(-65,Math.min(22,42*(dx+dy)/spacing));
        const band=Math.floor(value/interval), west=i?Math.floor(left/interval):band,north=j?Math.floor(row[i]/interval):band;
        const line=west!==band||north!==band;
        const level=Math.max(band,west,north)*interval, major=level%(5*interval)===0;
        const tint=Math.min(1,Math.max(0,value/2000)), k=4*(j*n+i);
        const ink=line?(major?1:.52):0;
        output.data[k]=218+27*tint+shade-86*ink;
        output.data[k+1]=234-11*tint+shade-130*ink;
        output.data[k+2]=209-24*tint+shade-139*ink;
        output.data[k+3]=255;
        if(line&&major&&(i%54===0||j%54===0))labels.push([i/n,j/n,level]);
        left=row[i]=value;
      }
    }
    g.putImageData(output,0,0);
    return {c,labels};
  }
  function request(k){
    if(!saved.has(k)||pending.has(k)||!cache)return;
    const id=generation;
    pending.add(k);
    cache.match(prefix+k).then(async r=>{
      if(!r)throw Error('Missing tile');
      const [z,,y]=k.split('/').map(Number);
      const tile=(z===11||z===14)?await r.json():await relief(await r.blob(),z,y);
      if(id!==generation)return;
      loaded.set(k,tile);
      if(loaded.size>72){
        const oldest=loaded.keys().next().value, old=loaded.get(oldest);
        if(old.c)old.c.width=old.c.height=0;
        loaded.delete(oldest);
      }
    }).catch(()=>{
      if(id===generation){saved.delete(k);update();info.textContent='Map data missing. Resume to repair.'}
    }).finally(()=>{pending.delete(k);redraw()});
  }
  function paint(g,w,h,screen){
    const status=$('coverage');
    if(!saved.size){status.textContent='Route only · Download offline maps below.';return}
    const z=scale*size(12)>=165?12:scale*size(10)>=150?10:8;
    const names=[], contours=[], occupied=[];
    function layer(level){
      const side=size(level), width=side*scale;
      if(width<(level===14?Math.max(w/6,h/5):Math.min(145,w/6)))return 'Zoom in';
      const x0=Math.floor((world()/2+center[0]-w/2/scale)/side);
      const y0=Math.floor((world()/2-center[1]-h/2/scale)/side);
      let total=0,shown=0,waiting=false;
      for(let x=x0;x<=x0+Math.ceil(w/width);x++)for(let y=y0;y<=y0+Math.ceil(h/width);y++){
        const [u,v]=screen([side*x-world()/2,world()/2-side*y]);
        if(u>=w||v>=h)continue;
        total++;
        let k=keyOf(level,x,y);
        if(level===14&&saved.has(legacy(k)))k=legacy(k);
        const tile=loaded.get(k);
        if(!tile){if(saved.has(k)){request(k);waiting=true}continue}
        loaded.delete(k);loaded.set(k,tile);shown++;
        if(level!==14){
          g.drawImage(tile.c,u,v,width+.5,width+.5);
          if(width>550)for(const [a,b,m] of tile.labels)contours.push([u+a*width,v+b*width,m+' m']);
          continue;
        }
        g.save();g.beginPath();g.rect(u,v,width,width);g.clip();
        for(const [kind,name,points] of tile){
          const path=['path','track','steps','footway','bridleway','cycleway'].includes(kind);
          const water=kind==='river'||kind==='lake';
          if(scale<.055&&(path||kind==='residential'))continue;
          g.beginPath();let start=true,label=null;
          for(const p of points){
            if(!p){start=true;continue}
            const [px,py]=screen(project(p));
            if(!label&&px>0&&px<w&&py>0&&py<h&&px>=u&&px<u+width&&py>=v&&py<v+width)label=[px,py,name];
            if(start)g.moveTo(px,py);else g.lineTo(px,py);
            start=false;
          }
          if(label&&name&&(kind==='label'||scale>.10))names.push([...label,kind==='label'?0:1,water]);
          if(kind==='label')continue;
          g.strokeStyle=water?'#2786b5':path?'#463729':'#8d7252';
          g.lineWidth=path?1.25:water?1.45:2;
          g.setLineDash(path?[4,3]:[]);g.stroke();
          if(kind==='lake'&&points.every(Boolean)&&points.length>2&&
             points[0][0]===points.at(-1)[0]&&points[0][1]===points.at(-1)[1]){
            g.fillStyle='#a1d4ed';g.fill();
          }
        }
        g.restore();
      }
      return waiting?'Loading':shown===total?'Saved':shown?'Partial':'Missing';
    }
    const terrain=layer(z), detail=z===12?layer(14):'Zoom in';
    g.save();g.textAlign='center';g.lineWidth=3;g.strokeStyle='#fffef4';
    const seen=new Set();
    for(const [anchor,y,name,priority,water] of names.sort((a,b)=>a[3]-b[3]).concat(contours)){
      if(y<24||y>h-28||anchor<0||anchor>w||seen.has(name))continue;
      g.font=priority===0?'bold 12px system-ui':'11px system-ui';
      const half=Math.min(55,g.measureText(name).width/2);
      const x=Math.max(half+4,Math.min(w-half-4,anchor));
      if(occupied.some(([a,b,d])=>Math.abs(y-b)<20&&Math.abs(x-a)<half+d+6))continue;
      occupied.push([x,y,half]);seen.add(name);
      g.fillStyle=water?'#13587e':priority===undefined?'#795738':'#344238';
      g.strokeText(name,x,y,110);g.fillText(name,x,y,110);
    }
    g.restore();
    status.textContent='Terrain: '+terrain+' · Features: '+detail+(terrain==='Saved'||terrain==='Partial'?' · '+({8:500,10:100,12:20})[z]+' m contours':'');
  }
  return {reset,paint};
})();
