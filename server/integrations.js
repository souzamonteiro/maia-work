import {randomBytes} from 'node:crypto';
function serviceUrl(value){if(!value)throw Object.assign(Error('Integração não configurada'),{status:503});const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Invalid service URL');return url}
export function meetInvite(env){const url=serviceUrl(env.MEET_URL);url.searchParams.set('room',randomBytes(18).toString('hex'));return url.href}
export function remoteInvite(env,address){if(!/^\d{9}$/.test(address))throw Object.assign(Error('Endereço Remote inválido'),{status:400});const url=serviceUrl(env.REMOTE_URL);url.searchParams.set('connect',address);return url.href}
export async function askMaia(env,prompt){
 const url=serviceUrl(env.CHAT_URL);url.pathname=url.pathname.replace(/\/$/,'')+'/v1/chat/completions';url.search='';
 if(!env.CHAT_MODEL||!env.CHAT_TOKEN)throw Object.assign(Error('Maia Chat exige modelo e credencial'),{status:503});
 // Never share conversation history automatically; upstream RAG is deployment-wide, not ACL-aware.
 const res=await fetch(url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.CHAT_TOKEN},body:JSON.stringify({model:env.CHAT_MODEL,messages:[{role:'user',content:prompt}],stream:false,rag_enabled:false,max_tokens:1024}),signal:AbortSignal.timeout(30000)});
 if(!res.ok)throw Object.assign(Error('Maia Chat indisponível'),{status:502});
 const result=await res.json();const answer=result.choices?.[0]?.message?.content;
 if(typeof answer!=='string')throw Object.assign(Error('Resposta inválida'),{status:502});
 return answer.slice(0,24000);
}
