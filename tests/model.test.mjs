import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {states,total,downloads,sources,projectExternalIssues,externalIssuesSummary,projectTraffic,trafficSummary,projectNpm,npmSummary,projectDistributions,distributionSummary,chartScale,freshness,formatAge,slimSnapshotForCache,nextPollDelay,feedback,safeUrl,escapeHtml,validate} from '../dist/model.js';
import {filterExternalReferrers,normalizeRepoTraffic,syncTraffic} from '../scripts/sync-traffic.mjs';
import os from 'node:os';
import path from 'node:path';
const p={metrics:{ok:true,value:{stargazers_count:0}},releases:{ok:true,value:[]},issues:{ok:true,value:[]},promotions:[]};
test('zero is data; absent metrics are unknown',()=>{assert.equal(total([p],'stargazers_count'),0);assert.equal(total([p,{}],'stargazers_count'),null);assert.equal(downloads(p),0);assert.equal(downloads({}),null)});
test('stale and partial failures remain visible',()=>{let d={generated_at:'2026-01-01T00:00:00Z',projects:[p]};assert.equal(freshness(d,Date.parse('2026-01-01T00:46:00Z')).stale,true);assert.equal(freshness(d,Date.parse('2026-01-01T00:30:00Z')).stale,false);d.projects=[{...p,issues:{ok:false,value:[]}}];assert.equal(freshness(d).failed.length,1)});
test('public untrusted content cannot become markup or executable URLs',()=>{assert.equal(safeUrl('javascript:alert(1)'),'#');assert.equal(escapeHtml('<img onerror="x">'),'&lt;img onerror=&quot;x&quot;&gt;');assert.equal(safeUrl('https://github.com/x'),'https://github.com/x')});
test('feedback merges issue and promotion comments',()=>{assert.equal(feedback({...p,id:'x',issues:{value:[{id:1}]},promotions:[{value:{comments:[{id:2}]}}]}).length,2)});
test('malformed snapshot rejected',()=>{assert.throws(()=>validate({projects:[]}));assert.throws(()=>validate(null))});
test('resolved state label exists and cache slimming strips history',()=>{
  assert.equal(states.resolved,'已解决');
  const full={schema:1,generated_at:'2026-11-30T12:15:21.426Z',projects:[p],releases:[],followups:[],history:[{at:'2026-11-30T12:00:00Z',project:'x',stars:1,forks:0}]};
  const slim=slimSnapshotForCache(full);
  assert.deepEqual(slim.history,[]);
  assert.equal(full.history.length,1);
  assert.doesNotThrow(()=>validate(slim));
});
test('poll backoff escalates 60s -> 120s -> 300s and resets on success',()=>{
  assert.equal(nextPollDelay(0),60000);
  assert.equal(nextPollDelay(1),120000);
  assert.equal(nextPollDelay(2),300000);
  assert.equal(nextPollDelay(5),300000);
});
test('formatAge produces readable minute/hour/day lag strings',()=>{
  assert.equal(formatAge(0.4),'不足 1 分钟前');
  assert.equal(formatAge(15),'15 分钟前');
  assert.equal(formatAge(125),'2 小时 5 分钟前');
  assert.equal(formatAge(19 * 1440),'19 天前');
  assert.equal(formatAge(NaN),'未知时间');
});
test('npmSummary and distribution helpers preserve unknown vs zero and merge live npm status',()=>{
  const p1={
    ...p,id:'ctx',title:'ctx-surgeon',
    package_metrics:[{key:'npm:ctx-surgeon',ecosystem:'npm',name:'ctx-surgeon',ok:true,observed_at:'2026-12-09T04:00:00Z',value:{ecosystem:'npm',name:'ctx-surgeon',published:true,latest_version:'0.2.0',downloads_7d:495,downloads_30d:600,url:'https://www.npmjs.com/package/ctx-surgeon'}}],
    distribution_status:[
      {key:'r/a#1',kind:'github_pr',label:'a#1',ok:true,value:{state:'open',comments:1,review_comments:0,url:'https://github.com/r/a/pull/1'}},
      {key:'r/b#2',kind:'github_pr',label:'b#2',ok:true,value:{state:'merged',comments:2,review_comments:1,url:'https://github.com/r/b/pull/2'}},
      {key:'registry:npm',kind:'registry',channel:'npm',label:'npm',static:true,ok:true,value:{state:'published',url:'https://www.npmjs.com/package/ctx-surgeon'}}
    ]
  };
  const p2={
    ...p,id:'pw',title:'policywhy',
    package_metrics:[{key:'npm:policywhy',ecosystem:'npm',name:'policywhy',ok:true,observed_at:'2026-12-09T04:00:00Z',value:{ecosystem:'npm',name:'policywhy',published:false,latest_version:null,downloads_7d:0,downloads_30d:0,url:'https://www.npmjs.com/package/policywhy'}}],
    distribution_status:[]
  };
  const sum=npmSummary([p1,p2]);
  assert.equal(sum.downloads7d,495);
  assert.equal(sum.downloads30d,600);
  assert.equal(sum.publishedCount,1);
  assert.equal(sum.totalCount,2);
  assert.equal(sum.hasFailure,false);
  const dsum=distributionSummary([p1,p2]);
  assert.equal(dsum.merged,1);
  assert.equal(dsum.open,1);
  assert.equal(dsum.closed,0);
  // Deduplicates registry:npm and enriches with live version
  const p1Dists=projectDistributions(p1);
  assert.equal(p1Dists.filter(d=>d.channel==='npm').length,1);
  assert.equal(p1Dists.find(d=>d.channel==='npm').label,'npm v0.2.0');
  // Static channels excluded from sources(), live package/PR included with formatted labels
  const p1Sources=sources(p1);
  assert.equal(p1Sources.length,3+1+2);
  assert.ok(p1Sources.some(s=>s.name==='npm · ctx-surgeon'));
  assert.ok(p1Sources.some(s=>s.name==='外部 PR · a#1'));
  // Missing value produces null total, not fabricated 0
  const broken={...p,id:'bad',package_metrics:[{key:'npm:x',ecosystem:'npm',name:'x',ok:false,value:null}]};
  assert.equal(npmSummary([p1,broken]).downloads7d,null);
  assert.equal(freshness({generated_at:'2026-12-09T04:00:00Z',projects:[broken]},Date.parse('2026-12-09T04:05:00Z')).failed.length,1);
  assert.equal(projectNpm(p2).published,false);
});
test('chartScale never produces duplicate Y-axis ticks across zero, small, and large series',()=>{
  assert.deepEqual(chartScale([]),{minVal:0,mid:1,maxVal:2});
  assert.deepEqual(chartScale([0,0]),{minVal:0,mid:1,maxVal:2});
  assert.deepEqual(chartScale([0,1]),{minVal:0,mid:1,maxVal:2});
  assert.deepEqual(chartScale([1,2]),{minVal:0,mid:1,maxVal:2});
  assert.deepEqual(chartScale([0,3]),{minVal:0,mid:2,maxVal:3});
  assert.deepEqual(chartScale([0,4]),{minVal:0,mid:2,maxVal:4});
  assert.deepEqual(chartScale([100,507]),{minVal:0,mid:254,maxVal:507});
  for(const peak of [0,1,2,3,4,5,9,10,99,100,1000]){
    const {minVal,mid,maxVal}=chartScale([0,peak]);
    assert.equal(minVal,0);
    assert.ok(maxVal>=2,`maxVal must be >= 2 for peak=${peak}`);
    assert.ok(mid>minVal&&mid<maxVal,`ticks must be strictly distinct for peak=${peak}: 0 < ${mid} < ${maxVal}`);
  }
});
test('dist/app.js uses chartScale, honest metric defaults, and unambiguous copy',()=>{
  const appSrc=fs.readFileSync(new URL('../dist/app.js',import.meta.url),'utf8');
  const htmlSrc=fs.readFileSync(new URL('../dist/index.html',import.meta.url),'utf8');
  assert.ok(appSrc.includes('chartScale('),'dist/app.js must compute Y-axis via chartScale');
  assert.ok(!appSrc.includes('Math.max(1,'),'dist/app.js must not clamp chart maxVal to 1');
  assert.ok(appSrc.includes('上游已合入 / 已提交待审'),'PR metric card subtitle must be unambiguous');
  assert.ok(!appSrc.includes('已合入 / 待审中'),'ambiguous PR card subtitle must be removed');
  assert.ok(appSrc.includes('含发版与镜像脉冲，非独立用户'),'demoted npm secondary line must include honest caveat');
  assert.ok(appSrc.includes("chartMetric='stars'"),'trend chart must default to honest GitHub Stars metric');
  assert.ok(htmlSrc.includes('id="strategy-banner"'),'index.html must include strategy banner mount point');
  assert.ok(htmlSrc.includes('id="npm-secondary-strip"'),'index.html must include demoted npm secondary strip');
});
test('externalIssues and traffic helpers strictly distinguish 0 from unknown (null)',()=>{
  const pZero={
    ...p,id:'a',
    issues:{ok:true,value:[{author:'xudukongju',title:'self note'}]},
    traffic:{views_14d:0,uniques_14d:0,referrers_14d:[],external_referrers_14d:[]}
  };
  const pWithExt={
    ...p,id:'b',
    issues:{ok:true,value:[{author:'visitor1',title:'bug'},{author:'xudukongju',title:'plan'},{author:'visitor2',title:'feat'}]},
    traffic:{
      views_14d:12,uniques_14d:8,
      referrers_14d:[
        {referrer:'github.com',count:4,uniques:3},
        {referrer:'news.ycombinator.com',count:5,uniques:4},
        {referrer:'lobste.rs',count:2,uniques:2}
      ],
      external_referrers_14d:[
        {referrer:'news.ycombinator.com',count:5,uniques:4},
        {referrer:'lobste.rs',count:2,uniques:2}
      ]
    }
  };
  const pUnknown={...p,id:'c',issues:{ok:false,value:null},traffic:null};
  assert.equal(projectExternalIssues(pZero,'xudukongju'),0);
  assert.equal(projectExternalIssues(pWithExt,'xudukongju'),2);
  assert.equal(projectExternalIssues(pUnknown,'xudukongju'),null);
  assert.deepEqual(externalIssuesSummary([pZero,pWithExt],'xudukongju'),{count:2,hasMissing:false});
  assert.deepEqual(externalIssuesSummary([pZero,pUnknown],'xudukongju'),{count:null,hasMissing:true});

  assert.equal(projectTraffic(pUnknown),null);
  const sumKnown=trafficSummary([pZero,pWithExt]);
  assert.equal(sumKnown.views14d,12);
  assert.equal(sumKnown.uniques14d,8);
  assert.equal(sumKnown.externalReferrerDomains,2);
  assert.equal(sumKnown.externalReferrerUniques,6);
  assert.equal(sumKnown.externalReferrerList[0].referrer,'news.ycombinator.com');
  const sumPartial=trafficSummary([pZero,pUnknown]);
  assert.equal(sumPartial.views14d,null);
  assert.equal(sumPartial.uniques14d,null);
  assert.equal(sumPartial.externalReferrerDomains,null);
  assert.equal(sumPartial.syncedCount,1);
  assert.equal(sumPartial.missingCount,1);
});
test('sync-traffic filters github.com and raw.githubusercontent.com and writes data/traffic.json',()=>{
  const filtered=filterExternalReferrers([
    {referrer:'github.com',count:10,uniques:5},
    {referrer:'RAW.GITHUBUSERCONTENT.COM',count:2,uniques:1},
    {referrer:'news.ycombinator.com',count:30,uniques:25}
  ]);
  assert.deepEqual(filtered,[{referrer:'news.ycombinator.com',count:30,uniques:25}]);
  const norm=normalizeRepoTraffic({count:7,uniques:4},[
    {referrer:'github.com',count:2,uniques:2},
    {referrer:'reddit.com',count:5,uniques:3}
  ]);
  assert.equal(norm.views_14d,7);
  assert.equal(norm.uniques_14d,4);
  assert.equal(norm.referrers_14d.length,2);
  assert.deepEqual(norm.external_referrers_14d,[{referrer:'reddit.com',count:5,uniques:3}]);

  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'obs-traffic-'));
  try{
    fs.mkdirSync(path.join(tmp,'data'));
    fs.writeFileSync(path.join(tmp,'data','registry.json'),JSON.stringify({
      schema:1,account:'xudukongju',timezone:'Asia/Shanghai',
      projects:[{id:'p1',repo:'xudukongju/p1'}]
    }));
    const payload=syncTraffic({
      root:tmp,
      now:'2026-12-16T01:00:00.000Z',
      api:p=>{
        if(p==='repos/xudukongju/p1/traffic/views')return {count:4,uniques:2,views:[]};
        if(p==='repos/xudukongju/p1/traffic/popular/referrers')return [{referrer:'github.com',count:1,uniques:1},{referrer:'juejin.cn',count:3,uniques:2}];
        throw Error('unexpected '+p);
      }
    });
    const written=JSON.parse(fs.readFileSync(path.join(tmp,'data','traffic.json'),'utf8'));
    assert.deepEqual(written,payload);
    assert.equal(written.synced_at,'2026-12-16T01:00:00.000Z');
    assert.equal(written.repos['xudukongju/p1'].views_14d,4);
    assert.equal(written.repos['xudukongju/p1'].uniques_14d,2);
    assert.deepEqual(written.repos['xudukongju/p1'].external_referrers_14d,[{referrer:'juejin.cn',count:3,uniques:2}]);
  }finally{
    fs.rmSync(tmp,{recursive:true,force:true});
  }
});
