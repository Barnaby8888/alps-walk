const CACHE='alps-walk-v4';
const root=new URL('./',self.location.href);
const url=path=>new URL(path,root).href;
const page=url('index.html?v=4');
const files=['index.html?v=4','manifest.webmanifest','icon.svg','topo.js?v=4','codec.js?v=4','vectors.js?v=4'].map(url);

self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  await cache.addAll(files.map(path=>new Request(path,{cache:'reload'})));
  const html=await (await cache.match(page)).text();
  if(!html.includes('topo.js?v=4'))throw Error('Waiting for matching app page');
  await self.skipWaiting();
})()));

// Older windows have no version listener. Reload them once after the new
// shell is fully available. Leave the route and offline tiles untouched.
async function refreshOldWindow(client){
  const channel=new MessageChannel();
  const version=await new Promise(resolve=>{
    const timer=setTimeout(()=>resolve(0),1500);
    channel.port1.onmessage=e=>{clearTimeout(timer);resolve(e.data)};
    client.postMessage('alps-version',[channel.port2]);
  });
  channel.port1.close();
  if(!version&&client.visibilityState==='visible')client.navigate(url('?v=4')).catch(()=>{});
}
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  await self.clients.claim();
  const windows=await self.clients.matchAll({type:'window'});
  await Promise.allSettled(windows.filter(c=>c.url.startsWith(root.href)).map(refreshOldWindow));
  for(const key of await caches.keys())if(/^alps-walk-v[123]$/.test(key))await caches.delete(key);
})()));

self.addEventListener('fetch',event=>{
  const r=event.request;
  if(r.method!=='GET'||!r.url.startsWith(root.href))return;
  const key=r.mode==='navigate'?page:r.url;
  if(!files.includes(key))return;
  event.respondWith(caches.open(CACHE).then(async c=>(await c.match(key))||fetch(r)));
});
