'use strict';
const topo = (() => {
  const area=$('area'), save=$('saveMap'), remove=$('removeMap'), info=$('message');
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
          for(const z of [8,10,11,12]){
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
  const features=k=>k.startsWith('11/');
  function update(){
    let maps=0,terrain=0,details=0;
    for(const k of plan){
      if(features(k)){maps++;if(saved.has(k))details++}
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

  // Store only the geometry and labels needed for the map.
  async function osm(x,y,signal){
    const side=size(11), north=world()/2-y*side, west=x*side-world()/2;
    const box=[latitude(north-side),west/radius()/rad,latitude(north),(west+side)/radius()/rad].map(v=>v.toFixed(7)).join(',');
    const query='[out:json][timeout:40][bbox:'+box+'];('+
      'way[highway~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|track|bridleway|path|footway|cycleway|steps)$"];'+
      'way[waterway~"^(river|stream|creek|canal)$"];way[natural=water];'+
      'node[place][name];node[natural~"^(peak|saddle|spring)$"][name];node[tourism~"^(alpine_hut|wilderness_hut|camp_site)$"][name];);out body geom('+box+');';
    let data;
    for(let attempt=0;attempt<3;attempt++){
      if(attempt)await new Promise(resolve=>setTimeout(resolve,1500*attempt));
      if(signal.aborted)throw Error('Paused');
      const request=new AbortController(), cancel=()=>request.abort();
      signal.addEventListener('abort',cancel);
      const timer=setTimeout(cancel,30000);
      try{
        const r=await fetch('https://overpass.private.coffee/api/interpreter',{method:'POST',body:new URLSearchParams({data:query}),signal:request.signal,referrerPolicy:'origin'});
        if(!r.ok)throw Error('Features HTTP '+r.status);
        data=await r.json();
        if(data.remark||!Array.isArray(data.elements))throw Error('Incomplete feature data');
        break;
      }catch(e){
        if(signal.aborted||attempt===2||String(e).includes('429'))throw e;
      }finally{clearTimeout(timer);signal.removeEventListener('abort',cancel)}
    }
    const items=data.elements.map(e=>{
      const t=e.tags||{};
      return [e.type==='node'?'label':t.highway||(t.waterway?'river':'lake'),t.name||'',
        (e.geometry||[e]).map(p=>p?[p.lat,p.lon]:null)];
    });
    return new Response(JSON.stringify(items),{headers:{'Content-Type':'application/json'}});
  }
  async function decode(blob){
    const img=new Image(), url=URL.createObjectURL(blob);
    try{
      img.src=url;await img.decode();
      if(img.naturalWidth!==256||img.naturalHeight!==256)throw Error('Unexpected terrain image');
      return img;
    }finally{URL.revokeObjectURL(url)}
  }
  async function download(k){
    const [z,x,y]=k.split('/').map(Number);
    const abort=new AbortController(), timer=setTimeout(()=>abort.abort(),z===11?98000:20000);
    const cancel=()=>abort.abort();
    controller.signal.addEventListener('abort',cancel);
    try{
      let response;
      if(z===11)response=await osm(x,y,abort.signal);
      else{
        const r=await fetch('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/'+k+'.png',{signal:abort.signal,referrerPolicy:'no-referrer'});
        if(!r.ok)throw Error('Terrain HTTP '+r.status);
        const blob=await r.blob();await decode(blob);response=new Response(blob);
      }
      await cache.put(prefix+k,response);
      saved.add(k);update();
    }finally{clearTimeout(timer);controller.signal.removeEventListener('abort',cancel)}
  }
  save.onclick=async()=>{
    if(running){controller.abort();return}
    running=true;controller=new AbortController();update();
    navigator.storage?.persist?.().catch(()=>{});
    info.textContent='Downloading maps. Keep this screen open.';
    let error='';
    async function worker(queue,delay){
      let failures=0;
      while(queue.length&&!controller.signal.aborted){
        const k=queue.shift();
        try{await download(k);failures=0}
        catch(e){
          if(controller.signal.aborted)return;
          error=e.name==='QuotaExceededError'?'Storage full':(features(k)?'Features':'Terrain')+' unavailable';
          if(e.name==='QuotaExceededError'||++failures>=3||String(e).includes('429'))return;
        }
        if(delay&&queue.length)await new Promise(resolve=>setTimeout(resolve,delay));
      }
    }
    const missing=plan.filter(k=>!saved.has(k)), tiles=missing.filter(k=>!features(k)).sort((a,b)=>parseInt(a)-parseInt(b));
    await Promise.all([worker(tiles,0),worker(tiles,0),worker(missing.filter(features),1200)]);
    running=false;update();redraw();
    info.textContent=plan.every(k=>saved.has(k))?'Download complete. Reopen in aeroplane mode to check.':
      (controller.signal.aborted?'Paused':error)+'. Saved progress retained. Resume when ready.';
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
      const tile=z===11?await r.json():await relief(await r.blob(),z,y);
      if(id!==generation)return;
      loaded.set(k,tile);
      if(loaded.size>48){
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
    const names=[], contours=[], occupied=new Set();
    function layer(level){
      const side=size(level), width=side*scale;
      if(width<Math.min(145,w/6))return 'Zoom in';
      const x0=Math.floor((world()/2+center[0]-w/2/scale)/side);
      const y0=Math.floor((world()/2-center[1]-h/2/scale)/side);
      let total=0,shown=0,waiting=false;
      for(let x=x0;x<=x0+Math.ceil(w/width);x++)for(let y=y0;y<=y0+Math.ceil(h/width);y++){
        const [u,v]=screen([side*x-world()/2,world()/2-side*y]);
        if(u>=w||v>=h)continue;
        total++;
        const k=keyOf(level,x,y), tile=loaded.get(k);
        if(!tile){if(saved.has(k)){request(k);waiting=true}continue}
        loaded.delete(k);loaded.set(k,tile);shown++;
        if(level!==11){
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
    const terrain=layer(z), detail=z===12?layer(11):'Zoom in';
    g.save();g.textAlign='center';g.lineWidth=3;g.strokeStyle='#fffef4';
    const seen=new Set();
    for(const [x,y,name,priority,water] of names.sort((a,b)=>a[3]-b[3]).concat(contours)){
      if(y<24||y>h-28||x<20||x>w-20||seen.has(name)&&priority!==undefined)continue;
      const cell=Math.floor(x/95)+','+Math.floor(y/42);
      if(occupied.has(cell)||priority===undefined&&seen.has(name))continue;
      occupied.add(cell);seen.add(name);
      g.font=priority===0?'bold 12px system-ui':'11px system-ui';
      g.fillStyle=water?'#13587e':priority===undefined?'#795738':'#344238';
      g.strokeText(name,x,y,110);g.fillText(name,x,y,110);
    }
    g.restore();
    status.textContent='Terrain: '+terrain+' · Features: '+detail+(terrain==='Saved'||terrain==='Partial'?' · '+({8:500,10:100,12:20})[z]+' m contours':'');
  }
  return {reset,paint};
})();
