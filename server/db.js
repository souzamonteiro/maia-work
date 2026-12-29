// Adapted from Maia Connect packages/persistence/src/database.ts (Apache-2.0).
import {mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
export function openDb(path){
 if(path!==':memory:')mkdirSync(dirname(path),{recursive:true,mode:0o700});
 const db=new DatabaseSync(path);
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;');
 db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
 return db;
}
export function transaction(db,fn){
 db.exec('BEGIN IMMEDIATE');
 try{const result=fn();db.exec('COMMIT');return result;}
 catch(error){db.exec('ROLLBACK');throw error;}
}
