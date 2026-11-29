import assert from 'node:assert/strict'
import {postgresStore} from '../postgres.mjs'
import EmbeddedPostgres from 'embedded-postgres'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
const password=randomBytes(32).toString('hex'),port=24567
const pg=new EmbeddedPostgres({port,user:'tester',password,databaseDir:mkdtempSync(join(tmpdir(),'vadarod-pg-')),persistent:false,autoRehydrateSymlinks:true,postgresFlags:['-c','listen_addresses=127.0.0.1','-c','unix_socket_directories='],onLog:()=>{},onError:e=>console.error(String(e))})
await pg.initialise()
await pg.start()
try{
  const client=pg.getPgClient()
  await client.connect()
  await client.query('CREATE TABLE public.vadarod_demo_sessions(id uuid PRIMARY KEY, token text UNIQUE NOT NULL, proposal text UNIQUE NOT NULL, expires bigint NOT NULL, state jsonb NOT NULL)')
  await client.query("INSERT INTO public.vadarod_demo_sessions VALUES(gen_random_uuid(),'fixture-read','fixture-write',9999999999999,'{}')")
  await client.query(readFileSync('migration.sql','utf8'))
  await client.query(readFileSync('migration.sql','utf8'))
  await client.query("CREATE ROLE bank_test_login LOGIN PASSWORD '"+password+"'")
  await client.query('GRANT vadarod_bank_runtime TO bank_test_login')
  const {rows:[acl]}=await client.query(`SELECT
    has_schema_privilege('bank_test_login','vadarod_private','CREATE') AS create_schema_objects,
    has_column_privilege('bank_test_login','vadarod_private.vadarod_demo_sessions','token','UPDATE') AS change_token,
    has_table_privilege('public','vadarod_private.vadarod_demo_sessions','SELECT') AS public_read,
    has_schema_privilege('public','vadarod_private','USAGE') AS public_usage`)
  if(Object.values(acl).some(Boolean))throw Error('Unexpected database privileges')
  console.log((await client.query('SHOW server_version')).rows,acl)
  assert.equal((await client.query("SELECT COUNT(*) AS n FROM vadarod_private.vadarod_demo_sessions WHERE token='fixture-read'")).rows[0].n,'1')
  const testUrl='postgresql://bank_test_login:'+password+'@127.0.0.1:'+port+'/postgres'
  assert.throws(()=>postgresStore(testUrl+'?sslmode=disable'),/verify-full/)
  const secure=postgresStore(testUrl+'?sslmode=verify-full')
  await assert.rejects(secure.access('fixture-read',Date.now(),false,()=>{}),/SSL|TLS/i)
  await secure.close()
  process.env.NODE_ENV='test'
  process.env.BANK_TEST_LOOPBACK_URL=testUrl
  const local=postgresStore(testUrl)
  await client.query("BEGIN; LOCK TABLE vadarod_private.vadarod_demo_sessions IN ACCESS EXCLUSIVE MODE")
  try{
    await assert.rejects(local.access('fixture-read',Date.now(),true,()=>{}),{code:'55P03'})
  }finally{await client.query('ROLLBACK');await local.close()}
  await client.end()
  const run=spawnSync(process.execPath,['--test','bank.test.mjs'],{stdio:'inherit',env:{...process.env,NODE_ENV:'test',BANK_TEST_LOOPBACK_URL:'postgresql://bank_test_login:'+password+'@127.0.0.1:'+port+'/postgres'}})
  process.exitCode=run.status ?? 1
}finally{await pg.stop()}
