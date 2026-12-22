import {inspectImageEvidence} from './image-evidence';
import {inspectArchiveEvidence} from './archive-evidence';
import {createHash} from 'node:crypto';
import {createConnection} from 'node:net';
import {readFile,stat} from 'node:fs/promises';
import {basename,resolve,sep} from 'node:path';
import type {PoolClient} from 'pg';
import {pool,transaction} from './db';
import {fail} from './security';

export type FileSource='file'|'mail_attachment'|'composition';
type Query=Pick<PoolClient,'query'>;
type FileScanRow={id:string;status:string;reason:string;source_kind:FileSource;source_id:string;sha256:string;safe_name:string;declared_mime:string;validation:string;validation_policy_version:number;signature_version:string|null;signature_at:Date|null;scanned_at:Date|null;composition_content:Buffer|null};
export type ScanResult={status:'clean'|'infected'|'blocked'|'error';reason:string;version?:string;signatureAt?:Date};
export type FileScanner=(content:Buffer)=>Promise<ScanResult>;
export const FILE_VALIDATION_POLICY_VERSION=2;
/** Bounded guidance for policy reasons only; never echo filenames or scanner payloads. */
export function fileRestrictionGuidance(reason:string){
 if(['IMAGE_DIMENSION_LIMIT','IMAGE_PIXEL_LIMIT'].includes(reason))return 'Resize the image to no more than 16,384 pixels on either side and 24 million pixels in total, then export a static PNG, JPEG or WebP and upload the new copy.';
 if(['IMAGE_ANIMATION_UNSUPPORTED','IMAGE_FORMAT_NOT_ENABLED','IMAGE_FORMAT_UNSUPPORTED','IMAGE_HEADER_UNSUPPORTED'].includes(reason))return 'Export a static PNG, JPEG or WebP and upload the new copy. Animated images and unsupported image encodings are not enabled.';
 if(reason.startsWith('IMAGE_'))return 'The image header or structure could not be validated. Re-export it from a trusted image editor as a static PNG, JPEG or WebP, within 16,384 pixels per side and 24 million pixels, then upload the new copy.';
 if(['zip_entry_count_limit','zip_entry_expanded_size_limit','zip_total_expanded_size_limit','zip_declared_expansion_ratio_limit','zip_archive_size_limit','zip_central_directory_size_limit','zip_filename_size_limit','zip_path_depth_limit'].includes(reason))return 'Split the delivery into smaller standard, unencrypted ZIP archives: at most 1,024 entries, 50 MiB per expanded file, 64 MiB expanded in total and a declared expansion ratio no higher than 100:1. Shorten long paths or filenames, then upload the new archives within the upload size limit.';
 if(['zip_unsafe_member_path','zip_symlink_not_supported','zip_special_file_not_supported','zip_unix_link_metadata_not_supported','zip_reparse_point_not_supported'].includes(reason))return 'Create a standard, unencrypted ZIP containing regular files with relative paths. Remove links, special files, absolute paths and parent-folder (..) entries, then upload a new archive.';
 if(['zip_encryption_not_supported','zip64_not_supported','zip_multidisk_not_supported','zip_feature_not_supported'].includes(reason))return 'Re-create a standard, unencrypted, non-ZIP64 ZIP using stored or deflated regular files. Split the delivery into smaller independent archives if needed, then upload the new copies.';
 if(reason.startsWith('zip_'))return 'The ZIP structure or metadata could not be validated. Re-create a standard, unencrypted ZIP from the original regular files with relative paths, then upload a new archive.';
 if(['FILE_SIZE_LIMIT','SCAN_SIZE_LIMIT'].includes(reason))return 'Reduce the file size before retrying: resize or re-export images, or split a large archive into smaller independent files that fit the upload limit.';
 if(reason==='EMPTY_FILE')return 'Choose a non-empty original file and upload it again.';
 if(reason==='MIME_MAGIC_MISMATCH'||reason==='UNRECOGNIZED_BINARY')return 'The contents could not be matched to a supported file type. Export a supported format with a matching filename and upload the new copy.';
 if(reason==='EXECUTABLE_ATTACHMENT')return 'Executable attachments are not enabled. Contact the studio to agree an appropriate delivery format before retrying.';
 if(reason==='MALWARE_DETECTED')return 'The malware scanner detected a threat. Do not reuse this copy; contact the studio for review before providing a replacement.';
 if(reason==='SCAN_INCOMPLETE_OR_ENCRYPTED')return 'The malware scanner could not fully inspect this file. Remove encryption or split a large archive, then provide a new copy for scanning; contact the studio if it still cannot be inspected.';
 if(reason==='SOURCE_HASH_CHANGED')return 'The stored content no longer matches its registered evidence. Contact the studio for review before retrying; this copy has not been released.';
 return 'Contact the studio for a review of this file before retrying.';
}
function quarantineMessage(reason:string){return 'This file is quarantined ('+reason+'). '+fileRestrictionGuidance(reason)+' The original is preserved privately and has not been released.';}
const MAX_FILE_BYTES=10*1024*1024;
const MAX_SCAN_BYTES=12*1024*1024;
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const signatureMaxAge=()=>Math.min(168,Math.max(24,Number(process.env.CLAMAV_MAX_SIGNATURE_AGE_HOURS)||72))*3600000;
export function safeFileName(name:string){
 const clean=basename(name.replace(/\\/g,'/')).normalize('NFKC').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069";:]/g,'_').replace(/[^a-zA-Z0-9._ -]/g,'_').replace(/^[. ]+|[. ]+$/g,'').slice(0,180);
 return clean||'attachment';
}
export function fileTypeEvidence(data:Buffer,name:string,declaredMime:string,maxBytes=MAX_FILE_BYTES){
 let detected='application/octet-stream';
 if(data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))detected='image/png';
 else if(data.subarray(0,3).equals(Buffer.from([255,216,255])))detected='image/jpeg';
 else if(['GIF87a','GIF89a'].includes(data.toString('ascii',0,6)))detected='image/gif';
 else if(data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP')detected='image/webp';
 else if(data.subarray(0,5).toString()==='%PDF-')detected='application/pdf';
 else if(['504b0304','504b0506','504b0708'].includes(data.subarray(0,4).toString('hex')))detected='application/zip';
 else if(data.subarray(0,2).toString('hex')==='1f8b')detected='application/gzip';
 else if(data.subarray(0,6).toString('hex')==='377abcaf271c')detected='application/x-7z-compressed';
 else if(data.subarray(0,4).toString()==='Rar!')detected='application/vnd.rar';
 else if(data.subarray(0,2).toString()==='MZ'||data.subarray(0,4).toString('hex')==='7f454c46')detected='application/x-executable';
 else if(!data.includes(0)&&!data.toString('utf8').includes('\ufffd'))detected='text/plain';
 const mime=declaredMime.toLowerCase().split(';')[0].trim(),safeName=safeFileName(name);
 let reason='';
 if(!data.length)reason='EMPTY_FILE';
 else if(data.length>maxBytes)reason='FILE_SIZE_LIMIT';
 else if(detected==='application/x-executable'||/\.(?:exe|com|scr|dll|msi|bat|cmd|ps1|vbs|hta|lnk|app|dmg)$/i.test(safeName))reason='EXECUTABLE_ATTACHMENT';
 else if(detected==='application/octet-stream')reason='UNRECOGNIZED_BINARY';
 else if(mime.startsWith('image/')&&mime!==detected||mime==='application/pdf'&&detected!==mime||['application/zip','application/x-zip-compressed'].includes(mime)&&detected!=='application/zip'||mime.startsWith('text/')&&detected!=='text/plain')reason='MIME_MAGIC_MISMATCH';
 if(!reason&&detected==='image/gif')reason='IMAGE_FORMAT_NOT_ENABLED';
 const image=detected.startsWith('image/')?inspectImageEvidence(data):null;
 if(!reason&&image?.status==='blocked')reason=image.reason;
 const archive=detected==='application/zip'?inspectArchiveEvidence(data):null;
 if(!reason&&archive?.status==='blocked')reason=archive.reason;
 return {safeName,detected,validation:reason?'blocked':'valid',reason,...image?{image}:{},...archive?{archive}:{} } as const;
}
export async function enqueueFileScan(kind:FileSource,id:string,data:Buffer,name:string,mime:string,db:Query=pool):Promise<FileScanRow>{
 if(db===pool)return transaction(client=>enqueueFileScan(kind,id,data,name,mime,client));
 const hash=sha(data),type=fileTypeEvidence(data,name,mime,kind==='mail_attachment'?MAX_SCAN_BYTES:kind==='composition'?600000:MAX_FILE_BYTES);
 const [row]=(await db.query(`INSERT INTO file_scan_records(source_kind,source_id,sha256,size,safe_name,declared_mime,detected_mime,validation,status,reason,composition_content,validation_policy_version)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(source_kind,source_id,sha256) DO NOTHING RETURNING *`,[kind,id,hash,data.length,type.safeName,mime.slice(0,200),type.detected,type.validation,type.validation==='valid'?'pending':'blocked',type.reason,kind==='composition'?data:null,FILE_VALIDATION_POLICY_VERSION])).rows;
 if(row){await db.query('INSERT INTO file_scan_events(scan_id,event,detail) VALUES($1,$2,$3)',[row.id,'registered',JSON.stringify({status:row.status,reason:row.reason,sha256:hash,size:data.length,validation_policy_version:FILE_VALIDATION_POLICY_VERSION,...type.image?{image:type.image}:{},...type.archive?{archive:type.archive}:{}})]);return row;}
 const [updated]=(await db.query(`WITH prior AS(SELECT * FROM file_scan_records WHERE source_kind=$1 AND source_id=$2 AND sha256=$3 AND validation_policy_version<$4 FOR UPDATE)
 UPDATE file_scan_records f SET validation_policy_version=$4,validation=$5,detected_mime=$6,
 status=CASE WHEN prior.status IN('infected','blocked') THEN prior.status WHEN $5='blocked' THEN 'blocked' ELSE 'pending' END,
 reason=CASE WHEN prior.status IN('infected','blocked') THEN prior.reason WHEN $5='blocked' THEN $7 ELSE 'VALIDATION_POLICY_UPGRADE_RESCAN_REQUIRED' END,
 signature_version=CASE WHEN prior.status IN('infected','blocked') THEN prior.signature_version ELSE NULL END,
 signature_at=CASE WHEN prior.status IN('infected','blocked') THEN prior.signature_at ELSE NULL END,
 scanned_at=CASE WHEN prior.status IN('infected','blocked') THEN prior.scanned_at ELSE NULL END,
 locked_at=NULL,available_at=now(),updated_at=now()
 FROM prior WHERE f.id=prior.id RETURNING f.*,jsonb_build_object('validation_policy_version',prior.validation_policy_version,'validation',prior.validation,'status',prior.status,'reason',prior.reason,'signature_version',prior.signature_version,'signature_at',prior.signature_at,'scanned_at',prior.scanned_at) AS previous_validation_state`,[kind,id,hash,FILE_VALIDATION_POLICY_VERSION,type.validation,type.detected,type.reason])).rows;
 if(updated){const {previous_validation_state:previous,...saved}=updated;await db.query('INSERT INTO file_scan_events(scan_id,event,detail) VALUES($1,$2,$3)',[saved.id,'validation_policy_upgraded',JSON.stringify({previous,current:{validation_policy_version:FILE_VALIDATION_POLICY_VERSION,validation:saved.validation,status:saved.status,reason:saved.reason},...type.image?{image:type.image}:{},...type.archive?{archive:type.archive}:{}})]);return saved;}
 return (await db.query('SELECT * FROM file_scan_records WHERE source_kind=$1 AND source_id=$2 AND sha256=$3',[kind,id,hash])).rows[0];
}
function fresh(row:{signature_at?:Date|string|null}){const at=row.signature_at?new Date(row.signature_at).getTime():0;return at<=Date.now()+300000&&at>Date.now()-signatureMaxAge();}
function verifiedProof(row:{validation_policy_version?:number;validation?:string;reason?:string;signature_version?:string|null;signature_at?:Date|string|null;scanned_at?:Date|string|null}){return row.validation_policy_version===FILE_VALIDATION_POLICY_VERSION&&row.validation==='valid'&&row.reason===''&&Boolean(row.signature_version&&row.scanned_at)&&fresh(row);}
export async function requireCleanFile(kind:FileSource,id:string,data:Buffer,name:string,mime:string){
 const currentType=fileTypeEvidence(data,name,mime,kind==='mail_attachment'?MAX_SCAN_BYTES:kind==='composition'?600000:MAX_FILE_BYTES);
 const row=await enqueueFileScan(kind,id,data,name,mime);
 if(currentType.validation==='blocked')fail(423,quarantineMessage(currentType.reason));
 if(['clean','scanning'].includes(row.status)&&verifiedProof(row))return row;
 if(row.status==='clean')await pool.query("UPDATE file_scan_records SET status='pending',reason='SIGNATURES_STALE',available_at=now(),updated_at=now() WHERE id=$1 AND status='clean'",[row.id]);
 if(['infected','blocked'].includes(row.status))fail(423,quarantineMessage(row.reason));
 fail(409,'This file is awaiting a verified malware scan. The original is preserved privately. Retry after scanning; downloads remain blocked while the scanner is unavailable or signatures are stale.');
}
export async function requireCleanComposition(attachments:{name:string;base64:string}[]=[]){
 for(const attachment of attachments){const data=Buffer.from(attachment.base64,'base64');await requireCleanFile('composition',sha(Buffer.concat([Buffer.from(attachment.name+'\0'),data])),data,attachment.name,'application/octet-stream');}
}
function clamdCommand(command:string,data?:Buffer){
 return new Promise<string>((resolveReply,reject)=>{
  const host=process.env.CLAMAV_HOST;if(!host){reject(Object.assign(Error('SCANNER_UNAVAILABLE'),{code:'SCANNER_UNAVAILABLE'}));return;}
  const socket=createConnection({host,port:Number(process.env.CLAMAV_PORT)||3310});let response=Buffer.alloc(0),done=false;
  const finish=(error?:Error)=>{if(done)return;done=true;socket.destroy();if(error)reject(error);else resolveReply(response.toString('utf8').replace(/\0/g,'').trim());};
  const timeout=setTimeout(()=>finish(Object.assign(Error('SCANNER_TIMEOUT'),{code:'SCANNER_TIMEOUT'})),Math.min(60000,Math.max(1000,Number(process.env.CLAMAV_TIMEOUT_MS)||30000)));timeout.unref();
  socket.on('error',()=>finish(Object.assign(Error('SCANNER_UNAVAILABLE'),{code:'SCANNER_UNAVAILABLE'})));
  socket.on('data',chunk=>{response=Buffer.concat([response,chunk]);if(response.length>8192)finish(Error('SCANNER_RESPONSE_LIMIT'));else if(response.includes(0))finish();});
  socket.on('end',()=>finish(response.length?undefined:Error('SCANNER_EMPTY_RESPONSE')));
  socket.on('close',()=>clearTimeout(timeout));
  socket.on('connect',()=>{void(async()=>{socket.write('z'+command+'\0');if(data){for(let i=0;i<data.length;i+=65536){const chunk=data.subarray(i,i+65536),header=Buffer.alloc(4);header.writeUInt32BE(chunk.length);if(!socket.write(Buffer.concat([header,chunk])))await new Promise<void>((r,j)=>{socket.once('drain',r);socket.once('error',j);socket.once('close',r);});if(done)return;}socket.write(Buffer.alloc(4));}})().catch(()=>finish(Error('SCANNER_STREAM_FAILED')));});
 });
}
export const scanWithClamd:FileScanner=async data=>{
 if(data.length>MAX_SCAN_BYTES)return {status:'blocked',reason:'SCAN_SIZE_LIMIT'};
 if(process.env.CLAMAV_POLICY_CONFIRMED!=='true')return {status:'error',reason:'SCANNER_POLICY_NOT_VERIFIED'};
 try{
  const version=await clamdCommand('VERSION'),match=version.match(/^ClamAV\s+[\w.-]+\/\d+\/(.+)$/),signatureAt=match?new Date(match[1]):null;
  if(!signatureAt||!Number.isFinite(signatureAt.getTime())||!fresh({signature_at:signatureAt}))return {status:'error',reason:'SCANNER_SIGNATURES_STALE'};
  const response=await clamdCommand('INSTREAM',data);
  if(response==='stream: OK')return {status:'clean',reason:'',version:version.slice(0,200),signatureAt};
  if(/FOUND$/.test(response))return {status:/Heuristics\.(?:Limits|Encrypted)|ExceedsMax|Encrypted/i.test(response)?'blocked':'infected',reason:/Heuristics\.(?:Limits|Encrypted)|ExceedsMax|Encrypted/i.test(response)?'SCAN_INCOMPLETE_OR_ENCRYPTED':'MALWARE_DETECTED',version:version.slice(0,200),signatureAt};
  return {status:'error',reason:/limit|size/i.test(response)?'SCANNER_LIMIT_EXCEEDED':'SCANNER_INCOMPLETE',version:version.slice(0,200),signatureAt};
 }catch(error){return {status:'error',reason:['SCANNER_TIMEOUT','SCANNER_UNAVAILABLE'].includes(String((error as {code?:string}).code))?String((error as {code:string}).code):'SCANNER_PROTOCOL_ERROR'};}
};
async function sourceBytes(record:{source_kind:FileSource;source_id:string;composition_content:Buffer|null}){
 if(record.source_kind==='composition')return record.composition_content;
 if(record.source_kind==='mail_attachment')return (await pool.query('SELECT content FROM mail_attachments WHERE id=$1',[record.source_id])).rows[0]?.content as Buffer|undefined;
 const file=(await pool.query('SELECT storage_key FROM files WHERE id=$1',[record.source_id])).rows[0];if(!file)return;
 const root=resolve(process.env.STORAGE_DIR||'storage'),path=resolve(root,file.storage_key);if(!path.startsWith(root+sep))throw Error('UNSAFE_STORAGE_REFERENCE');
 if((await stat(path)).size>MAX_SCAN_BYTES)throw Error('SCAN_SIZE_LIMIT');
 return readFile(path);
}
export async function revalidateFileScanPolicies(onlyIds?:string[]){
 const rows=(await pool.query("SELECT * FROM file_scan_records WHERE validation_policy_version<$1 AND available_at<=now() AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) ORDER BY created_at LIMIT 5",[FILE_VALIDATION_POLICY_VERSION,onlyIds||null])).rows;
 for(const row of rows){
  let bytes:Buffer;
  try{const loaded=await sourceBytes(row);if(!loaded)throw Error('SOURCE_UNAVAILABLE');bytes=loaded;}
  catch{await pool.query("UPDATE file_scan_records SET status=CASE WHEN status IN('infected','blocked') THEN status ELSE 'error' END,reason=CASE WHEN status IN('infected','blocked') THEN reason ELSE 'VALIDATION_POLICY_SOURCE_UNAVAILABLE' END,available_at=now()+interval '5 minutes',updated_at=now() WHERE id=$1 AND validation_policy_version<$2",[row.id,FILE_VALIDATION_POLICY_VERSION]);continue;}
  if(sha(bytes)!==row.sha256){await transaction(async db=>{const changed=await db.query("UPDATE file_scan_records SET validation_policy_version=$2,validation='blocked',status=CASE WHEN status='infected' THEN 'infected' ELSE 'blocked' END,reason=CASE WHEN status IN('infected','blocked') THEN reason ELSE 'SOURCE_HASH_CHANGED' END,updated_at=now() WHERE id=$1 AND validation_policy_version<$2 RETURNING id",[row.id,FILE_VALIDATION_POLICY_VERSION]);if(changed.rowCount)await db.query("INSERT INTO file_scan_events(scan_id,event,detail) VALUES($1,'validation_policy_hash_mismatch',$2)",[row.id,JSON.stringify({validation_policy_version:FILE_VALIDATION_POLICY_VERSION,original_preserved:true})]);});continue;}
  await transaction(db=>enqueueFileScan(row.source_kind,row.source_id,bytes,row.safe_name,row.declared_mime,db));
 }
}
export async function backfillFileScans(){
 const files=(await pool.query("SELECT f.id,f.storage_key,f.name,f.mime FROM files f WHERE NOT EXISTS(SELECT 1 FROM file_scan_records s WHERE s.source_kind='file' AND s.source_id=f.id::text) ORDER BY f.created_at LIMIT 5")).rows;
 for(const file of files){try{const bytes=await sourceBytes({source_kind:'file',source_id:file.id,composition_content:null});if(bytes)await enqueueFileScan('file',file.id,bytes,file.name,file.mime);}catch{await pool.query("INSERT INTO audit_log(action,resource,detail) VALUES('file.scan_source_unavailable',$1,'{}')",[file.id]);}}
 const mail=(await pool.query("SELECT a.id,a.name,a.mime,a.content FROM mail_attachments a WHERE NOT EXISTS(SELECT 1 FROM file_scan_records s WHERE s.source_kind='mail_attachment' AND s.source_id=a.id::text) LIMIT 5")).rows;
 for(const a of mail)await enqueueFileScan('mail_attachment',a.id,a.content,a.name,a.mime);
}
export async function runFileScanBatch(scanner:FileScanner=scanWithClamd,onlyIds?:string[]){
 await revalidateFileScanPolicies(onlyIds);if(!onlyIds)await backfillFileScans();let processed=0;
 for(let n=0;n<2;n++){
  const record=await transaction(async db=>{const [r]=(await db.query("SELECT * FROM file_scan_records WHERE (status IN('pending','error') AND available_at<=now() OR status='scanning' AND locked_at<now()-interval '5 minutes' OR status='clean' AND scanned_at<now()-interval '24 hours') AND validation='valid' AND validation_policy_version=$2 AND ($1::uuid[] IS NULL OR id=ANY($1::uuid[])) ORDER BY CASE WHEN status='clean' THEN 1 ELSE 0 END,created_at FOR UPDATE SKIP LOCKED LIMIT 1",[onlyIds||null,FILE_VALIDATION_POLICY_VERSION])).rows;if(!r)return null;await db.query("UPDATE file_scan_records SET status='scanning',locked_at=now(),attempts=attempts+1,updated_at=now() WHERE id=$1",[r.id]);return r;});
  if(!record)break;
  let result:ScanResult;
  try{const bytes=await sourceBytes(record);result=!bytes?{status:'error',reason:'SOURCE_UNAVAILABLE'}:sha(bytes)!==record.sha256?{status:'blocked',reason:'SOURCE_HASH_CHANGED'}:await scanner(bytes);if(result.status==='clean'&&(!result.version||!fresh({signature_at:result.signatureAt})))result={status:'error',reason:'SCANNER_EVIDENCE_INCOMPLETE'};}catch{result={status:'error',reason:'SOURCE_UNAVAILABLE'};}
  await transaction(async db=>{await db.query("UPDATE file_scan_records SET status=$2,reason=$3,signature_version=$4,signature_at=$5,scanned_at=now(),locked_at=NULL,available_at=now()+($6*interval '1 second'),updated_at=now() WHERE id=$1",[record.id,result.status,result.reason,result.version||null,result.signatureAt||null,Math.min(3600,30*2**Math.min(7,record.attempts))]);await db.query('INSERT INTO file_scan_events(scan_id,event,detail) VALUES($1,$2,$3)',[record.id,'scan_completed',JSON.stringify({status:result.status,reason:result.reason,signature_version:result.version||null,signature_at:result.signatureAt||null,validation_policy_version:record.validation_policy_version})]);await db.query("INSERT INTO audit_log(action,resource,detail) VALUES('file.scan_completed',$1,$2)",[record.id,JSON.stringify({status:result.status,reason:result.reason})]);});processed++;
 }
 return {processed};
}
export async function fileSecurityStatus(kind:FileSource,id:string){
 const [row]=(await pool.query('SELECT id,status,reason,sha256,size,detected_mime,validation,signature_version,signature_at,scanned_at,validation_policy_version,updated_at FROM file_scan_records WHERE source_kind=$1 AND source_id=$2 ORDER BY created_at DESC LIMIT 1',[kind,id])).rows;
 if(row&&row.validation_policy_version!==FILE_VALIDATION_POLICY_VERSION)return {...row,status:['infected','blocked'].includes(row.status)?row.status:'pending',reason:['infected','blocked'].includes(row.status)?row.reason:'VALIDATION_POLICY_UPGRADE_RESCAN_REQUIRED',downloadable:false};
 return row?{...row,downloadable:['clean','scanning'].includes(row.status)&&verifiedProof(row)}:{status:'pending',reason:'AWAITING_SCAN_REGISTRATION',downloadable:false};
}
