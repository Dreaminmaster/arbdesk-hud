import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';

const parse=r=>r?JSON.parse(r.body):null;
const collections=new Set(['jobs','tickets','positions','events','prefs']);
export class Ledger{
  constructor(location=':memory:'){
    this.db=new DatabaseSync(location);
    this.db.exec('PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    for(const table of collections)this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, parent TEXT NOT NULL,
      at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ix_${table} ON ${table}(scope,state,at);
      CREATE INDEX IF NOT EXISTS by_parent_${table} ON ${table}(parent);`);
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=fn();this.db.exec('COMMIT');return result}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  save(table,row,insert=false){
    if(!collections.has(table)||!row.id)throw new Error('ledger entry invalid');
    const data={...row,updated:Date.now()};
    const suffix=insert?'':' ON CONFLICT(id) DO UPDATE SET body=excluded.body,state=excluded.state,at=excluded.at';
    this.db.prepare(`INSERT INTO ${table} VALUES (?,?,?,?,?,?)${suffix}`)
      .run(data.id,data.scope||'',data.state||'',data.parent||'',data.updated,JSON.stringify(data));
    return data;
  }
  get(table,id){
    if(!collections.has(table))throw new Error('ledger table invalid');
    return parse(this.db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id));
  }
  list(table,{scope=null,parent=null,states=[],limit=100}={}){
    if(!collections.has(table))throw new Error('ledger table invalid');
    const filters=['1=1'],args=[];
    if(scope!=null){filters.push('scope=?');args.push(scope)}
    if(parent!=null){filters.push('parent=?');args.push(parent)}
    if(states.length){filters.push('state IN ('+states.map(()=>'?').join(',')+')');args.push(...states)}
    return this.db.prepare(`SELECT body FROM ${table} WHERE ${filters.join(' AND ')} ORDER BY at DESC,rowid DESC LIMIT ?`).all(...args,limit).map(parse);
  }
  pending(scope){return this.list('jobs',{scope,states:['running','review'],limit:-1})}
  positions(scope){return this.list('positions',{scope,states:['open'],limit:-1})}
  tickets(parent){return this.list('tickets',{parent,limit:-1}).sort((a,b)=>a.index-b.index)}
  log(scope,level,text) {
    const row=this.save('events',{id:randomUUID(),scope,state:level,text},true);
    this.db.prepare('DELETE FROM events WHERE rowid <= (SELECT rowid FROM events ORDER BY rowid DESC LIMIT 1 OFFSET 1500)').run();
    return row;
  }
  preference(k,v){
    if(v===undefined)return this.get('prefs',k)?.value;
    this.save('prefs',{id:k,value:v});
  }
  close(){this.db.close()}
}
