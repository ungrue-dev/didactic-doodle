import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {sessionStore} from './sessions.js';

test('two independent pools share admission, persisted session, TTL and bounded locks',{skip:!process.env.BANK_FIXTURE_DIR},async()=>{
 const fixture=process.env.BANK_FIXTURE_DIR;
 const resolve=createRequire(join(fixture,'local-pg-test','run.mjs')).resolve;
 const {default:EmbeddedPostgres}=await import(pathToFileURL(resolve('embedded-postgres')));
 const password=randomBytes(32).toString('hex'),port=24658;
 const pg=new EmbeddedPostgres({port,user:'tester',password,databaseDir:await mkdtemp(join(tmpdir(),'vadarod-chat-pg-')),persistent:false,autoRehydrateSymlinks:true,postgresFlags:['-c','listen_addresses=127.0.0.1','-c','unix_socket_directories='],onLog:()=>{},onError:()=>{}});
 await pg.initialise();await pg.start();
 const admin=pg.getPgClient();const stores=[];
 try{
   await admin.connect();
   await admin.query(await readFile(join(fixture,'migration.sql'),'utf8'));
   await admin.query(await readFile(new URL('./session-migration.sql',import.meta.url),'utf8'));
   await admin.query("CREATE ROLE chat_fixture LOGIN PASSWORD '"+password+"'");
   await admin.query('GRANT vadarod_chat_runtime TO chat_fixture');
   const acl=await admin.query("SELECT has_schema_privilege('chat_fixture','vadarod_private','usage') AS bank_access, has_schema_privilege('vadarod_bank_runtime','vadarod_chat','usage') AS chat_access");
   assert.deepEqual(acl.rows[0],{bank_access:false,chat_access:false});
   const url='postgresql://chat_fixture:'+password+'@127.0.0.1:'+port+'/postgres';
   const env={SESSION_DATABASE_URL:url,SESSION_TEST_LOOPBACK_URL:url,NODE_ENV:'test'};
   await assert.rejects(sessionStore({...env,VERCEL:'1'}),/verify-full/);
   stores.push(await sessionStore(env),await sessionStore(env));
   const ids=Array.from({length:8},()=>randomUUID());
   const acquired=await Promise.allSettled(ids.map((id,i)=>stores[i%2].reserve(id)));
   assert.equal(acquired.filter(r=>r.status==='fulfilled').length,4);
   const id=ids[acquired.findIndex(r=>r.status==='fulfilled')];
   await stores[0].put(id,{sessionToken:'read-fixture',proposalToken:'proposal-fixture'});
   assert.equal((await stores[1].get(id)).sessionToken,'read-fixture');
   await admin.query('BEGIN; LOCK TABLE vadarod_chat.sessions IN ACCESS EXCLUSIVE MODE');
   try{await assert.rejects(stores[1].get(id),{code:'55P03'})}finally{await admin.query('ROLLBACK')}
   await admin.query("UPDATE vadarod_chat.sessions SET expires=now()-interval '1 second'");
   assert.equal(await stores[1].get(id),undefined);
   await stores[0].reserve(randomUUID());
   assert.equal((await admin.query('SELECT count(*) FROM vadarod_chat.sessions')).rows[0].count,'1');
 }finally{await Promise.all(stores.map(s=>s.close()));await admin.end();await pg.stop()}
});
