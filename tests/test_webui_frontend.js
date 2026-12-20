// 独立验证真实 app.js 函数的提交参数、重试通道和结果排序；无浏览器依赖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../webui/app.js'), 'utf8');
function load(name, context) {
  const start = source.indexOf('  function ' + name + '(');
  assert(start >= 0, name);
  const end = source.indexOf('\n  }', start) + 4;
  vm.runInNewContext(source.slice(start, end), context);
  return context[name];
}

let cases = 0;
const html = fs.readFileSync(path.join(__dirname, '../webui/index.html'), 'utf8');
const notice = html.match(/<aside class="usage-notice"[^>]*>([\s\S]*?)<\/aside>/)[1];
assert.match(notice, /免责声明/);
assert.match(notice, /有权使用的音视频/);
const repo = 'https://github.com/xiaohui5206/let-ai-read-video';
for (const href of [repo, repo + '/blob/main/LICENSE']) {
  const link = notice.match(/<a\s[^>]+>/g).find(tag => tag.includes('href="' + href + '"'));
  assert.ok(link, href);
  assert.match(link, /target="_blank"/);
  assert.match(link, /rel="noopener noreferrer"/);
}
assert.match(notice, /class="github-badge"[\s\S]*?<svg[\s\S]*?<\/a>/);
assert.doesNotMatch(notice, /(?:src|xlink:href)="https?:/);
cases++;
const frameLimit = Number(html.match(/id="frame-count"[^>]+max="(\d+)"/)[1]);
assert.equal(frameLimit, 3000);
const planFrames = load('planFrames', {});
assert.equal(planFrames('count', 300, 300, frameLimit).count, 300);
assert.equal(planFrames('count', 3000, 10, frameLimit).count, 20);
assert.equal(planFrames('interval', 0.5, 1500, frameLimit).count, 3000);
assert.match(planFrames('interval', 0.5, 1501, frameLimit).note, /1 秒/);
assert.equal(planFrames('interval', 1, null, frameLimit).count, null);
cases++;
const validateFrames = load('clientValidate', {
  currentSource: 'file', frameLimit, planFrames, knownDuration: () => 1501,
  kwEnabled: {checked:false}, fieldErr() {}
});
for (const [type, value, ok] of [['count','101',true],['count','3000',true],['count','3001',false],
                               ['count','2.5',false],['interval','0.5',false],['interval','1',true]]) {
  const request = {url:'test.mp4', want_frames:true, frame_rule:{type,value}};
  assert.equal(validateFrames(request, 'frames'),ok);
  if (ok) assert.equal(request.frame_rule.value, Number(value));
}
assert.equal(validateFrames({url:'test.mp4', want_frames:false},'transcript'),true);
cases++;
const payloadContext = {
  currentSource: 'file', cleanPath: x => x.trim(), $: () => ({value:' test.mp4 '}),
  currentModel: () => 'medium',
  currentRule: () => { throw new Error('纯文字稿不应读取抽帧设置'); }
};
const payload = load('buildPayload', payloadContext)('transcript');
assert.equal(payload.url, 'test.mp4');
assert.equal(payload.want_frames, false);
assert.equal(payload.keyword, undefined);
assert.equal(payload.model, 'medium', '文字稿任务必须带转写模型');
cases++;

// v2.1.0：纯关键帧不带 model（对称于纯文字稿不带帧参数），auto_pdf 跟随复选框
const framesContext = {
  currentSource: 'file', cleanPath: x => x.trim(),
  $: id => ({value: id === 'frame-width' ? '768' : ''}),
  currentModel: () => { throw new Error('纯关键帧不应读取转写模型'); },
  currentRule: () => 'default',
  kwEnabled: {checked: false}, kwInput: {value: ''},
  dedupEnabled: {checked: false}, dedupSlider: {value: '95'},
  autoPdf: {checked: false}
};
const framesPayload = load('buildPayload', framesContext)('frames');
assert.equal(framesPayload.want_transcript, false);
assert.equal(framesPayload.model, undefined);
assert.equal(framesPayload.auto_pdf, false);
assert.equal(framesPayload.frame_width, 768);
cases++;

// v2.1.0：同时生成带 model，auto_pdf 默认勾选
const bothContext = Object.assign({}, framesContext,
  {currentModel: () => 'tiny', autoPdf: {checked: true}});
const bothPayload = load('buildPayload', bothContext)('both');
assert.equal(bothPayload.model, 'tiny');
assert.equal(bothPayload.auto_pdf, true);
cases++;

// v2.1.0：关键字定位自动补选文字稿后仍带上 model（model 判断在补选之后）
const kwContext = Object.assign({}, framesContext,
  {currentModel: () => 'small', kwEnabled: {checked: true}, kwInput: {value: 'AI'}});
const kwPayload = load('buildPayload', kwContext)('frames');
assert.equal(kwPayload.want_transcript, true, '关键字定位必须补选文字稿');
assert.equal(kwPayload.model, 'small');
cases++;

let submitted;
const retryContext = {
  taskRows: {old: {params: {mode:'single', urls:['video.mp4'], want_transcript:false, want_frames:true}}},
  submitPayload: p => { submitted = p; }, toast: () => { throw new Error('unexpected toast'); }
};
load('retryJob', retryContext)('old');
assert.equal(submitted.url, 'video.mp4');
assert.equal(retryContext.taskRows.old.params.url, undefined);
cases++;

// 当前 UI 是否勾选关键词不参与重试通道分配，完全按原请求判断。
let posts = 0;
const submitContext = {
  laneJobs: {transcript:'busy'}, updateButtons() {}, submittingAction:null,
  requiredChannels() { throw new Error('不能读取当前侧栏'); },
  apiPost() { posts++; return Promise.resolve({ok:false}); }, fieldErr() {}
};
const submit = load('submitPayload', submitContext);
submit({want_transcript:false, want_frames:true}, 'frames');
assert.equal(posts, 1, '纯抽帧重试不占用正在使用的文字稿通道');
submit({want_transcript:true, want_frames:true, keyword:'video'}, 'both');
assert.equal(posts, 1, '含关键词重试必须等待文字稿通道');
cases++;

const resultsContext = {resultsFeed:[], renderResults() {}};
const feed = load('feedResults', resultsContext);
feed('old', {created_at:'2026-10-07T10:00:00', results:[{ok:true}]});
feed('new', {created_at:'2026-10-07T11:00:00', results:[{ok:true}]});
assert.equal(resultsContext.resultsFeed[0].jobId, 'new');
cases++;
class Element {
  constructor(tag, cls, text) { this.tag = tag; this.className = cls; this.textContent = text || ''; this.childNodes = []; this.dataset = {}; }
  appendChild(node) { this.childNodes.push(node); return node; }
  addEventListener() {}
  setAttribute(key, value) { this[key] = value; }
}
function descendants(node) { return [node, ...node.childNodes.flatMap(descendants)]; }
const rowContext = {
  el: (tag, cls, text) => new Element(tag, cls, text),
  document: {createTextNode: text => new Element('text', null, text)},
  encodeURIComponent, copyText() {}, retryJob() {}, openReader() {}, openFrames() {}
};
load('makeExportPdfButton', rowContext);
const render = load('renderResultRow', rowContext);
const stale = {ok:true, run_dir:'runs/video', transcript_txt:'runs/video/transcript.txt',
  frames_dir:'runs/video/frames', artifacts:{transcript:{status:'succeeded'},frames:{status:'succeeded'}},
  availability:{transcript:false,frames:false,pdf:false,reason:'文件已移动或不存在'}};
const nodes = descendants(render(stale,'old'));
for (const label of ['阅读文字稿','浏览关键帧','导出PDF']) {
  assert(nodes.some(n=>n.textContent===label && n.disabled), label + ' must be disabled');
}
assert(!nodes.some(n=>n.tag==='a' && n.href), '失效文字稿没有可点的预览链接');
assert(nodes.some(n=>n.textContent==='重新生成' && !n.disabled));
assert(nodes.some(n=>n.textContent==='runs/video'), '原路径仍可见');
cases++;
const restored = {...stale, availability:{transcript:true,transcript_path:'runs/video/original.txt',frames:true,pdf:true}};
const restoredNodes = descendants(render(restored,'old'));
assert(restoredNodes.some(n=>n.tag==='a' && n.href.includes('original.txt')));
assert(restoredNodes.some(n=>n.textContent==='导出PDF' && !n.disabled));
cases++;

const segs = Array.from({length:155},(_,i)=>({text:i===124?'Target':'other'}));
const search = load('searchIndexes', {});
assert.deepEqual(Array.from(search(segs,'target')), [124]);
assert.equal(search(segs,'').length, 155);
cases++;
const fmt = load('fmtT', {});
assert.equal(fmt(1.5),'00:01.500');
assert.equal(fmt(59.9999),'01:00');
cases++;
const multi = {...payloadContext, currentSource:'url',currentTab:'multi',selectedIndexes:()=>[],
  $: key=>({value:key==='multi-url'?'https://example.org/video':''}),
  probeInfo:{sourceUrl:'https://example.org/video',playlist:null},fieldErr() {}};
const buildMulti = load('buildPayload',multi), validateMulti = load('clientValidate',multi);
assert.equal(buildMulti('transcript').mode,'single');
assert.equal(validateMulti(buildMulti('transcript'),'transcript'),true);
multi.probeInfo = null;
assert.equal(validateMulti(buildMulti('transcript'),'transcript'),false);
cases++;
let warning;
load('retryJob',{taskRows:{old:{params:{requires_url:true}}},toast:s=>{warning=s;}})('old');
assert.match(warning,/完整链接/);
cases++;
const lanes = {laneByJob:{a:['frames'],b:['frames']},laneJobs:{frames:'b'},taskRows:{},
  renderedJobs:{b:true},updateButtons(){},renderTaskList(){}};
load('activeJobIds',lanes);
assert.equal(lanes.activeJobIds().length,2);
load('finishJob',lanes)('b',{status:'done'});
assert.deepEqual(Array.from(lanes.activeJobIds()),['a']);
assert.equal(lanes.laneJobs.frames,'a');
cases++;

(async () => {
  let polling = 0, feeds = 0;
  const historyContext = {
    fetch: () => Promise.resolve({json: () => Promise.resolve({ok:true,jobs:[{
      job_id:'cancel',status:'cancelling',params:{want_transcript:true,want_frames:true},progress:{}}]})}),
    $:()=>({}), historyOffset:0, taskRows:{},laneByJob:{},laneJobs:{},jobOrder:[],jobCache:{},renderedJobs:{},
    renderLane() {},renderTaskList() {},renderResults() {},updateButtons() {},feedResults() { feeds++; },
    activeJobIds() { return Object.values(historyContext.laneJobs); },startPolling() { polling++; }
  };
  load('loadHistory', historyContext)();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(historyContext.laneJobs.transcript,'cancel');
  assert.equal(historyContext.laneJobs.frames,'cancel');
  assert.equal(polling,1,'取消中刷新必须继续轮询');
  assert.equal(feeds,0,'取消中任务不能当成已完成结果');
  cases++;
  const urls = [];
  historyContext.fetch = url=>{
    urls.push(url);
    return Promise.resolve({json:()=>({ok:true,active:[{job_id:'x',status:'running',params:{want_frames:true}}],
      jobs:[{job_id:'done',status:'done'}]})});
  };
  for(let i=0;i<2;i++){
    historyContext.loadHistory();
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(feeds,1);
  assert.match(urls[1],/offset=2$/);
  assert.deepEqual(Array.from(historyContext.laneByJob.x),['frames']);
  cases++;
  console.log(`${cases} frontend regression cases passed`);
})().catch(error=>{console.error(error);process.exitCode=1;});
