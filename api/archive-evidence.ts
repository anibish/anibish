/** Metadata-only ZIP policy. No extraction, inflation, payload CRC or malware verdict.
 * Layout reference: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 */
export const archiveEvidencePolicy=Object.freeze({
 version:'zip-metadata-v1',maxArchiveBytes:12*1024*1024,maxEntries:1024,
 maxCentralDirectoryBytes:1024*1024,maxNameBytes:4096,maxPathDepth:64,maxExtraFieldsPerEntry:128,
 maxEntryUncompressedBytes:50*1024*1024,maxTotalUncompressedBytes:64*1024*1024,
 maxExpansionRatio:100,
});
export type ArchiveEvidence={status:'valid'|'blocked';reason:string;format:'zip';policy:'zip-metadata-v1';inspection:'metadata_only_no_extraction';entries?:number;declaredUncompressedBytes?:number;compressedBytes?:number};
class Blocked extends Error{}
const block=(reason:string):never=>{throw new Blocked(reason)};
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const cp437High='ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
function decodeLegacy(data:Buffer){let name='';for(const byte of data)name+=byte<128?String.fromCharCode(byte):cp437High[byte-128];return name}
const crcTable=Uint32Array.from({length:256},(_,n)=>{let crc=n;for(let k=0;k<8;k++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;return crc>>>0});
function crc32(data:Buffer){let crc=0xffffffff;for(const byte of data)crc=crcTable[(crc^byte)&255]^(crc>>>8);return (crc^0xffffffff)>>>0}
function decodeUtf8(data:Buffer){try{return utf8.decode(data)}catch{return block('zip_invalid_utf8_filename')}}
function pathKey(name:string,directory:boolean){
 // Backslashes, compatibility dot/separator spellings and Windows paths must
 // not become a second interpretation of a seemingly relative member name.
 const normalized=name.normalize('NFKC').replaceAll('\\','/');
 if(!normalized||normalized.startsWith('/')||/^[a-z]:/i.test(normalized)||/[\u0000-\u001f\u007f]/.test(normalized))block('zip_unsafe_member_path');
 const pieces=normalized.split('/');if(directory&&pieces.at(-1)==='')pieces.pop();
 const key:string[]=[];
 for(const piece of pieces){
  if(piece==='.')continue;
  if(!piece||piece==='..'||piece.includes(':')||/[. ]$/.test(piece)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(piece))block('zip_unsafe_member_path');
  key.push(piece.normalize('NFC'));
  if(key.length>archiveEvidencePolicy.maxPathDepth)block('zip_path_depth_limit');
 }
 if(!key.length&&!directory)block('zip_unsafe_member_path');return key.join('/');
}
function attributes(mode:number){const type=mode&0o170000;if(type===0o120000)block('zip_symlink_not_supported');if(type&&type!==0o100000&&type!==0o040000)block('zip_special_file_not_supported');return type}
function extraFields(extra:Buffer,rawName:Buffer){
 let offset=0,count=0,unicodeName:string|undefined;const seen=new Set<number>();
 while(offset<extra.length){
  if(offset+4>extra.length)block('zip_malformed_extra_field');
  const id=extra.readUInt16LE(offset),size=extra.readUInt16LE(offset+2);offset+=4;
  if(offset+size>extra.length||++count>archiveEvidencePolicy.maxExtraFieldsPerEntry)block('zip_malformed_extra_field');
  const value=extra.subarray(offset,offset+size);offset+=size;
  if([0x0001,0x0017,0x9901,0x7075,0x756e,0x000d].includes(id)){if(seen.has(id))block('zip_duplicate_security_extra_field');seen.add(id)}
  if(id===0x0001)block('zip64_not_supported');
  if(id===0x0017||id===0x9901)block('zip_encryption_not_supported');
  // Original Unix variable data may encode link targets; this legacy feature
  // is outside the accepted code-delivery policy, not evidence of malware.
  if(id===0x000d&&value.length>12)block('zip_unix_link_metadata_not_supported');
  if(id===0x756e){if(value.length<14)block('zip_malformed_extra_field');attributes(value.readUInt16LE(4));if(value.length>14)block('zip_unix_link_metadata_not_supported')}
  if(id===0x7075){if(value.length<5||value[0]!==1||value.readUInt32LE(1)!==crc32(rawName))block('zip_invalid_unicode_path_metadata');unicodeName=decodeUtf8(value.subarray(5))}
 }
 return unicodeName;
}
function descriptorEnd(bytes:Buffer,offset:number,limit:number,crc:number,compressed:number,uncompressed:number){
 const matches=(start:number)=>start+12<=limit&&bytes.readUInt32LE(start)===crc&&bytes.readUInt32LE(start+4)===compressed&&bytes.readUInt32LE(start+8)===uncompressed;
 if(offset+4<=limit&&bytes.readUInt32LE(offset)===0x08074b50&&matches(offset+4))return offset+16;
 if(matches(offset))return offset+12;
 return block('zip_invalid_data_descriptor');
}

/** Valid means only declared metadata passes this policy. AV remains required. */
export function inspectArchiveEvidence(bytes:Buffer):ArchiveEvidence{
 const base={format:'zip' as const,policy:'zip-metadata-v1' as const,inspection:'metadata_only_no_extraction' as const};
 try{
  if(!Buffer.isBuffer(bytes)||bytes.length<22)block('zip_missing_end_record');
  if(bytes.length>archiveEvidencePolicy.maxArchiveBytes)block('zip_archive_size_limit');
  let end=-1;
  // Fixed 64KiB comment window, never a scan through compressed member bytes.
  for(let at=bytes.length-22,min=Math.max(0,bytes.length-22-65535);at>=min;at--){if(bytes.readUInt32LE(at)===0x06054b50&&at+22+bytes.readUInt16LE(at+20)===bytes.length){end=at;break}}
  if(end<0)block('zip_missing_end_record');
  const disk=bytes.readUInt16LE(end+4),centralDisk=bytes.readUInt16LE(end+6),diskEntries=bytes.readUInt16LE(end+8),entries=bytes.readUInt16LE(end+10),centralSize=bytes.readUInt32LE(end+12),centralOffset=bytes.readUInt32LE(end+16);
  if([diskEntries,entries].includes(0xffff)||centralSize===0xffffffff||centralOffset===0xffffffff||(end>=20&&bytes.readUInt32LE(end-20)===0x07064b50))block('zip64_not_supported');
  if(disk||centralDisk||diskEntries!==entries)block('zip_multidisk_not_supported');
  if(entries>archiveEvidencePolicy.maxEntries)block('zip_entry_count_limit');
  if(centralSize>archiveEvidencePolicy.maxCentralDirectoryBytes)block('zip_central_directory_size_limit');
  if(centralOffset+centralSize!==end)block('zip_invalid_central_directory_bounds');
  if(!entries){if(centralSize||centralOffset||end)block('zip_invalid_empty_archive');return {status:'valid',reason:'zip_metadata_policy_passed_av_required',...base,entries:0,declaredUncompressedBytes:0,compressedBytes:0}}
  let position=centralOffset,totalUncompressed=0,totalCompressed=0;const paths=new Map<string,boolean>(),ranges:{start:number;end:number}[]=[];
  for(let n=0;n<entries;n++){
   if(position+46>end||bytes.readUInt32LE(position)!==0x02014b50)block('zip_malformed_central_directory');
   const version=bytes.readUInt16LE(position+6),flags=bytes.readUInt16LE(position+8),method=bytes.readUInt16LE(position+10),crc=bytes.readUInt32LE(position+16),compressed=bytes.readUInt32LE(position+20),uncompressed=bytes.readUInt32LE(position+24),nameLength=bytes.readUInt16LE(position+28),extraLength=bytes.readUInt16LE(position+30),commentLength=bytes.readUInt16LE(position+32),startDisk=bytes.readUInt16LE(position+34),external=bytes.readUInt32LE(position+38),local=bytes.readUInt32LE(position+42);
   const next=position+46+nameLength+extraLength+commentLength;
   if(next>end||!nameLength)block('zip_malformed_central_directory');
   if(nameLength>archiveEvidencePolicy.maxNameBytes)block('zip_filename_size_limit');
   if(startDisk)block('zip_multidisk_not_supported');
   if(compressed===0xffffffff||uncompressed===0xffffffff||local===0xffffffff)block('zip64_not_supported');
   if(flags&0x2041)block('zip_encryption_not_supported');
   if(flags&~0x080e||version>20||![0,8].includes(method))block('zip_feature_not_supported');
   if(method===0&&compressed!==uncompressed)block('zip_invalid_stored_size');
   if(uncompressed>0&&compressed===0)block('zip_invalid_compressed_size');
   if(uncompressed>archiveEvidencePolicy.maxEntryUncompressedBytes)block('zip_entry_expanded_size_limit');
   totalUncompressed+=uncompressed;totalCompressed+=compressed;
   if(totalUncompressed>archiveEvidencePolicy.maxTotalUncompressedBytes)block('zip_total_expanded_size_limit');
   if(uncompressed>Math.max(compressed,1)*archiveEvidencePolicy.maxExpansionRatio)block('zip_declared_expansion_ratio_limit');
   const rawName=bytes.subarray(position+46,position+46+nameLength),mode=attributes(external>>>16),directory=Boolean(external&0x10)||rawName.at(-1)===0x2f||mode===0o040000;
   if(external&0x400)block('zip_reparse_point_not_supported');
   if(directory&&uncompressed)block('zip_directory_contains_declared_data');
   if(!uncompressed&&crc!==0)block('zip_invalid_empty_member_crc');
   const name=flags&0x800?decodeUtf8(rawName):decodeLegacy(rawName),rawKey=pathKey(name,directory);
   const unicode=extraFields(bytes.subarray(position+46+nameLength,position+46+nameLength+extraLength),rawName),key=pathKey(unicode??name,directory);
   if(flags&0x800&&key!==rawKey)block('zip_unicode_path_mismatch');
   for(const alias of new Set([rawKey,key])){if(paths.has(alias))block('zip_duplicate_member_path');paths.set(alias,directory)}
   if(local+30>centralOffset||bytes.readUInt32LE(local)!==0x04034b50)block('zip_invalid_local_header');
   const localVersion=bytes.readUInt16LE(local+4),localFlags=bytes.readUInt16LE(local+6),localMethod=bytes.readUInt16LE(local+8),localCrc=bytes.readUInt32LE(local+14),localCompressed=bytes.readUInt32LE(local+18),localUncompressed=bytes.readUInt32LE(local+22),localNameLength=bytes.readUInt16LE(local+26),localExtraLength=bytes.readUInt16LE(local+28),dataStart=local+30+localNameLength+localExtraLength,dataEnd=dataStart+compressed;
   if(dataStart>centralOffset||dataEnd>centralOffset||localVersion!==version||localFlags!==flags||localMethod!==method||localNameLength!==nameLength||!bytes.subarray(local+30,local+30+localNameLength).equals(rawName))block('zip_local_central_mismatch');
   if(localCompressed===0xffffffff||localUncompressed===0xffffffff)block('zip64_not_supported');
   if(flags&8){if((localCrc!==0&&localCrc!==crc)||(localCompressed!==0&&localCompressed!==compressed)||(localUncompressed!==0&&localUncompressed!==uncompressed))block('zip_local_central_mismatch')}
   else if(localCrc!==crc||localCompressed!==compressed||localUncompressed!==uncompressed)block('zip_local_central_mismatch');
   const localUnicode=extraFields(bytes.subarray(local+30+localNameLength,dataStart),rawName);if(localUnicode!==undefined&&pathKey(localUnicode,directory)!==key)block('zip_unicode_path_mismatch');
   ranges.push({start:local,end:flags&8?descriptorEnd(bytes,dataEnd,centralOffset,crc,compressed,uncompressed):dataEnd});position=next;
  }
  if(position!==end)block('zip_unexpected_central_directory_record');
  if(totalUncompressed>Math.max(totalCompressed,1)*archiveEvidencePolicy.maxExpansionRatio)block('zip_declared_expansion_ratio_limit');
  ranges.sort((a,b)=>a.start-b.start);let cursor=0;for(const range of ranges){if(range.start!==cursor)block(range.start<cursor?'zip_overlapping_member_data':'zip_unexpected_data_record');cursor=range.end}if(cursor!==centralOffset)block('zip_unexpected_data_record');
  for(const key of paths.keys()){const segments=key.split('/');for(let n=1;n<segments.length;n++)if(paths.get(segments.slice(0,n).join('/'))===false)block('zip_file_directory_path_conflict')}
  return {status:'valid',reason:'zip_metadata_policy_passed_av_required',...base,entries,declaredUncompressedBytes:totalUncompressed,compressedBytes:totalCompressed};
 }catch(error){return {status:'blocked',reason:error instanceof Blocked?error.message:'zip_malformed_structure',...base}}
}
