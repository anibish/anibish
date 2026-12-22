import type {PoolClient} from 'pg';
import type {Actor} from './context';
import {transaction} from './db';
import {digest,fail,can} from './security';
import {idleSessionSeconds} from './auth-sessions';

/** Every role reduction and customer closure acquires this before user locks. */
export async function lockAndValidateAccessActor(db:PoolClient,actor:Actor,sessionRaw:string|undefined){
 await db.query("SELECT pg_advisory_xact_lock(hashtextextended('anibish-access-transition-v1',0))");
 if(!sessionRaw)fail(401,'Please sign in again before changing account access.');
 const [user]=(await db.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[actor.id])).rows;
 if(!user||user.disabled_at||!user.verified)fail(401,'Your account access changed. Sign in again.');
 const [session]=(await db.query("SELECT mfa_verified,active_org_id FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp() AND last_activity_at>clock_timestamp()-($3::int*interval '1 second') FOR SHARE",[digest(sessionRaw),actor.id,idleSessionSeconds(Boolean(user.global_role))])).rows;
 if(!session)fail(401,'Your session has expired or was revoked. Sign in again.');
 if(user.mfa_enabled&&!session.mfa_verified)fail(403,'An authenticator-verified session is required.');
 const [membership]=(await db.query('SELECT role FROM memberships WHERE user_id=$1 AND org_id=$2',[actor.id,actor.org_id||null])).rows;
 if(session.active_org_id&&session.active_org_id!==actor.org_id)fail(403,'Your active organization changed. Refresh before continuing.');
 return {user,session,membership};
}

export async function changeTeamRole(actor:Actor,sessionRaw:string|undefined,email:string,role:string){
 return transaction(async db=>{
  const fresh=await lockAndValidateAccessActor(db,actor,sessionRaw);
  if(fresh.user.global_role!=='super_admin'||!fresh.user.mfa_enabled||!fresh.session.mfa_verified)fail(403,'Super Admin MFA access is required.');
  const [target]=(await db.query('SELECT id,name,email,global_role,mfa_enabled,verified,disabled_at FROM users WHERE email=$1 FOR UPDATE',[email.toLowerCase()])).rows;
  if(!target||!target.verified||target.disabled_at)fail(404,'An active verified account with this email is required.');
  if(target.global_role===role)return {id:target.id,name:target.name,email:target.email,global_role:target.global_role,mfa_enabled:target.mfa_enabled,message:'This team role is already current. Existing sessions were preserved.'};
  if(target.global_role==='super_admin'&&role!=='super_admin'){
   const remaining=await db.query("SELECT id FROM users WHERE id<>$1 AND global_role='super_admin' AND verified=true AND mfa_enabled=true AND disabled_at IS NULL LIMIT 1",[target.id]);
   if(!remaining.rowCount)fail(409,'Keep at least one active, verified, MFA-enrolled Super Admin before changing this role.');
  }
  await db.query('UPDATE users SET global_role=$1 WHERE id=$2',[role,target.id]);
  await db.query('DELETE FROM sessions WHERE user_id=$1',[target.id]);
  await db.query("INSERT INTO audit_log(org_id,actor_id,action,resource,detail) VALUES($1,$2,'team.role_granted',$3,$4)",[actor.org_id||null,actor.id,target.id,{previous_role:target.global_role,role,sessions_revoked:true}]);
  return {id:target.id,name:target.name,email:target.email,global_role:role,mfa_enabled:target.mfa_enabled,message:'Team role updated. Existing sessions for this account were revoked.'};
 });
}

export async function changeMembershipRole(actor:Actor,sessionRaw:string|undefined,targetId:string,role:string){
 return transaction(async db=>{
  const fresh=await lockAndValidateAccessActor(db,actor,sessionRaw);
  if(!actor.org_id||fresh.membership?.role!=='owner')fail(403,'Current organization owner access is required.');
  if(fresh.user.global_role&&(!fresh.user.mfa_enabled||!fresh.session.mfa_verified||!can(fresh.user.global_role,'invitations',true)))fail(403,'Your current studio role cannot manage organization invitations.');
  if(targetId===actor.id)fail(409,'Ask another owner to change your own membership role.');
  const [target]=(await db.query('SELECT m.id,m.role,u.verified,u.disabled_at FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.user_id=$1 AND m.org_id=$2 FOR UPDATE OF m,u',[targetId,actor.org_id])).rows;
  if(!target||!target.verified||target.disabled_at)fail(404,'An active verified member of this organization is required.');
  if(target.role===role)return {message:'This membership role is already current. Existing sessions were preserved.'};
  if(target.role==='owner'&&role!=='owner'){
   const remaining=await db.query("SELECT m.id FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.user_id<>$2 AND m.role='owner' AND u.disabled_at IS NULL AND u.verified=true LIMIT 1",[actor.org_id,targetId]);
   if(!remaining.rowCount)fail(409,'Keep another active verified organization owner before changing this role.');
  }
  await db.query('UPDATE memberships SET role=$1 WHERE id=$2',[role,target.id]);
  await db.query('DELETE FROM sessions WHERE user_id=$1',[targetId]);
  await db.query("INSERT INTO audit_log(org_id,actor_id,action,resource,detail) VALUES($1,$2,'member.role_updated',$3,$4)",[actor.org_id,actor.id,targetId,{previous_role:target.role,role,sessions_revoked:true}]);
  return {message:'Member role updated; existing sessions revoked.'};
 });
}
