import {mkdir,readFile,writeFile,appendFile,copyFile} from 'node:fs/promises';
import {client,schema,eligible,rows,stop} from './notion.mjs';
import {hash,extract,fetchImage} from './images.mjs';

const frontend=['index.html','style.css','script.js'];
const summary=async line=>appendFile(process.env.GITHUB_STEP_SUMMARY,line+'\n');
const clean=text=>text.replace(/[^\p{L}\p{N} ._-]/gu,' ').slice(0,80);
async function cached(path){
  try{return await readFile(path)}catch(e){if(e.code!=='ENOENT')throw e}
}
export async function collect(connection,diagnostic,counts,report){
  const {properties}=await connection.api(connection.source);
  const map=schema(properties,report);
  const seen=new Set(), candidates=[];
  for await(const row of rows(connection,map,diagnostic)){
    if(!row.id)stop('Missing row identity.');
    if(seen.has(row.id))continue;
    seen.add(row.id);
    const movie=eligible(row,map,counts);
    if(movie)candidates.push(movie);
  }
  candidates.sort((a,b)=>
  (Date.parse(b.row.created_time) || 0) -
  (Date.parse(a.row.created_time) || 0) ||
  b.score - a.score ||
  a.title.localeCompare(b.title)
);
  return {map,candidates};
}
export function publicEntry({title,year},data){
  return {title,year,image:'./images/'+hash(data)+'.webp'};
}
export async function run(diagnostic=false,connection=client(),download=fetchImage){
  const counts={films:0,watched:0,eligible:0,invalid:0,images:0,missing:0,bookmarks:0,cached:0,duplicates:0,failed:0};
  const notes=[];
  try{
    await connection.api('users/me');
    notes.push('Authentication succeeded.');
    const {map,candidates}=await collect(connection,diagnostic,counts,(key,p)=>{
      notes.push('- '+key+' → '+clean(p.name)+' ('+clean(p.type)+')');
    });
    notes.push('Data source query completed.');
    if(counts.invalid)stop('Unrecognized rating format. Verify rating mapping.');
    const movies=[],unique=new Set(),cache={},downloads=new Map();
    const previous=JSON.parse((await cached('last/index.json'))||'{}');
    if(!diagnostic){
      await mkdir('dist/images',{recursive:true});
      await mkdir('next/images',{recursive:true});
    }
    async function load(url){
      if(!downloads.has(url)){
        const data=await download(url);
        if(data){
          const key=hash(data);
          await mkdir('work',{recursive:true});
          await writeFile('work/'+key,data);
          downloads.set(url,key);
        }else downloads.set(url,null);
      }
      const key=downloads.get(url);
      if(key)return readFile('work/'+key);
    }
    for(const movie of candidates){
      const {row,title,year}=movie;
      const identity=title.normalize('NFC').toLowerCase()+'|'+year;
      if(unique.has(identity)){counts.duplicates++;continue}
      const key=hash(row.id),old=previous[key];
      const version=hash(String(row.last_edited_time));
      let backup;
      if(old&&/^[a-f0-9]{64}$/.test(old.file)){
        backup=await cached('last/images/'+old.file+'.webp');
        if(backup&&hash(backup)!==old.file)backup=null;
      }
      const reuse=!diagnostic&&!process.env.FORCE_REFRESH&&backup&&row.last_edited_time&&old.version===version;
      const result=reuse?{}:await extract(connection.api,row,map.files,load);
      const data=result.data||backup;
      if(result.bookmark&&!result.data)counts.bookmarks++;
      if(!data){
        counts.missing++;
        if(result.failed)counts.failed++;
        continue;
      }
      if(!result.data)counts.cached++;
      counts.images++;
      unique.add(identity);
      const entry=publicEntry(movie,data);
      movies.push(entry);
      if(!diagnostic){
        const file=hash(data);
        cache[key]={file,version:result.data||reuse?version:null};
        await writeFile('dist/'+entry.image,data);
        await writeFile('next/images/'+file+'.webp',data);
      }
    }
    if(diagnostic)return;
    if(counts.failed)stop('Image download failed without a cached copy. Retrying on the next run.');
    if(!movies.length&&(counts.eligible||process.env.ALLOW_EMPTY!=='true'))
      stop(counts.eligible?'No usable images. Deployment blocked.':'Zero eligible movies. Confirm with a diagnostic and manual empty deployment.');
    const json=JSON.stringify(movies,null,2)+'\n';
    await writeFile('dist/movies.json',json);
    const parts=[json];
    for(const file of frontend){
      await copyFile(file,'dist/'+file);
      parts.push(hash(await readFile(file)));
    }
    const digest=hash(parts.join(''));
    await writeFile('next/index.json',JSON.stringify(cache));
    await writeFile('next/digest',digest);
    const changed=!!process.env.FORCE_REFRESH||String(await cached('last/digest'))!==digest;
    await appendFile(process.env.GITHUB_OUTPUT,'changed='+changed+'\n');
    notes.push(changed?'Prepared Pages artifact.':'No public changes.');
  }finally{
    await summary(['## Notion movie check',...notes,'',
      ...(diagnostic?['- Films found — '+counts.films,'- Archived films — '+counts.watched]:[]),
      '- Archived films rated 7–10 — '+counts.eligible,
      '- Usable images — '+counts.images,'- Missing images — '+counts.missing,
      '- Bookmark previews without usable source images — '+counts.bookmarks,
      '- Cached images — '+counts.cached,'- Duplicate entries skipped — '+counts.duplicates,
      '- Unrecognized rating formats — '+counts.invalid].join('\n'));
  }
}
export async function main(diagnostic){
  try{await run(diagnostic)}
  catch(e){
    await summary('**Stopped.** '+(e.safe?e.message:'Unexpected data or processing error. Check mappings, permissions and image formats.'));
    process.exitCode=1;
  }
}
if(import.meta.main)await main(false);
