import {randomBytes,randomInt,randomUUID,createHash} from 'node:crypto';
export const id=()=>randomUUID();
export const token=()=>randomBytes(32).toString('base64url');
export const hash=t=>createHash('sha256').update(t).digest('hex');
export function address(db){
 // Adapted from Maia Remote server/src/registry.js: nine-digit address allocation.
 for(let i=0;i<100;i++){
  const candidate=String(randomInt(100_000_000,1_000_000_000));
  if(!db.prepare('SELECT 1 FROM users WHERE address=?').get(candidate))return candidate;
 }
 throw Error('Address allocation exhausted');
}
export function activateCode(db,user){
 const code=token();
 db.prepare('INSERT INTO activations VALUES(?,?,?)').run(hash(code),user,Date.now()+15*60*1000);
 return code;
}
