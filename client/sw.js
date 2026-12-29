// Cache only public shell; no private data, sessions, attachments or API responses.
const CACHE='maia-work-shell-v1';const SHELL=['/','/style.css','/app.js','/manifest.webmanifest','/icon.png','/icon-192.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL))));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('maia-work-shell-')&&k!==CACHE).map(k=>caches.delete(k))))));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==self.location.origin||!SHELL.includes(u.pathname))return;e.respondWith(fetch(e.request).catch(()=>caches.match(u.pathname)))});
