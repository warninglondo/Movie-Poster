import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,copyFile,readdir,rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import sharp from 'sharp';
import {fields,rating,parseName,values,rows,schema} from '../scripts/notion.mjs';
import {extract,publicIP,optimize} from '../scripts/images.mjs';
import {run} from '../scripts/sync-notion.mjs';
// Keep mock names independent of the user's configured property labels.
Object.assign(fields,{media:['Media Type'],status:['Resource Status'],rating:['Rating'],name:['Display Name'],files:[]});
const prop=(type,value)=>({type,[type]:value});
const file=url=>({external:{url}});
const page=(results,next_cursor=null)=>({results,next_cursor,has_more:!!next_cursor});
const image=url=>({type:'image',image:file(url)});
const properties={'Media Type':{type:'select'},'Resource Status':{type:'status'},Rating:{type:'formula'},'Display Name':{type:'formula'}};
const movie=(id,score,media='Film',status='Archived')=>({id,last_edited_time:'yesterday',properties:{
  'Media Type':prop('select',{name:media}),'Resource Status':prop('status',{name:status}),
  Rating:prop('formula',prop('string',score)), 'Display Name':prop('formula',prop('string',id.split('-')[0]+' (2026)'))}});
test('rating and formula/rollup parsing',()=>{
  for(const n of [8,8.5,9,10])for(const v of [n,'★ '+n,'★ '+n+'/10'])assert.equal(rating(v),n);
  assert.equal(rating(null),null);
  assert.ok(Number.isNaN(rating('★ 7/8')));
  assert.deepEqual(values(prop('rollup',prop('array',[prop('number',9)]))),[9]);
  assert.throws(()=>values(prop('formula',prop('boolean',true))));
  assert.throws(()=>schema({},()=>{}));
});
test('final year and punctuation',()=>{
  assert.equal(parseName('DUNE: PART THREE (2026)').title,'Dune: Part Three');
  assert.equal(parseName('2001: A SPACE ODYSSEY (1968)').title,'2001: A Space Odyssey');
  assert.equal(parseName('AMÉLIE (CUT) (2001)').title,'Amélie (Cut)');
  assert.throws(()=>parseName('NO YEAR'));
});
test('partition incomplete queries',async()=>{
  let calls=0;
  const api=async()=>++calls===1?{request_status:{type:'incomplete'}}:page([calls]);
  const result=await Array.fromAsync(rows({api,source:'fake'},schema(properties,()=>{}),true));
  assert.deepEqual(result,[2,3]);
});
test('nested pagination, signed files, fallback order and bookmarks',async()=>{
  const row={id:'a',properties:{Photos:{files:[file('property')]}},cover:file('cover')};
  const api=async path=>path.includes('start_cursor')?page([{type:'image',image:{file:{url:'signed'}}}]):
    path.includes('/a/')?page([{type:'toggle',id:'b',has_children:true}]):page([{type:'bookmark'}],'cursor');
  const files=[{name:'Photos'}];
  for(const target of ['signed','property','cover',undefined]){
    const result=await extract(api,row,files,async url=>url===target?url:undefined);
    assert.equal(result.data,target);
    assert.ok(result.bookmark);
  }
});
test('local network and non-image rejection',async()=>{
  for(const ip of ['127.0.0.1','169.254.169.254','10.2.1.1','::1','::ffff:127.0.0.1','fc00::1'])assert.equal(publicIP(ip),false);
  assert.equal(publicIP('1.1.1.1'),true);
  await assert.rejects(optimize(Buffer.from('not an image')));
});
test('mock build, sorting, deduplication, privacy, caching, deletion and empty guard',async()=>{
  const root=process.cwd(),dir=await mkdtemp(tmpdir()+'/movies-');
  for(const file of ['index.html','script.js','style.css'])await copyFile(file,dir+'/'+file);
  const bytes=await optimize(await sharp({create:{width:320,height:180,channels:3,background:'white'}}).png().toBuffer());
  const meta=await sharp(bytes).metadata();
  assert.deepEqual([meta.width,meta.height,meta.format],[320,180,'webp']);
  let list=[movie('B','★ 8.5/10'),movie('A','8.5'),movie('C','10'),movie('C-duplicate','9'),
    movie('D','7.9'),movie('E',null),movie('F','10','Website'),movie('G','10','Film','Saved'),movie('H','11')];
  let downloads=0;
  const api=async(path,body)=>{
    if(path==='users/me')return {};
    if(path==='source')return {properties};
    if(path.startsWith('blocks/'))return page([image('private')]);
    assert.ok(path.includes('filter_properties'));
    return body.start_cursor?page(list.slice(2)):page(list.slice(0,2),'second');
  };
  const build=()=>run(false,{api,source:'source'},async()=>{downloads++;return bytes});
  try{
    process.chdir(dir);
    process.env.GITHUB_STEP_SUMMARY=dir+'/summary';
    process.env.GITHUB_OUTPUT=dir+'/output';
    delete process.env.ALLOW_EMPTY;delete process.env.FORCE_REFRESH;
    await build();
    const json=async()=>JSON.parse(await readFile('dist/movies.json'));
    assert.deepEqual((await json()).map(m=>m.title),['C','A','B']);
    assert.deepEqual(Object.keys((await json())[0]),['title','year','image']);
    assert.deepEqual((await readdir('dist')).sort(),['images','index.html','movies.json','script.js','style.css']);
    await rename('next','last');await rename('dist','old');
    list=list.slice(0,1);await build();
    assert.equal(downloads,1);assert.equal((await json()).length,1);
    list=[];await assert.rejects(build(),/Zero eligible/);
    process.env.ALLOW_EMPTY='true';await build();assert.deepEqual(await json(),[]);
  }finally{process.chdir(root)}
});
