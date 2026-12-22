/** Bounded raster structure/dimension evidence only. No pixel decoding or malware verdict. */
export const imageEvidenceLimits=Object.freeze({maxDimension:16384,maxPixels:24_000_000,maxInputBytes:12*1024*1024,maxSegments:4096});
type Format='png'|'jpeg'|'gif'|'webp';
export type ImageEvidence={status:'valid'|'blocked';reason:string;format:Format|null;width?:number;height?:number;policy:'raster-headers-v1'};
const result=(format:Format|null,reason='',width?:number,height?:number):ImageEvidence=>({status:reason?'blocked':'valid',reason,format,...width!==undefined?{width}:{},...height!==undefined?{height}:{},policy:'raster-headers-v1'});
function dimensions(format:Format,width:number,height:number){return !Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1?result(format,'IMAGE_INVALID_DIMENSIONS'):width>imageEvidenceLimits.maxDimension||height>imageEvidenceLimits.maxDimension?result(format,'IMAGE_DIMENSION_LIMIT',width,height):width*height>imageEvidenceLimits.maxPixels?result(format,'IMAGE_PIXEL_LIMIT',width,height):result(format,'',width,height);}
function crc32(bytes:Buffer){let crc=0xffffffff;for(const byte of bytes){crc^=byte;for(let n=0;n<8;n++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return (crc^0xffffffff)>>>0;}
function png(data:Buffer):ImageEvidence{
 if(data.length<33||data.readUInt32BE(8)!==13||data.toString('ascii',12,16)!=='IHDR')return result('png','IMAGE_INVALID_HEADER');
 const width=data.readUInt32BE(16),height=data.readUInt32BE(20),size=dimensions('png',width,height);if(size.status==='blocked')return size;
 const depths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
 if(!depths[data[25]]?.includes(data[24])||data[26]!==0||data[27]!==0||data[28]>1||crc32(data.subarray(12,29))!==data.readUInt32BE(29))return result('png','IMAGE_INVALID_HEADER');
 let offset=8,chunks=0,hasData=false;
 while(offset<data.length&&++chunks<=imageEvidenceLimits.maxSegments){
  if(offset+12>data.length)return result('png','IMAGE_TRUNCATED_STRUCTURE');const length=data.readUInt32BE(offset),end=offset+12+length;if(end>data.length)return result('png','IMAGE_TRUNCATED_STRUCTURE');
  const kind=data.toString('ascii',offset+4,offset+8);if(!/^[A-Za-z]{4}$/.test(kind)||kind==='IHDR'&&offset!==8)return result('png','IMAGE_INVALID_HEADER');
  if(['acTL','fcTL','fdAT'].includes(kind))return result('png','IMAGE_ANIMATION_UNSUPPORTED');
  if(/^[A-Z]/.test(kind)&&!['IHDR','PLTE','IDAT','IEND'].includes(kind))return result('png','IMAGE_HEADER_UNSUPPORTED');
  if(kind==='IDAT'&&length>0)hasData=true;
  if(kind==='IEND')return length===0&&end===data.length&&hasData?size:result('png','IMAGE_INVALID_STRUCTURE');offset=end;
 }
 return result('png',chunks>imageEvidenceLimits.maxSegments?'IMAGE_STRUCTURE_LIMIT':'IMAGE_TRUNCATED_STRUCTURE');
}
function jpeg(data:Buffer):ImageEvidence{
 let offset=2,segments=0,size:ImageEvidence|undefined,hasScan=false;
 while(offset<data.length&&++segments<=imageEvidenceLimits.maxSegments){
  if(data[offset++]!==0xff)return result('jpeg','IMAGE_INVALID_HEADER');while(offset<data.length&&data[offset]===0xff)offset++;if(offset>=data.length)return result('jpeg','IMAGE_TRUNCATED_STRUCTURE');const marker=data[offset++];
  if(marker===0xd9)return size&&hasScan&&offset===data.length?size:result('jpeg','IMAGE_INVALID_STRUCTURE');
  if(marker===0xd8||marker===0||marker>=0xd0&&marker<=0xd7)return result('jpeg','IMAGE_INVALID_HEADER');if(marker===1)continue;
  if(offset+2>data.length)return result('jpeg','IMAGE_TRUNCATED_STRUCTURE');const length=data.readUInt16BE(offset),end=offset+length;if(length<2||end>data.length)return result('jpeg','IMAGE_TRUNCATED_STRUCTURE');
  if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)){
   if(![0xc0,0xc1,0xc2].includes(marker))return result('jpeg','IMAGE_HEADER_UNSUPPORTED');
   if(size||length<11||data[offset+2]!==8||![1,3,4].includes(data[offset+7])||length!==8+3*data[offset+7])return result('jpeg','IMAGE_INVALID_HEADER');
   size=dimensions('jpeg',data.readUInt16BE(offset+5),data.readUInt16BE(offset+3));if(size.status==='blocked')return size;
  }
  if(marker===0xda){
   if(!size||length<8||length!==6+2*data[offset+2])return result('jpeg','IMAGE_INVALID_HEADER');hasScan=true;offset=end;
   while(offset<data.length){if(data[offset]!==0xff){offset++;continue;}if(offset+1>=data.length)return result('jpeg','IMAGE_TRUNCATED_STRUCTURE');const next=data[offset+1];if(next===0||next>=0xd0&&next<=0xd7){offset+=2;continue;}break;}
  }else offset=end;
 }
 return result('jpeg',segments>imageEvidenceLimits.maxSegments?'IMAGE_STRUCTURE_LIMIT':'IMAGE_TRUNCATED_STRUCTURE');
}
function gif(data:Buffer):ImageEvidence{
 if(data.length<13)return result('gif','IMAGE_INVALID_HEADER');const size=dimensions('gif',data.readUInt16LE(6),data.readUInt16LE(8));if(size.status==='blocked')return size;
 let offset=13+(data[10]&0x80?3*(1<<((data[10]&7)+1)):0),segments=0,frames=0;
 const blocks=()=>{let bytes=0;while(offset<data.length&&++segments<=imageEvidenceLimits.maxSegments){const length=data[offset++];if(!length)return bytes;if(offset+length>data.length)return -1;bytes+=length;offset+=length;}return -1;};
 while(offset<data.length&&++segments<=imageEvidenceLimits.maxSegments){const kind=data[offset++];if(kind===0x3b)return frames===1&&offset===data.length?size:result('gif','IMAGE_INVALID_STRUCTURE');if(kind===0x21){if(offset>=data.length)return result('gif','IMAGE_TRUNCATED_STRUCTURE');offset++;if(blocks()<0)return result('gif','IMAGE_TRUNCATED_STRUCTURE');continue;}if(kind!==0x2c||offset+9>data.length)return result('gif','IMAGE_INVALID_STRUCTURE');if(++frames>1)return result('gif','IMAGE_ANIMATION_UNSUPPORTED');
  const left=data.readUInt16LE(offset),top=data.readUInt16LE(offset+2),width=data.readUInt16LE(offset+4),height=data.readUInt16LE(offset+6),packed=data[offset+8];if(!width||!height||left+width>size.width!||top+height>size.height!)return result('gif','IMAGE_INVALID_DIMENSIONS');offset+=9+(packed&0x80?3*(1<<((packed&7)+1)):0);if(offset>=data.length||data[offset]<2||data[offset]>8)return result('gif','IMAGE_INVALID_HEADER');offset++;if(blocks()<=0)return result('gif','IMAGE_TRUNCATED_STRUCTURE');
 }
 return result('gif',segments>imageEvidenceLimits.maxSegments?'IMAGE_STRUCTURE_LIMIT':'IMAGE_TRUNCATED_STRUCTURE');
}
const u24=(data:Buffer,at:number)=>data[at]|data[at+1]<<8|data[at+2]<<16;
function webp(data:Buffer):ImageEvidence{
 if(data.length<20||data.readUInt32LE(4)+8!==data.length)return result('webp','IMAGE_INVALID_STRUCTURE');let offset=12,segments=0,canvas:ImageEvidence|undefined,frame:ImageEvidence|undefined;
 while(offset<data.length&&++segments<=imageEvidenceLimits.maxSegments){if(offset+8>data.length)return result('webp','IMAGE_TRUNCATED_STRUCTURE');const kind=data.toString('ascii',offset,offset+4),length=data.readUInt32LE(offset+4),start=offset+8,end=start+length,next=end+(length&1);if(end>data.length||next>data.length)return result('webp','IMAGE_TRUNCATED_STRUCTURE');
  if(kind==='VP8X'){if(canvas||offset!==12||length!==10||data[start]&0xc1||data.subarray(start+1,start+4).some(b=>b!==0))return result('webp','IMAGE_INVALID_HEADER');if(data[start]&2)return result('webp','IMAGE_ANIMATION_UNSUPPORTED');canvas=dimensions('webp',u24(data,start+4)+1,u24(data,start+7)+1);if(canvas.status==='blocked')return canvas;}
  else if(kind==='VP8 '){if(frame||length<=10||data[start]&1||data.toString('hex',start+3,start+6)!=='9d012a')return result('webp','IMAGE_INVALID_HEADER');frame=dimensions('webp',data.readUInt16LE(start+6)&0x3fff,data.readUInt16LE(start+8)&0x3fff);if(frame.status==='blocked')return frame;}
  else if(kind==='VP8L'){if(frame||length<=5||data[start]!==0x2f)return result('webp','IMAGE_INVALID_HEADER');const bits=data.readUInt32LE(start+1);if(bits>>>29)return result('webp','IMAGE_HEADER_UNSUPPORTED');frame=dimensions('webp',(bits&0x3fff)+1,((bits>>>14)&0x3fff)+1);if(frame.status==='blocked')return frame;}
  else if(['ANIM','ANMF'].includes(kind))return result('webp','IMAGE_ANIMATION_UNSUPPORTED');else if(!['ALPH','ICCP','EXIF','XMP '].includes(kind))return result('webp','IMAGE_HEADER_UNSUPPORTED');
  offset=next;
 }
 if(!frame||offset!==data.length)return result('webp','IMAGE_INVALID_STRUCTURE');if(canvas&&(canvas.width!==frame.width||canvas.height!==frame.height))return result('webp','IMAGE_INCONSISTENT_DIMENSIONS');return frame;
}
export function inspectImageEvidence(data:Buffer):ImageEvidence{
 if(data.length>imageEvidenceLimits.maxInputBytes)return result(null,'IMAGE_HEADER_BYTE_LIMIT');
 if(data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return png(data);
 if(data.subarray(0,2).equals(Buffer.from('ffd8','hex')))return jpeg(data);
 if(['GIF87a','GIF89a'].includes(data.toString('ascii',0,6)))return gif(data);
 if(data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP')return webp(data);
 return result(null,'IMAGE_FORMAT_UNSUPPORTED');
}
