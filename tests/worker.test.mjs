import test from 'node:test';
import assert from 'node:assert/strict';
import handler, {collect, discussion, feedbackState, githubClient, hasSubstantiveChange, issues, pages, scheduledRun, source, ROOT} from '../worker/collector.js';
const checked='2026-11-12T04:00:00.000Z';
const registry={account:'xudukongju',timezone:'Asia/Shanghai',projects:[{id:'test',repo:'xudukongju/test',discussions:[{repo:'someone/public',number:1,channel:'test'}]}],followups:[]};
const ledger={entries:[]};
const empty={schema:1,generated_at:'2026-11-12T03:00:00.000Z',projects:[],releases:[],followups:[],history:[{at:'2026-11-12T03:00:00.000Z',project:'test',stars:1,forks:0}]};
const end={hasNextPage:false,endCursor:null};
const node={title:'Discussion',url:'https://github.com/someone/public/discussions/1',updatedAt:checked,upvoteCount:1,comments:{nodes:[],pageInfo:end}};
async function api(path){
 if(path==='graphql') return {data:{repository:{isPrivate:false,discussion:node}}};
 if(path==='repos/xudukongju/test') return {private:false,stargazers_count:2,forks_count:0,subscribers_count:1,archived:false,pushed_at:checked};
 return [];
}
function kv(initial={}){
 const m=new Map(Object.entries(initial));
 const puts=[];
 return {
  puts,
  get:async k=>m.get(k)??null,
  put:async(k,v)=>{puts.push(k);m.set(k,JSON.parse(v));}
 };
}
function fakeFetch(url){
 if(url.startsWith(ROOT)) return Promise.resolve(Response.json({'registry.json':registry,'releases.json':ledger,'snapshot.json':empty}[url.slice(ROOT.length)]));
 return api(url.slice('https://api.github.com/'.length)).then(Response.json);
}
test('full collection preserves history and original contracts',async()=>{
 const r=await collect(registry,ledger,empty,api,checked);
 assert.equal(r.collector,'cloudflare-cron');assert.equal(r.history.length,2);assert.equal(r.projects[0].metrics.value.stargazers_count,2);
 assert.equal(r.projects[0].promotions[0].value.comment_count,0);assert.equal(r.projects[0].issues.ok,true);
});
test('collect runs multiple projects in parallel via Promise.all',async()=>{
 const twoProjects={...registry,projects:[{id:'a',repo:'xudukongju/a'},{id:'b',repo:'xudukongju/b'}]};
 let inflight=0, maxInflight=0;
 const r=await collect(twoProjects,ledger,empty,async path=>{
  if(path==='repos/xudukongju/a'||path==='repos/xudukongju/b'){
   inflight++;maxInflight=Math.max(maxInflight,inflight);
   await new Promise(res=>setTimeout(res,20));
   inflight--;
   return {private:false,stargazers_count:1,forks_count:0,subscribers_count:0,archived:false,pushed_at:checked};
  }
  return [];
 },checked);
 assert.equal(r.projects.length,2);
 assert.equal(maxInflight,2);
});
test('source failure retains old observation, never exposes arbitrary errors',async()=>{
 const r=await source({observed_at:'old',value:7},()=>{throw Error('secret')},checked);
 assert.equal(r.value,7);assert.equal(r.observed_at,'old');assert.equal(r.ok,false);assert.ok(!JSON.stringify(r).includes('secret'));
});
test('rate limit 429 and X-RateLimit-Remaining=0 are surfaced with safe message',async()=>{
 const client429=githubClient('test-secret',async()=>new Response('secret body',{status:429,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1700000000'}}));
 await assert.rejects(()=>client429('repos/a/b'),/rate limit exceeded.*HTTP 429/i);
 const src429=await source({observed_at:'old',value:7},()=>client429('repos/a/b'),checked);
 assert.equal(src429.ok,false);assert.match(src429.error,/限流/);assert.ok(!src429.error.includes('secret'));
 const client403=githubClient('test-secret',async()=>new Response('',{status:403,headers:{'x-ratelimit-remaining':'0'}}));
 await assert.rejects(()=>client403('repos/a/b'),/rate limit exceeded.*HTTP 403/i);
});
test('feedbackState classifies completed closed issues as resolved',async()=>{
 assert.equal(feedbackState('visitor',[],'xudukongju',true,'completed'),'resolved');
 assert.equal(feedbackState('visitor',[],'xudukongju',true,'not_planned'),'closed');
 assert.equal(feedbackState('visitor',[],'xudukongju',true),'closed');
 const list=await issues(async()=>[{html_url:'https://github.com/x/y/issues/1',title:'Fixed',user:{login:'visitor'},created_at:checked,updated_at:checked,state:'closed',state_reason:'completed',comments:0,number:1}],'x/y','xudukongju');
 assert.equal(list[0].state,'resolved');
});
test('private repositories are never enumerated',async()=>{
 const paths=[];const r=await collect({...registry,projects:[{id:'test',repo:'xudukongju/test'}]},ledger,empty,async p=>{paths.push(p);return {private:true}},checked);
 assert.deepEqual(paths,['repos/xudukongju/test']);assert.equal(r.projects[0].issues.value,null);assert.equal(r.projects[0].releases.ok,false);
});
test('REST pagination reads next page',async()=>assert.equal((await pages(async p=>p.endsWith('page=1')?Array(100).fill(1):[2],'repos/a/b/issues')).length,101));
test('GraphQL repeated cursor fails rather than truncating',async()=>{
 await assert.rejects(()=>discussion(async()=>({data:{repository:{isPrivate:false,discussion:{...node,comments:{nodes:[],pageInfo:{hasNextPage:true,endCursor:'same'}}}}}}),registry.projects[0].discussions[0],'xudukongju'),/cursor/);
});
test('GraphQL reads paginated replies and marks new external reply',async()=>{
 let calls=0;
 const c={id:'id',url:'https://github.com/comment',bodyText:'help',createdAt:'2026-11-11',author:{login:'visitor'},replies:{nodes:[{author:{login:'xudukongju'},createdAt:'2026-11-12'}],pageInfo:{hasNextPage:true,endCursor:'next'}}};
 const result=await discussion(async(_p,q)=>{calls++;return q.includes('node(id:')?{data:{node:{replies:{nodes:[{author:{login:'visitor'},createdAt:'2026-11-13'}],pageInfo:end}}}}:{data:{repository:{isPrivate:false,discussion:{...node,comments:{nodes:[c],pageInfo:end}}}}}},registry.projects[0].discussions[0],'xudukongju');
 assert.equal(calls,2);assert.equal(result.comment_count,3);assert.equal(result.comments[0].state,'needs_reply');
});
test('credentials stay in fixed official API headers',async()=>{
 let calls=0;const client=githubClient('test-secret',async(url,opts)=>{calls++;assert.equal(url,'https://api.github.com/graphql');assert.equal(opts.headers.Authorization,'Bearer test-secret');assert.equal(opts.redirect,'manual');return Response.json({data:{}})});
 await client('graphql','query{viewer{login}}');await assert.rejects(()=>client('https://evil.test'),/path/);assert.equal(calls,1);
});
test('scheduled run publishes snapshot and health; no token exposed',async()=>{
 const env={OBSERVATORY:kv(),GITHUB_READ_TOKEN:'test-secret'};
 await scheduledRun({scheduledTime:Date.parse(checked)},env,fakeFetch,{now:checked,retryDelayMs:0});
 assert.equal((await env.OBSERVATORY.get('health')).status,'ok');assert.equal((await env.OBSERVATORY.get('snapshot')).history.length,2);
 assert.ok(!JSON.stringify(await env.OBSERVATORY.get('snapshot')).includes('test-secret'));
});
test('scheduled run retries transient GitHub raw config failure once',async()=>{
 let registryAttempts=0;
 const flakyFetch=url=>{
  if(url===ROOT+'registry.json'&&registryAttempts++===0) return Promise.resolve(new Response('',{status:502}));
  return fakeFetch(url);
 };
 const env={OBSERVATORY:kv(),GITHUB_READ_TOKEN:'test-secret'};
 await scheduledRun({scheduledTime:Date.parse(checked)},env,flakyFetch,{now:checked,retryDelayMs:0});
 assert.equal(registryAttempts,2);
 assert.equal((await env.OBSERVATORY.get('health')).status,'ok');
});
test('scheduled run skips redundant KV snapshot write when unchanged within freshness window, but still updates health',async()=>{
 const initial=await collect(registry,ledger,empty,api,checked);
 const store=kv({snapshot:initial});
 const env={OBSERVATORY:store,GITHUB_READ_TOKEN:'test-secret'};
 const fifteenMinLater='2026-11-12T04:15:00.000Z';
 await scheduledRun({scheduledTime:Date.parse(fifteenMinLater)},env,fakeFetch,{now:fifteenMinLater,retryDelayMs:0});
 assert.deepEqual(store.puts,['health']);
 const health=await env.OBSERVATORY.get('health');
 assert.equal(health.status,'ok');
 assert.equal(health.attempted_at,fifteenMinLater);
 assert.equal(health.snapshot_at,checked);
 assert.equal(health.snapshot_unchanged,true);
 assert.equal(hasSubstantiveChange(initial,await collect(registry,ledger,initial,api,fifteenMinLater)),false);

 // Past 30-minute reuse window, writes snapshot again to keep freshness under 45 minutes.
 const thirtyOneMinLater='2026-11-12T04:31:00.000Z';
 await scheduledRun({scheduledTime:Date.parse(thirtyOneMinLater)},env,fakeFetch,{now:thirtyOneMinLater,retryDelayMs:0});
 assert.deepEqual(store.puts,['health','snapshot','health']);
 assert.equal((await env.OBSERVATORY.get('health')).snapshot_at,thirtyOneMinLater);
 assert.equal((await env.OBSERVATORY.get('health')).snapshot_unchanged,false);
});
test('missing authorization retains snapshot, and normal handler ignores execution context',async()=>{
 const env={OBSERVATORY:kv({snapshot:empty})};
 await assert.rejects(()=>handler.scheduled({scheduledTime:Date.now()},env,{waitUntil(){}}));
 assert.equal((await env.OBSERVATORY.get('health')).status,'awaiting_authorization');assert.deepEqual(await env.OBSERVATORY.get('snapshot'),empty);
});
test('partial failure is visible and preserves source values',async()=>{
 const old=await collect(registry,ledger,empty,api,checked);const env={OBSERVATORY:kv({snapshot:old}),GITHUB_READ_TOKEN:'test-secret'};
 await assert.rejects(()=>scheduledRun({scheduledTime:Date.now()},env,async(url)=>url.endsWith('/graphql')?new Response('',{status:403}):fakeFetch(url),{retryDelayMs:0}));
 assert.equal((await env.OBSERVATORY.get('health')).status,'partial_failure');
 const p=(await env.OBSERVATORY.get('snapshot')).projects[0].promotions[0];assert.equal(p.ok,false);assert.equal(p.observed_at,checked);assert.equal(p.value.comment_count,0);
});
test('public handler offers no remote trigger or secret endpoint',async()=>{
 const env={OBSERVATORY:kv({snapshot:empty})};
 assert.equal((await handler.fetch(new Request('https://x/snapshot',{method:'POST'}),env)).status,405);
 assert.equal((await handler.fetch(new Request('https://x/trigger'),env)).status,404);
 assert.deepEqual(await (await handler.fetch(new Request('https://x/snapshot'),env)).json(),empty);
});
test('real scheduled handler accepts Cloudflare ExecutionContext',async()=>{
 const original=globalThis.fetch;globalThis.fetch=fakeFetch;
 const env={OBSERVATORY:kv(),GITHUB_READ_TOKEN:'test-secret'};
 try{await handler.scheduled({scheduledTime:Date.now()},env,{waitUntil(){}});assert.equal((await env.OBSERVATORY.get('health')).status,'ok')}finally{globalThis.fetch=original}
});

test('redirect responses are rejected without forwarding credentials',async()=>{
 let calls=0;const client=githubClient('test-secret',async(_url,opts)=>{calls++;assert.equal(opts.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://elsewhere.example'}})});
 await assert.rejects(()=>client('repos/a/b'),/HTTP 302/);assert.equal(calls,1);
});
