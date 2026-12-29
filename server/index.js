import {createServer} from 'node:http';
import {readFileSync,mkdirSync,writeFileSync,unlinkSync,statSync,createReadStream} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {WebSocketServer,WebSocket} from 'ws';
import {openDb,transaction} from './db.js';
import {id,token,hash,address,activateCode} from './identity.js';
import {inspectMagicBytes} from './media.js';
import {meetInvite,remoteInvite,askMaia} from './integrations.js';
const root=fileURLToPath(new URL('../client/',import.meta.url));
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const str=(s,max=200)=>typeof s==='string'&&s.trim().length&&s.length<=max?s.trim():fail(400,'Campo inválido');
const raw=async(req,max)=>{let n=0,b=[];for await(const c of req){n+=c.length;if(n>max)fail(413,'Conteúdo muito grande');b.push(c)}return Buffer.concat(b)};
const json=async req=>{if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))fail(415,'JSON obrigatório');try{return JSON.parse((await raw(req,65536)).toString())}catch(e){if(e.status)throw e;fail(400,'JSON inválido')}};
const cookie=req=>String(req.headers.cookie||'').match(/(?:^|;\s*)maia_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
export function createApp(env=process.env){
 const db=openDb(env.DB_PATH||'data/work.sqlite'), files=resolve(env.FILES_PATH||'data/files');mkdirSync(files,{recursive:true,mode:0o700});
 const origin=new URL(env.PUBLIC_ORIGIN||'http://127.0.0.1:3085').origin;
 if(!origin.startsWith('https://')&&!(env.DEV_HTTP==='1'&&['127.0.0.1','localhost'].includes(new URL(origin).hostname)))throw Error('HTTPS required (DEV_HTTP=1 for loopback only)');
 const secure=origin.startsWith('https://')?'; Secure':'';
 const peers=new Map(), limits=new Map(), aiBusy=new Set();
 const get=(q,...a)=>db.prepare(q).get(...a), all=(q,...a)=>db.prepare(q).all(...a), run=(q,...a)=>db.prepare(q).run(...a);
 const auth=req=>{const t=cookie(req);return t&&get('SELECT u.*,d.id AS device_id FROM devices d JOIN users u ON u.id=d.user_id WHERE d.hash=? AND d.revoked IS NULL AND d.expires>? AND u.active=1',hash(t),Date.now())};
 const must=req=>auth(req)||fail(401,'Ative o dispositivo');
 const admin=u=>{if(u.role!=='admin')fail(403,'Administrador necessário')};
 const member=(u,c)=>get('SELECT c.* FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.id=? AND c.org_id=? AND m.user_id=?',c,u.org_id,u.id)||fail(404,'Conversa não encontrada');
 const audit=(u,event,target)=>run('INSERT INTO audit(org_id,actor_id,event,target,created) VALUES(?,?,?,?,?)',u.org_id,u.id,event,target,Date.now());
 const members=c=>all('SELECT user_id FROM members WHERE conversation_id=?',c).map(x=>x.user_id);
 const broadcast=(uids,event)=>{for(const [ws,p] of peers){if(uids.includes(p.user.id)&&auth(p.req)&&ws.readyState===WebSocket.OPEN){if(ws.bufferedAmount>1024*1024)ws.terminate();else ws.send(JSON.stringify(event))}}};
 const change=c=>broadcast(members(c),{type:'changed',conversation:c});
 const limit=(key,max)=>{let now=Date.now(),l=limits.get(key);if(!l||l.until<now)limits.set(key,l={n:0,until:now+60000});if(++l.n>max)fail(429,'Tente novamente em instantes')};
 const rateTimer=setInterval(()=>{for(const [k,v] of limits)if(v.until<Date.now())limits.delete(k);for(const [ws,p] of peers){if(!auth(p.req)||!p.alive)ws.terminate();else{p.alive=false;ws.ping()}}},30000);rateTimer.unref();
 const message=(u,c,body,client,attachment)=>transaction(db,()=>{
  const previous=get('SELECT * FROM messages WHERE sender_id=? AND client_id=?',u.id,client);
  if(previous){if(previous.conversation_id!==c)fail(409,'Identificador repetido');return previous}
  const mid=id();run('INSERT INTO messages(id,conversation_id,sender_id,client_id,body,created) VALUES(?,?,?,?,?,?)',mid,c,u.id,client,body,Date.now());
  if(attachment)run('INSERT INTO attachments VALUES(?,?,?,?,?)',attachment.id,mid,attachment.name,attachment.size,attachment.mime);
  return get('SELECT * FROM messages WHERE id=?',mid);
 });
 const wss=new WebSocketServer({noServer:true,maxPayload:1024,perMessageDeflate:false});
 const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  const out=(data,status=200)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data))};
  try{
   const url=new URL(req.url,origin),p=url.pathname,m=req.method;
   if(m==='GET'&&p==='/api/health')return out({status:'ok'});
   if(!p.startsWith('/api/')){
    if(m!=='GET')fail(405,'Método inválido');
    const map={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css'],'/manifest.webmanifest':['manifest.webmanifest','application/manifest+json'],'/sw.js':['sw.js','text/javascript'],'/icon.png':['icon.png','image/png'],'/icon-192.png':['icon-192.png','image/png']};
    if(!map[p])fail(404,'Não encontrado');res.writeHead(200,{'Content-Type':map[p][1]});return res.end(readFileSync(join(root,map[p][0])));
   }
   if(!['GET','HEAD'].includes(m)&&req.headers.origin!==origin)fail(403,'Origem inválida');
   if(m==='POST'&&p==='/api/activate'){
    limit('activate:'+req.socket.remoteAddress,30);
    const b=await json(req),code=str(b.code,80),label=str(b.label||'Navegador',80);
    const result=transaction(db,()=>{
      const a=get('SELECT a.*,u.active FROM activations a JOIN users u ON u.id=a.user_id WHERE hash=? AND expires>?',hash(code),Date.now());if(!a||!a.active)fail(401,'Código inválido ou expirado');
      run('DELETE FROM activations WHERE hash=?',hash(code));const t=token();run('INSERT INTO devices(id,user_id,label,hash,created,expires) VALUES(?,?,?,?,?,?)',id(),a.user_id,label,hash(t),Date.now(),Date.now()+30*86400000);return t;
    });res.setHeader('Set-Cookie','maia_session='+result+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000'+secure);return out({ok:true});
   }
   const u=must(req);limit('user:'+u.id,180);
   if(m==='GET'&&p==='/api/me')return out({id:u.id,name:u.name,address:u.address,role:u.role,department:u.department,organization:get('SELECT name FROM organizations WHERE id=?',u.org_id).name,integrations:{meet:!!env.MEET_URL,remote:!!env.REMOTE_URL,chat:!!(env.CHAT_URL&&env.CHAT_TOKEN&&env.CHAT_MODEL),rag:false}});
   if(m==='POST'&&p==='/api/logout'){run('UPDATE devices SET revoked=? WHERE id=?',Date.now(),u.device_id);for(const [ws,q] of peers)if(q.user.device_id===u.device_id)ws.close(1008);res.setHeader('Set-Cookie','maia_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'+secure);return out({ok:true})}
   if(m==='GET'&&p==='/api/contacts')return out(all('SELECT id,name,address,department FROM users WHERE org_id=? AND active=1 ORDER BY name',u.org_id).map(x=>({...x,online:[...peers.values()].some(q=>q.user.id===x.id&&auth(q.req))})));
   if(m==='GET'&&p==='/api/devices')return out(all('SELECT id,label,created,expires,revoked FROM devices WHERE user_id=? ORDER BY created DESC',u.id).map(x=>({...x,current:x.id===u.device_id})));
   if(m==='POST'&&p==='/api/devices/revoke'){const b=await json(req);run('UPDATE devices SET revoked=? WHERE id=? AND user_id=?',Date.now(),str(b.id),u.id);for(const [ws,q] of peers)if(q.user.device_id===b.id&&q.user.id===u.id)ws.close(1008);return out({ok:true})}
   if(m==='GET'&&p==='/api/admin/users'){admin(u);return out(all('SELECT id,name,email,phone,department,address,active,role FROM users WHERE org_id=? ORDER BY name',u.org_id))}
   if(m==='POST'&&p==='/api/admin/users'){admin(u);const b=await json(req),name=str(b.name),email=str(b.email).toLowerCase();if(!/^[^ @]+@[^ @]+\.[^ @]+$/.test(email))fail(400,'E-mail inválido');if(get('SELECT 1 FROM users WHERE org_id=? AND email=?',u.org_id,email))fail(409,'E-mail já cadastrado');const uid=id();const code=transaction(db,()=>{run('INSERT INTO users(id,org_id,address,name,email,phone,department,role) VALUES(?,?,?,?,?,?,?,?)',uid,u.org_id,address(db),name,email,String(b.phone||'').slice(0,40),String(b.department||'').slice(0,100),'member');audit(u,'user.created',uid);return activateCode(db,uid)});return out({id:uid,code},201)}
   if(m==='POST'&&p==='/api/admin/activate'){admin(u);const b=await json(req),uid=str(b.id);if(!get('SELECT 1 FROM users WHERE id=? AND org_id=? AND active=1',uid,u.org_id))fail(404,'Usuário não encontrado');audit(u,'activation.issued',uid);return out({code:activateCode(db,uid)})}
   if(m==='POST'&&p==='/api/admin/disable'){admin(u);const b=await json(req),uid=str(b.id);if(uid===u.id)fail(400,'Não desative sua conta');if(!get('SELECT 1 FROM users WHERE id=? AND org_id=? AND role=?',uid,u.org_id,'member'))fail(404,'Usuário não encontrado');transaction(db,()=>{run('UPDATE users SET active=0 WHERE id=?',uid);run('UPDATE devices SET revoked=? WHERE user_id=?',Date.now(),uid);run('DELETE FROM activations WHERE user_id=?',uid);audit(u,'user.disabled',uid)});for(const [ws,q] of peers)if(q.user.id===uid)ws.close(1008);return out({ok:true})}
   if(m==='GET'&&p==='/api/conversations')return out(all(`SELECT c.id,c.type,CASE WHEN c.type='direct' THEN (SELECT name FROM users JOIN members mm ON users.id=mm.user_id WHERE mm.conversation_id=c.id AND users.id<>?) ELSE c.title END AS title,(SELECT count(*) FROM messages x WHERE x.conversation_id=c.id AND x.seq>m.last_read AND x.sender_id<>?) AS unread,(SELECT max(seq) FROM messages x WHERE x.conversation_id=c.id) AS latest FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.org_id=? AND m.user_id=? ORDER BY latest DESC,c.title`,u.id,u.id,u.org_id,u.id));
   if(m==='POST'&&p==='/api/conversations'){const b=await json(req);if(!['direct','group'].includes(b.type)||!Array.isArray(b.members)||b.members.length>100)fail(400,'Conversa inválida');const ids=[...new Set([u.id,...b.members])];if(ids.length<2||(b.type==='direct'&&ids.length!==2))fail(400,'Selecione contatos');for(const uid of ids)if(typeof uid!=='string'||!get('SELECT 1 FROM users WHERE id=? AND org_id=? AND active=1',uid,u.org_id))fail(404,'Contato inválido');const c=transaction(db,()=>{const k=b.type==='direct'?ids.slice().sort().join(':'):null;const old=k&&get('SELECT id FROM conversations WHERE direct_key=?',k);if(old)return old.id;const cid=id();run('INSERT INTO conversations VALUES(?,?,?,?,?)',cid,u.org_id,b.type,b.type==='group'?str(b.title):'',k);for(const uid of ids)run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)',cid,uid);return cid});change(c);return out({id:c},201)}
   const match=p.match(/^\/api\/conversations\/([a-f0-9-]+)\/(messages|read|upload|meet)$/);
   if(match){const [,c,action]=match;member(u,c);
    if(m==='GET'&&action==='messages'){const after=Math.max(0,Number(url.searchParams.get('after'))||0),before=Number(url.searchParams.get('before'))||0;let q=`SELECT x.*,u.name AS sender,a.id AS attachment_id,a.name AS attachment_name,a.size AS attachment_size,(SELECT count(*) FROM members rr WHERE rr.conversation_id=x.conversation_id AND rr.user_id<>x.sender_id AND rr.last_read>=x.seq) AS read_count FROM messages x JOIN users u ON u.id=x.sender_id LEFT JOIN attachments a ON a.message_id=x.id WHERE x.conversation_id=?`;return out(after?all(q+' AND x.seq>? ORDER BY x.seq LIMIT 100',c,after):before?all(q+' AND x.seq<? ORDER BY x.seq DESC LIMIT 100',c,before).reverse():all(q+' ORDER BY x.seq DESC LIMIT 100',c).reverse())}
    if(m==='POST'&&action==='messages'){const b=await json(req);const msg=message(u,c,str(b.body,8000),str(b.client_id,100));change(c);return out(msg,201)}
    if(m==='POST'&&action==='read'){const b=await json(req),seq=Number(b.seq);if(!Number.isSafeInteger(seq)||seq<0||seq>(get('SELECT max(seq) AS n FROM messages WHERE conversation_id=?',c).n||0))fail(400,'Sequência inválida');const changed=run('UPDATE members SET last_read=? WHERE conversation_id=? AND user_id=? AND last_read<?',seq,c,u.id,seq);if(changed.changes)broadcast(members(c),{type:'read',conversation:c});return out({ok:true})}
    if(m==='POST'&&action==='upload'){const name=str(url.searchParams.get('name'),180).replace(/[\x00-\x1f\x7f/\\]/g,'_'),client=str(url.searchParams.get('client_id'),100);if(!/\.(pdf|png|jpe?g|webp|gif|txt|csv|ogg|mp3|webm|mp4)$/i.test(name))fail(415,'Tipo de arquivo não permitido');const data=await raw(req,10*1024*1024);if(!data.length)fail(400,'Arquivo vazio');const mimeByExt={pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif',txt:'text/plain',csv:'text/csv',ogg:'audio/ogg',mp3:'audio/mpeg',webm:'video/webm',mp4:'video/mp4'};must(req);member(u,c);const inspection=inspectMagicBytes(data,mimeByExt[name.split('.').pop().toLowerCase()]);if(!inspection.allowed)fail(415,'Conteúdo não corresponde ao tipo permitido');const previous=get('SELECT * FROM messages WHERE sender_id=? AND client_id=?',u.id,client);if(previous){if(previous.conversation_id!==c)fail(409,'Identificador repetido');return out(previous)}const aid=id(),path=join(files,aid);writeFileSync(path,data,{flag:'wx',mode:0o600});let msg;try{msg=message(u,c,'',client,{id:aid,name,size:data.length,mime:inspection.detectedMime})}catch(e){unlinkSync(path);throw e}change(c);return out(msg,201)}
    if(m==='POST'&&action==='meet')return out({url:meetInvite(env),warning:'Link externo; acesso à sala depende do Maia Meet'});
   }
   if(m==='GET'&&/^\/api\/attachments\/[a-f0-9-]+$/.test(p)){const aid=p.split('/').pop();const a=get('SELECT a.*,x.conversation_id FROM attachments a JOIN messages x ON x.id=a.message_id WHERE a.id=?',aid);if(!a)fail(404,'Arquivo não encontrado');member(u,a.conversation_id);const path=join(files,aid);if(!statSync(path).isFile())fail(404,'Arquivo não encontrado');res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':a.size,'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(a.name).replace(/['()*]/g,x=>'%'+x.charCodeAt(0).toString(16))});return createReadStream(path).pipe(res)}
   if(m==='POST'&&p==='/api/integrations/remote'){const b=await json(req);return out({url:remoteInvite(env,b.address)})}
   if(m==='POST'&&p==='/api/integrations/chat'){const b=await json(req);if(aiBusy.has(u.id))fail(429,'Aguarde a resposta anterior');aiBusy.add(u.id);try{return out({answer:await askMaia(env,str(b.prompt,8000))})}finally{aiBusy.delete(u.id)}}
   if(p==='/api/integrations/rag')fail(503,'RAG desativado até autorização por documento ser validada');
   fail(404,'Não encontrado');
  }catch(e){if(!res.headersSent)out({error:e.status?e.message:'Erro interno'},e.status||500);else res.destroy();if(!e.status)console.error('Internal error:',e.code||e.name)}
 });
 server.requestTimeout=35000;server.headersTimeout=10000;
 server.on('upgrade',(req,socket,head)=>{const u=auth(req);if(req.url!=='/ws'||req.headers.origin!==origin||!u||peers.size>=500){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return}wss.handleUpgrade(req,socket,head,ws=>{const p={req,user:u,alive:true};peers.set(ws,p);ws.on('pong',()=>p.alive=true);ws.on('message',()=>ws.close(1008,'Receive-only'));ws.on('error',()=>ws.terminate());ws.on('close',()=>{peers.delete(ws);broadcast(all('SELECT id FROM users WHERE org_id=?',u.org_id).map(x=>x.id),{type:'presence'})});ws.send(JSON.stringify({type:'ready'}));broadcast(all('SELECT id FROM users WHERE org_id=?',u.org_id).map(x=>x.id),{type:'presence'})})});
 server.on('close',()=>{clearInterval(rateTimer);for(const ws of peers.keys())ws.terminate();wss.close();db.close()});
 return {server,db,origin};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const {server}=createApp();server.listen(Number(process.env.PORT||3085),process.env.HOST||'127.0.0.1',()=>console.log('Maia Work listening'));for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>server.close(()=>process.exit(0)))}
