// Browser QA: synthetic fixture only; all external network requests blocked.
import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import assert from 'node:assert/strict';
const root=resolve('public'),out=resolve('qa-artifacts');
await mkdir(out,{recursive:true});
const server=createServer(async(req,res)=>{
 try{
  const path=new URL(req.url,'http://localhost').pathname;
  const file=resolve(root,'.'+(path==='/'?'/index.html':path));
  if(!file.startsWith(root+'/')){res.writeHead(403);res.end();return;}
  const bytes=await readFile(file);
  res.writeHead(200,{'content-type':({'html':'text/html','svg':'image/svg+xml','js':'text/javascript','css':'text/css'})[extname(file).slice(1)]||'application/octet-stream'});res.end(bytes);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const id='11111111-1111-4111-8111-111111111111';
const previewId='22222222-2222-4222-8222-222222222222';
const deniedId='33333333-3333-4333-8333-333333333333';
const malformedId='44444444-4444-4444-8444-444444444444';
const project={id,title:'Fixture episode — synthetic QA',status:'completed',episode_number:1,created_at:1700000000,updated_at:1700000000,duration_seconds:45,language:'en',style:'anime'};
const browser=await chromium.launch({headless:true});
try{
 for(const width of [390,768,1440]){
  const ctx=await browser.newContext({viewport:{width,height:900},deviceScaleFactor:1});
  const page=await ctx.newPage(),errors=[],writes=[],previewReads=[];
  page.on('pageerror',e=>errors.push(e.message));
  await ctx.addInitScript(()=>localStorage.setItem('facelesslab_token','fixture-only'));
  await ctx.route('**/*',async route=>{
   const url=new URL(route.request().url());
   if(url.origin===origin)return route.continue();
   if(url.hostname!=='facelesslab-api.joshdrn18.workers.dev')return route.abort();
   const method=route.request().method(),path=url.pathname;
   const headers={'access-control-allow-origin':origin,'access-control-allow-methods':'GET,POST,OPTIONS','access-control-allow-headers':'authorization,content-type','content-type':'application/json'};
   if(method==='OPTIONS')return route.fulfill({status:204,headers,body:''});
   if(method!=='GET'){writes.push(method+' '+path);return route.fulfill({status:405,headers,body:'{"ok":false}'});}
   if(path.startsWith('/api/video-backups/')){
    previewReads.push({path,authorization:route.request().headers().authorization||null});
    if(route.request().headers().authorization!=='Bearer fixture-only')return route.fulfill({status:401,headers,body:'{"ok":false}'});
    const mediaHeaders={...headers,'content-type':'video/mp4','access-control-expose-headers':'content-length,x-video-title,content-type','x-video-title':'Synthetic%20preview'};
    if(path==='/api/video-backups/'+previewId){
     // Synthetic non-playable bytes deliberately exercise authenticated delivery,
     // not video decoding or visual quality. Never expose actual saved media.
     const body=Buffer.from('00000018667479706d703432000000006d70343269736f6d','hex');
     return route.fulfill({status:200,headers:{...mediaHeaders,'content-length':String(body.length)},body});
    }
    if(path==='/api/video-backups/'+malformedId)return route.fulfill({status:200,headers:{...mediaHeaders,'content-type':'text/plain','content-length':'4'},body:'test'});
    return route.fulfill({status:404,headers,body:'{"ok":false}'});
   }
   let payload={ok:true};
   if(path==='/api/me')payload={ok:true,user:{email:'fixture@example.test',display_name:'QA Fixture',role:'user'},points:0};
   else if(path==='/api/projects')payload={ok:true,projects:[project]};
   else if(path==='/api/projects/'+id+'/pipeline')payload={ok:true,profile:'project-pipeline-v2',project,records:[{stage:'voice',status:'completed',count:1}],checked_at:'2026-12-09T12:00:00Z',note:'Stored generation attempts; not current asset readiness.'};
   else if(path==='/api/projects/'+id+'/script')payload={ok:true,status:'empty',script:null};
   else if(path==='/api/production/schedules')payload={ok:true,schedules:[]};
   else if(path==='/api/video-backups')payload={ok:true,backups:[],count:0,listed_bytes:0,truncated:false};
   else if(path==='/api/publishing/connections')payload={ok:true,connections:[],configured:{}};
   else if(path==='/api/publishing/jobs')payload={ok:true,jobs:[]};
   else if(path==='/api/publishing/channel-summary')payload={ok:true,profile:'channel-summary-v2',channels:[],unassigned_jobs:[],unassigned_schedules:[]};
   else if(path==='/api/profile/avatar')return route.fulfill({status:404,headers,body:'{"ok":false}'});
   else if(path==='/api/content/backlog')payload={ok:true,items:[]};
   else return route.fulfill({status:404,headers,body:'{"ok":false,"error":"Fixture unavailable"}'});
   return route.fulfill({status:200,headers,body:JSON.stringify(payload)});
  });
  try{
   await page.goto(origin,{waitUntil:'domcontentloaded'});
   await page.locator('#flOfficeRecent').getByText(project.title,{exact:true}).waitFor();
   assert.equal(await page.locator('.side').isVisible(),true,'Navigation missing at '+width);
   assert.equal(await page.locator('.nav a[data-view="overview"]').getAttribute('aria-current'),'page');
   await page.locator('#flPipelineProject').selectOption(id);
   await page.locator('#flPipelineRefresh').click();
   await page.locator('#flPipelineStages').getByText('completed · 1',{exact:true}).waitFor();
   await page.screenshot({path:out+'/overview-'+width+'.png',fullPage:true});
   const checkOverflow=async(label)=>{const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);assert.ok(overflow<=2,label+' horizontal overflow '+overflow+'px at '+width);};
   await checkOverflow('Overview');
   await page.locator('.nav a[data-view="create"]').click();
   await page.locator('#topic').waitFor({state:'visible'});
   await checkOverflow('Create');
   await page.locator('.nav a[data-view="projects"]').click();
   await page.locator('#projectList').getByText(project.title,{exact:true}).waitFor();
   await checkOverflow('Projects');
   await page.locator('.nav a[data-view="library"]').click();
   await page.locator('#videoLibrary').waitFor({state:'visible'});
   await checkOverflow('Library');
   await page.locator('.nav a[data-view="overview"]').click();
   await page.locator('#flOfficeTitle').waitFor({state:'visible'});
   // Exercise a fresh authenticated deep link and history/hash consumption.
   await page.goto(origin+'/#library/preview/'+previewId,{waitUntil:'domcontentloaded'});
   await page.locator('#flMediaDialog').waitFor({state:'visible'});
   await page.locator('#flMediaTitle').getByText('Synthetic preview',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>location.hash),'#library');
   assert.equal(await page.locator('#flMediaVideo').evaluate(v=>v.autoplay),false);
   assert.equal(await page.locator('#flMediaVideo').evaluate(v=>v.paused),true);
   assert.ok((await page.locator('#flMediaVideo').getAttribute('src')).startsWith('blob:'));
   assert.equal(await page.locator('#flMediaReviewGuide').count(),1);
   assert.deepEqual(previewReads,[{path:'/api/video-backups/'+previewId,authorization:'Bearer fixture-only'}]);
   await page.locator('#flMediaClose').click();
   await page.locator('#flMediaDialog').waitFor({state:'hidden'});
   assert.equal(await page.locator('#flMediaVideo').getAttribute('src'),null);
   // A denied or malformed media object must never become a playable URL.
   await page.evaluate(id=>location.hash='#library/preview/'+id,deniedId);
   await page.locator('#flMediaNotice').getByText('Cloud preview unavailable.',{exact:true}).waitFor();
   assert.equal(await page.locator('#flMediaVideo').getAttribute('src'),null);
   await page.locator('#flMediaClose').click();
   await page.evaluate(id=>location.hash='#library/preview/'+id,malformedId);
   await page.locator('#flMediaNotice').getByText('Cloud preview metadata invalid.',{exact:true}).waitFor();
   assert.equal(await page.locator('#flMediaVideo').getAttribute('src'),null);
   await page.locator('#flMediaClose').click();
   const before=previewReads.length;
   await page.evaluate(()=>location.hash='#library/preview/invalid-id');
   await page.waitForFunction(()=>document.querySelector('.main').dataset.view==='overview');
   assert.equal(previewReads.length,before);
   assert.deepEqual(writes,[],'Unexpected write requests during navigation');
   assert.deepEqual(errors,[],'Uncaught browser errors');
   console.log(JSON.stringify({width,viewportNavigation:true,pipelineFixture:true,overflowChecks:4,authenticatedPreviewRoute:true,previewDeniedAndMalformed:true,previewNoAutoplay:true,syntheticBytesOnly:true,noExternalWrites:true}));
  }catch(error){await page.screenshot({path:out+'/failure-'+width+'.png',fullPage:true}).catch(()=>{});throw error;}
  finally{await ctx.close();}
 }
}finally{await browser.close();await new Promise(r=>server.close(r));}
