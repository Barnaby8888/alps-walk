// VersaTiles v02 archive. Fetch only the index and the route's zoom-14 map records.
'use strict';
function featureReader(signal){
  const source='https://download.versatiles.org/osm-vector/osm-vector.versatiles';
  const {decode,VectorTile,PbfReader}=MapCodec;
  const view=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
  const u64=(v,p)=>Number(v.getBigUint64(p));
  let version,blocks;
  async function range(start,length){
    if(signal.aborted)throw Error('Paused');
    const ac=new AbortController(), stop=()=>ac.abort();
    signal.addEventListener('abort',stop);
    const timer=setTimeout(stop,18000);
    try{
      const end=start+length-1;
      const r=await fetch(source,{headers:{Range:'bytes='+start+'-'+end},signal:ac.signal,cache:'no-store',referrerPolicy:'no-referrer'});
      if(r.status!==206||!r.headers.get('Content-Range')?.startsWith('bytes '+start+'-'+end+'/')){
        stop();throw Error('Map archive HTTP '+r.status);
      }
      const tag=r.headers.get('ETag');
      if(version&&tag!==version)throw Error('Map archive updated. Resume download.');
      version=tag;
      const bytes=new Uint8Array(await r.arrayBuffer());
      if(bytes.length!==length)throw Error('Short map response');
      return bytes;
    }finally{clearTimeout(timer);signal.removeEventListener('abort',stop)}
  }
  async function index(){
    const h=view(await range(0,66));
    if(new TextDecoder().decode(new Uint8Array(h.buffer,0,14))!=='versatiles_v02'||h.getUint8(14)!==32||h.getUint8(15)!==2||h.getUint8(17)<14)throw Error('Unexpected map format');
    const data=view(decode(await range(u64(h,50),u64(h,58))));
    const map=new Map();
    for(let i=0;i<data.byteLength;i+=33){
      if(data.getUint8(i)!==14)continue;
      const base=u64(data,i+13);
      map.set(data.getUint32(i+1)+'/'+data.getUint32(i+5),{
        x:data.getUint8(i+9),y:data.getUint8(i+10),maxX:data.getUint8(i+11),maxY:data.getUint8(i+12),
        base,start:base+u64(data,i+21),length:data.getUint32(i+29)
      });
    }
    if(!map.size)throw Error('Missing map index');
    return map;
  }
  async function locate(k){
    const [,x,y]=k.split('/').map(Number);
    const b=blocks.get((x>>8)+'/'+(y>>8));
    if(!b||x%256<b.x||x%256>b.maxX||y%256<b.y||y%256>b.maxY)throw Error('Outside map archive');
    if(!b.table)b.table=view(decode(await range(b.start,b.length)));
    const p=12*((y%256-b.y)*(b.maxX-b.x+1)+x%256-b.x);
    const start=b.base+u64(b.table,p);
    return {k,x,y,start,end:start+b.table.getUint32(p+8)};
  }
  function unpack(bytes,x,y){
    const items=[];
    if(!bytes.length)return items;
    const {layers}=new VectorTile(new PbfReader(decode(bytes)));
    for(const id of ['water_polygons','water_lines','water_lines_labels','streets','street_labels','places','mountain_peaks','pois']){
      const layer=layers[id];
      if(!layer)continue;
      for(let i=0;i<layer.length;i++){
        const f=layer.feature(i),p=f.properties,name=p.name||p.name_en||'';
        const label=f.type===1||id.endsWith('_labels');
        if(label&&!name)continue;
        if(id==='pois'&&!['alpine_hut','wilderness_hut','camp_site','picnic_site'].includes(p.tourism)&&!['shelter','drinking_water'].includes(p.amenity)&&p.natural!=='spring')continue;
        const kind=label?'label':id==='water_polygons'?'lake':id==='water_lines'?'river':p.kind||'road';
        for(const line of f.loadGeometry()){
          const points=line.map(pt=>{
            const u=(x+pt.x/f.extent)/16384,v=(y+pt.y/f.extent)/16384;
            return [Math.atan(Math.sinh(Math.PI*(1-2*v)))*180/Math.PI,u*360-180];
          });
          items.push([kind,name,points]);
        }
      }
    }
    return items;
  }
  return async function groups(keys){
    if(!blocks)blocks=await index();
    const entries=[];
    for(const key of keys)entries.push(await locate(key));
    const jobs=[];
    for(const entry of entries.sort((a,b)=>a.start-b.start)){
      const last=jobs.at(-1);
      if(!last||entry.start-last.end>8192||entry.end-last.start>384000)
        jobs.push({start:entry.start,end:entry.end,entries:[entry]});
      else{last.end=Math.max(last.end,entry.end);last.entries.push(entry)}
    }
    return jobs.map(({start,end,entries})=>async emit=>{
      const data=end===start?new Uint8Array():await range(start,end-start);
      for(const t of entries){
        if(signal.aborted)return;
        const items=unpack(data.subarray(t.start-start,t.end-start),t.x,t.y);
        await emit(t.k,new Response(JSON.stringify(items),{headers:{'Content-Type':'application/json'}}));
      }
    });
  };
}
