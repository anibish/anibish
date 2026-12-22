import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {pool} from '../db';
import {migrate} from '../migrate';
import {buildServer} from '../server';
import {digest,hashPassword} from '../security';
import {changeTeamRole,changeMembershipRole,lockAndValidateAccessActor} from '../role-management';
import type {Actor} from '../context';
const url=new URL(process.env.DATABASE_URL||'http://invalid');
assert.ok(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&/^\/anibish_qa(?:_[a-z0-9_]+)?$/.test(url.pathname),'A strict local QA database is required.');
const suffix=randomUUID().slice(0,8),password='Role-QA-'+randomUUID();
test('access transition invariants use real transactions and concurrent independent sessions',async t=>{
 await migrate();const app=await buildServer(),hash=await hashPassword(password),created:string[]=[];
 const previous=(await pool.query("SELECT id,global_role FROM users WHERE global_role='super_admin'")).rows;
 await pool.query("UPDATE users SET global_role=NULL WHERE global_role='super_admin'");
 async function fixture(role='owner',org?:string,globalRole:string|null=null){
  const orgId=org||(await pool.query('INSERT INTO organizations(name) VALUES($1) RETURNING id',['Synthetic role QA'])).rows[0].id;
  const id=randomUUID(),email='role-qa-'+suffix+'-'+id+'@example.test',raw=randomUUID();created.push(id);
  await pool.query('INSERT INTO users(id,email,name,password_hash,verified,global_role,mfa_enabled) VALUES($1,$2,$3,$4,true,$5,$6)',[id,email,'Synthetic role QA',hash,globalRole,Boolean(globalRole)]);
  await pool.query('INSERT INTO memberships(user_id,org_id,role) VALUES($1,$2,$3)',[id,orgId,role]);
  await pool.query("INSERT INTO sessions(id,user_id,mfa_verified,active_org_id,expires_at,last_activity_at) VALUES($1,$2,$3,$4,now()+interval '1 hour',now())",[digest(raw),id,Boolean(globalRole),orgId]);
  return {id,email,raw,orgId,cookie:'anibish_session='+raw,actor:{id,email,name:'Synthetic role QA',global_role:globalRole,org_id:orgId,role,mfa_enabled:Boolean(globalRole),mfa_verified:Boolean(globalRole)} as Actor};
 }
 let ip=1;
 async function req(method:'POST'|'PATCH',path:string,body:unknown,user:Awaited<ReturnType<typeof fixture>>){return app.inject({method,url:path,remoteAddress:'127.233.'+parseInt(suffix.slice(0,2),16)+'.'+ip++,headers:{origin:'http://localhost:3000','x-studio-client':'web','content-type':'application/json',cookie:user.cookie},payload:JSON.stringify(body)})}
 async function sessions(id:string){return (await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id=$1',[id])).rows[0].n}
 async function audits(id:string){return (await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE resource=$1 AND action IN('team.role_granted','member.role_updated','account.deactivated')",[id])).rows[0].n}
 async function resetStaff(){await pool.query('UPDATE users SET global_role=NULL WHERE id=ANY($1::uuid[])',[created])}
 try{
  await t.test('sole active verified MFA Super Admin cannot self-demote; disabled or unenrolled accounts do not satisfy the floor',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),other=await fixture('owner',undefined,'super_admin');await pool.query('UPDATE users SET disabled_at=now() WHERE id=$1',[other.id]);const noMfa=await fixture('owner',undefined,'super_admin');await pool.query('UPDATE users SET mfa_enabled=false WHERE id=$1',[noMfa.id]);
   const result=await req('POST','/admin/team',{email:a.email,role:'admin'},a);assert.equal(result.statusCode,409);assert.equal((await pool.query('SELECT global_role FROM users WHERE id=$1',[a.id])).rows[0].global_role,'super_admin');assert.equal(await sessions(a.id),1);assert.equal(await audits(a.id),0);await resetStaff();
  });
  await t.test('same-role retries preserve target sessions and do not add an audit entry',async()=>{
   const a=await fixture('owner',undefined,'super_admin');for(let i=0;i<2;i++)assert.equal((await req('POST','/admin/team',{email:a.email,role:'super_admin'},a)).statusCode,200);assert.equal(await sessions(a.id),1);assert.equal(await audits(a.id),0);
   const member=await fixture('member',a.orgId);await pool.query('UPDATE users SET global_role=NULL,mfa_enabled=false WHERE id=$1',[a.id]);assert.equal((await req('PATCH','/members/'+member.id,{role:'member'},a)).statusCode,200);assert.equal(await sessions(member.id),1);assert.equal(await audits(member.id),0);await resetStaff();
  });
  await t.test('MFA staff owners retain permitted membership management while lesser or freshly reduced staff roles are denied',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),member=await fixture('member',a.orgId);assert.equal((await req('PATCH','/members/'+member.id,{role:'viewer'},a)).statusCode,200);assert.equal(await sessions(member.id),0);assert.equal(await audits(member.id),1);
   await pool.query("UPDATE users SET global_role='support_agent' WHERE id=$1",[a.id]);await assert.rejects(changeMembershipRole(a.actor,a.raw,member.id,'member'),e=>(e as {statusCode:number}).statusCode===403);assert.equal((await pool.query('SELECT role FROM memberships WHERE user_id=$1 AND org_id=$2',[member.id,a.orgId])).rows[0].role,'viewer');assert.equal(await audits(member.id),1);
   const lesser=await fixture('owner',undefined,'project_manager'),other=await fixture('member',lesser.orgId);assert.equal((await req('PATCH','/members/'+other.id,{role:'viewer'},lesser)).statusCode,403);assert.equal(await sessions(other.id),1);await resetStaff();
  });
  await t.test('concurrent cross-demotions preserve an active MFA Super Admin and reject the now-stale actor',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),b=await fixture('owner',undefined,'super_admin');const replies=await Promise.all([req('POST','/admin/team',{email:b.email,role:'admin'},a),req('POST','/admin/team',{email:a.email,role:'admin'},b)]);assert.equal(replies.filter(r=>r.statusCode===200).length,1);assert.ok(replies.some(r=>[401,403,409].includes(r.statusCode)));assert.equal((await pool.query("SELECT count(*)::int AS n FROM users WHERE id=ANY($1::uuid[]) AND global_role='super_admin' AND disabled_at IS NULL AND verified=true AND mfa_enabled=true",[[a.id,b.id]])).rows[0].n,1);assert.equal(await audits(a.id)+await audits(b.id),1);await resetStaff();
  });
  await t.test('role mutation, target-session revocation and audit roll back together on a database failure',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),b=await fixture('owner',undefined,'admin');
   await pool.query(`CREATE FUNCTION qa_role_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='team.role_granted' AND NEW.resource='${b.id}' THEN RAISE EXCEPTION 'Synthetic QA failure'; END IF; RETURN NEW; END $$`);await pool.query('CREATE TRIGGER qa_role_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION qa_role_audit_failure()');
   try{assert.equal((await req('POST','/admin/team',{email:b.email,role:'developer'},a)).statusCode,500);assert.equal((await pool.query('SELECT global_role FROM users WHERE id=$1',[b.id])).rows[0].global_role,'admin');assert.equal(await sessions(b.id),1);assert.equal(await audits(b.id),0)}finally{await pool.query('DROP TRIGGER qa_role_audit_failure ON audit_log');await pool.query('DROP FUNCTION qa_role_audit_failure()')}await resetStaff();
  });
  await t.test('revoked and expired actor sessions are rejected even with a previously authorized actor snapshot',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),b=await fixture();await pool.query('DELETE FROM sessions WHERE user_id=$1',[a.id]);await assert.rejects(changeTeamRole(a.actor,a.raw,b.email,'admin'),e=>(e as {statusCode:number}).statusCode===401);await pool.query("INSERT INTO sessions(id,user_id,mfa_verified,active_org_id,expires_at,last_activity_at) VALUES($1,$2,true,$3,now()-interval '1 minute',now())",[digest(a.raw),a.id,a.orgId]);await assert.rejects(changeTeamRole(a.actor,a.raw,b.email,'admin'),e=>(e as {statusCode:number}).statusCode===401);assert.equal(await sessions(b.id),1);assert.equal(await audits(b.id),0);await resetStaff();
  });
  await t.test('an actor session expiring while queued on the transition lock is denied using current database time',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),target=await fixture(),blocker=await pool.connect();await blocker.query('BEGIN');await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('anibish-access-transition-v1',0))");await pool.query("UPDATE sessions SET expires_at=clock_timestamp()+interval '300 milliseconds' WHERE user_id=$1",[a.id]);const pending=changeTeamRole(a.actor,a.raw,target.email,'admin');const denied=assert.rejects(pending,e=>(e as {statusCode:number}).statusCode===401);
   try{let waiting=false;for(let i=0;i<50;i++){const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%anibish-access-transition-v1%' LIMIT 1");if(result.rowCount){waiting=true;break}await new Promise(resolve=>setTimeout(resolve,10))}assert.ok(waiting);await blocker.query('SELECT pg_sleep(0.5)');await blocker.query('COMMIT');await denied;assert.equal((await pool.query('SELECT global_role FROM users WHERE id=$1',[target.id])).rows[0].global_role,null);assert.equal(await sessions(target.id),1);assert.equal(await audits(target.id),0)}finally{await blocker.query('ROLLBACK');blocker.release();await denied}await resetStaff();
  });
  await t.test('session revocation waits for the locked authorization transaction to finish',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),db=await pool.connect();await db.query('BEGIN');let finished=false;let deleting:Promise<unknown>|undefined;
   try{await lockAndValidateAccessActor(db,a.actor,a.raw);deleting=pool.query('DELETE FROM sessions WHERE user_id=$1',[a.id]).then(result=>{finished=true;return result});let waiting=false;for(let i=0;i<50;i++){const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'DELETE FROM sessions WHERE user_id=%' LIMIT 1");if(result.rowCount){waiting=true;break}await new Promise(resolve=>setTimeout(resolve,10))}assert.ok(waiting);assert.equal(finished,false);await db.query('COMMIT');await deleting;assert.equal(await sessions(a.id),0)}finally{await db.query('ROLLBACK');db.release();await deleting}await resetStaff();
  });
  await t.test('disabled targets and other-organization membership changes are denied without mutation',async()=>{
   const a=await fixture('owner',undefined,'super_admin'),b=await fixture();await pool.query('UPDATE users SET disabled_at=now() WHERE id=$1',[b.id]);assert.equal((await req('POST','/admin/team',{email:b.email,role:'admin'},a)).statusCode,404);await resetStaff();const owner=await fixture(),foreign=await fixture();assert.equal((await req('PATCH','/members/'+foreign.id,{role:'owner'},owner)).statusCode,404);assert.equal(await sessions(foreign.id),1);assert.equal(await audits(foreign.id),0);
  });
  await t.test('concurrent organization cross-demotions cannot remove both owners; self-edit remains denied',async()=>{
   const a=await fixture(),b=await fixture('owner',a.orgId);assert.equal((await req('PATCH','/members/'+a.id,{role:'viewer'},a)).statusCode,409);const replies=await Promise.all([req('PATCH','/members/'+b.id,{role:'viewer'},a),req('PATCH','/members/'+a.id,{role:'viewer'},b)]);assert.equal(replies.filter(r=>r.statusCode===200).length,1);assert.equal((await pool.query("SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.role='owner' AND u.disabled_at IS NULL AND u.verified=true",[a.orgId])).rows[0].n,1);
  });
  await t.test('two concurrent customer closures with an active viewer preserve one active owner',async()=>{
   const a=await fixture(),b=await fixture('owner',a.orgId);await fixture('viewer',a.orgId);const replies=await Promise.all([req('POST','/auth/deactivate',{password,confirmed:true},a),req('POST','/auth/deactivate',{password,confirmed:true},b)]);assert.equal(replies.filter(r=>r.statusCode===200).length,1);assert.equal(replies.filter(r=>r.statusCode===409).length,1);assert.equal((await pool.query("SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.role='owner' AND u.disabled_at IS NULL",[a.orgId])).rows[0].n,1);
  });
  await t.test('closure racing another owner role change preserves active ownership',async()=>{
   const a=await fixture(),b=await fixture('owner',a.orgId);await fixture('viewer',a.orgId);const replies=await Promise.all([req('POST','/auth/deactivate',{password,confirmed:true},a),req('PATCH','/members/'+a.id,{role:'viewer'},b)]);assert.ok(replies.some(r=>r.statusCode===200));assert.equal((await pool.query("SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.role='owner' AND u.disabled_at IS NULL AND u.verified=true",[a.orgId])).rows[0].n,1);
  });
  await t.test('solo customer closure remains allowed and revokes all sessions',async()=>{const a=await fixture();assert.equal((await req('POST','/auth/deactivate',{password,confirmed:true},a)).statusCode,200);assert.equal(await sessions(a.id),0);assert.equal(await audits(a.id),1)});
  await t.test('closure rechecks a newly granted staff role after waiting for the shared transition lock',async()=>{
   const a=await fixture(),blocker=await pool.connect();await blocker.query('BEGIN');await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('anibish-access-transition-v1',0))");const pending=req('POST','/auth/deactivate',{password,confirmed:true},a);
   try{let waiting=false;for(let i=0;i<50;i++){const result=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%anibish-access-transition-v1%' LIMIT 1");if(result.rowCount){waiting=true;break}await new Promise(resolve=>setTimeout(resolve,10))}assert.ok(waiting,'The request must be waiting after its initial actor check.');await pool.query("UPDATE users SET global_role='admin' WHERE id=$1",[a.id]);await blocker.query('COMMIT');const result=await pending;assert.equal(result.statusCode,403);assert.equal((await pool.query('SELECT disabled_at FROM users WHERE id=$1',[a.id])).rows[0].disabled_at,null);assert.equal(await sessions(a.id),1)}finally{await blocker.query('ROLLBACK');blocker.release()}await resetStaff();
  });
 }finally{
  await pool.query('UPDATE users SET global_role=NULL,disabled_at=COALESCE(disabled_at,now()) WHERE id=ANY($1::uuid[])',[created]);for(const row of previous)await pool.query('UPDATE users SET global_role=$1 WHERE id=$2',[row.global_role,row.id]);await app.close();await pool.end();
 }
});
