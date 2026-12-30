import { openDb, getSchemaVersion } from './db.js';

const dbPath = process.env.DB_PATH || 'data/work.sqlite';
const db = openDb(dbPath);
console.log(`Maia Work schema up to date (user_version=${getSchemaVersion(db)}) at ${dbPath}`);
db.close();
