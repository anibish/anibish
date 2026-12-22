import {test} from 'node:test';
import assert from 'node:assert/strict';
import {imageEvidenceLimits,inspectImageEvidence} from '../image-evidence';
import {rasterFixtures} from './raster-fixtures';
function crc(bytes:Buffer){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let n=0;n<8;n++)value=value&1?0xedb88320^(value>>>1):value>>>1;}return(value^0xffffffff)>>>0;}
function pngSize(width:number,height:number){const bytes=Buffer.from(rasterFixtures.png);bytes.writeUInt32BE(width,16);bytes.writeUInt32BE(height,20);bytes.writeUInt32BE(crc(bytes.subarray(12,29)),29);return bytes;}
function chunk(name:string,bytes:Buffer){const header=Buffer.alloc(8);header.write(name);header.writeUInt32LE(bytes.length,4);return Buffer.concat([header,bytes,...bytes.length%2?[Buffer.alloc(1)]:[]]);}
function webp(...chunks:Buffer[]){const body=Buffer.concat([Buffer.from('WEBP'),...chunks]),header=Buffer.alloc(8);header.write('RIFF');header.writeUInt32LE(body.length,4);return Buffer.concat([header,body]);}
test('real tiny PNG/JPEG/static GIF/lossy and lossless WebP retain accurate bounded dimensions',()=>{
 for(const [name,bytes]of Object.entries(rasterFixtures)){const result=inspectImageEvidence(bytes);assert.equal(result.status,'valid',name+': '+result.reason);assert.equal(result.width,3);assert.equal(result.height,2);assert.equal(result.policy,'raster-headers-v1');}
 assert.equal(imageEvidenceLimits.maxPixels,24_000_000);assert.equal(imageEvidenceLimits.maxDimension,16384);
});
test('large/zero dimensions and pixel floods are rejected using only tiny headers, without raster allocation',()=>{
 assert.equal(inspectImageEvidence(pngSize(100000,1)).reason,'IMAGE_DIMENSION_LIMIT');assert.equal(inspectImageEvidence(pngSize(8000,8000)).reason,'IMAGE_PIXEL_LIMIT');assert.equal(inspectImageEvidence(pngSize(0,1)).reason,'IMAGE_INVALID_DIMENSIONS');
 const gif=Buffer.from(rasterFixtures.gif);gif.writeUInt16LE(20000,6);assert.equal(inspectImageEvidence(gif).reason,'IMAGE_DIMENSION_LIMIT');
 const jpeg=Buffer.from(rasterFixtures.jpeg),sof=jpeg.indexOf(Buffer.from('ffc0','hex'));assert.ok(sof>=0);jpeg.writeUInt16BE(9000,sof+5);jpeg.writeUInt16BE(9000,sof+7);assert.equal(inspectImageEvidence(jpeg).reason,'IMAGE_PIXEL_LIMIT');
 const extended=Buffer.alloc(10);extended.writeUIntLE(100000-1,4,3);extended.writeUIntLE(1-1,7,3);assert.equal(inspectImageEvidence(webp(chunk('VP8X',extended),rasterFixtures.webp.subarray(12))).reason,'IMAGE_DIMENSION_LIMIT');
});
test('all truncated prefixes, mismatched RIFF lengths and invalid PNG header CRC fail closed',()=>{
 for(const [name,bytes]of Object.entries(rasterFixtures))for(let n=0;n<bytes.length;n++)assert.equal(inspectImageEvidence(bytes.subarray(0,n)).status,'blocked',name+' prefix '+n);
 const bad=Buffer.from(rasterFixtures.png);bad[29]^=1;assert.equal(inspectImageEvidence(bad).reason,'IMAGE_INVALID_HEADER');
 const riff=Buffer.from(rasterFixtures.webp);riff.writeUInt32LE(0xffffffff,4);assert.equal(inspectImageEvidence(riff).status,'blocked');
});
test('unsupported image encodings, animation and inconsistent WebP canvas/frame evidence never become valid',()=>{
 const extended=Buffer.alloc(10);assert.equal(inspectImageEvidence(webp(chunk('VP8X',extended),rasterFixtures.webp.subarray(12))).reason,'IMAGE_INCONSISTENT_DIMENSIONS');extended[0]=2;assert.equal(inspectImageEvidence(webp(chunk('VP8X',extended),rasterFixtures.webp.subarray(12))).reason,'IMAGE_ANIMATION_UNSUPPORTED');
 const acTL=Buffer.alloc(20);acTL.writeUInt32BE(8,0);acTL.write('acTL',4);const apng=Buffer.concat([rasterFixtures.png.subarray(0,33),acTL,rasterFixtures.png.subarray(33)]);assert.equal(inspectImageEvidence(apng).reason,'IMAGE_ANIMATION_UNSUPPORTED');
 const jpeg=Buffer.from(rasterFixtures.jpeg),sof=jpeg.indexOf(Buffer.from('ffc0','hex'));jpeg[sof+1]=0xc3;assert.equal(inspectImageEvidence(jpeg).reason,'IMAGE_HEADER_UNSUPPORTED');
 assert.equal(inspectImageEvidence(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).reason,'IMAGE_FORMAT_UNSUPPORTED');
});
test('container work is bounded and malformed signature-bearing samples never throw out-of-range errors',()=>{
 const ancillary=Buffer.alloc(12);ancillary.write('tEXt',4);const many=Buffer.concat([rasterFixtures.png.subarray(0,33),...Array.from({length:4097},()=>ancillary),rasterFixtures.png.subarray(33)]);assert.equal(inspectImageEvidence(many).reason,'IMAGE_STRUCTURE_LIMIT');
 assert.equal(inspectImageEvidence(Buffer.alloc(imageEvidenceLimits.maxInputBytes+1)).reason,'IMAGE_HEADER_BYTE_LIMIT');
 for(const prefix of[Buffer.from('89504e470d0a1a0a','hex'),Buffer.from('ffd8','hex'),Buffer.from('GIF89a'),Buffer.from('524946460000000057454250','hex')])for(let length=prefix.length;length<150;length++){const bytes=Buffer.alloc(length,0xa5);prefix.copy(bytes);assert.doesNotThrow(()=>inspectImageEvidence(bytes));}
});
