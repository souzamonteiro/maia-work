import {openDb,transaction} from './db.js';
import {id,address,activateCode} from './identity.js';
const [org,name,email]=process.argv.slice(2);
if(!org||!name||!email||!email.includes('@')){console.error('npm run bootstrap -- "EcoSystem" "Administrador" admin@example.com');process.exit(1)}
const db=openDb(process.env.DB_PATH||'data/work.sqlite');
const code=transaction(db,()=>{
 let o=db.prepare('SELECT id FROM organizations WHERE name=?').get(org);
 if(!o){o={id:id()};db.prepare('INSERT INTO organizations VALUES(?,?)').run(o.id,org)}
 let u=db.prepare('SELECT id,role,active FROM users WHERE org_id=? AND email=?').get(o.id,email.toLowerCase());
 if(u && (u.role!=='admin'||!u.active))throw Error('Existing account is not an active administrator');
 if(!u){u={id:id()};db.prepare('INSERT INTO users(id,org_id,address,name,email,role) VALUES(?,?,?,?,?,?)').run(u.id,o.id,address(db),name,email.toLowerCase(),'admin')}
 return activateCode(db,u.id);
});
console.log('One-time activation (15 minutes): '+code);db.close();
