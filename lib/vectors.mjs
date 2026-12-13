import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {cached, remember} from './database.mjs';

const model = process.env.HEYI_EMBED_MODEL;
const pending = new Map(), recent = new Map();
let worker, seq = 0, state = model ? 'starting' : 'sparse';
export const vectorStatus = () => state;
export function warmVectors() {
  if (!model || worker) return;
  const env = {...process.env, HF_HUB_OFFLINE:'1'};
  for (const name of Object.keys(env)) if (/_API_KEY$|^(MYSQL|REDIS)_URL$/i.test(name)) delete env[name];
  worker = spawn(process.env.HEYI_PYTHON || 'python', ['-X','utf8',fileURLToPath(new URL('./embed.py', import.meta.url)), model],
    {windowsHide:true, stdio:['pipe','pipe','ignore'], env});
  function offline() {
    if (state !== 'fallback') console.warn('本地模型不可用，已切换到稀疏向量检索。');
    state = 'fallback';
    for (const done of pending.values()) done(null);
  }
  worker.once('error', offline);
  worker.once('exit', offline);
  worker.stdin.on('error', offline);
  createInterface({input:worker.stdout}).on('line', line => {
    try {
      const {id, ready, vectors} = JSON.parse(line);
      if (ready) state = 'bge';
      else pending.get(id)?.(vectors);
    } catch { offline(); }
  });
}

async function encode(texts, signal) {
  if (!model || state === 'fallback' || pending.size >= 6) return;
  warmVectors();
  const keys = texts.map(t => 'vec:' + createHash('sha256').update(model+'\0'+t).digest('hex'));
  const vectors = await Promise.all(keys.map(k => recent.get(k) || cached(k)));
  const missing = texts.map((_,i) => i).filter(i => !vectors[i]);
  signal?.throwIfAborted();
  if (!missing.length) return vectors;
  const batch = await new Promise(resolve => {
    const id = ++seq;
    const stop = () => done(null);
    const timer = setTimeout(stop, 10000);
    function done(data) {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(data);
    }
    signal?.addEventListener('abort', stop, {once:true});
    pending.set(id, done);
    worker.stdin.write(JSON.stringify({id,texts:missing.map(i => texts[i])})+'\n');
  });
  signal?.throwIfAborted();
  if (!batch || batch.length !== missing.length) return;
  missing.forEach((i,j) => {
    vectors[i] = batch[j];
    recent.set(keys[i],batch[j]);
    if (recent.size > 2048) recent.delete(recent.keys().next().value);
    void remember(keys[i], batch[j], 86400);
  });
  return vectors;
}

// Normalized character n-grams keep offline retrieval useful without Python.
function sparse(text) {
  const terms = new Map();
  const value = text.toLowerCase().replace(/\s+/g,' ');
  for (let i=0;i<value.length;i++) {
    const t = value.slice(i,i+2);
    terms.set(t,(terms.get(t)||0)+1);
  }
  const norm = Math.hypot(...terms.values()) || 1;
  for (const [t,n] of terms) terms.set(t,n/norm);
  return terms;
}
export async function rank(query, docs, signal) {
  if (!docs.length) return [];
  const texts = docs.map(d => d.input.slice(0, 640));
  const dense = await encode(['为这个句子生成表示以用于检索相关文章：'+query.slice(0,384), ...texts],signal);
  const q = sparse(query.slice(0,640));
  return docs.map((doc,i) => {
    const terms = sparse(texts[i]);
    let lexical = 0;
    for (const [term,v] of q) lexical += v*(terms.get(term)||0);
    const semantic = dense ? dense[0].reduce((s,v,j) => s+v*dense[i+1][j],0) : lexical;
    return {doc,score:semantic*0.8+lexical*0.2};
  }).sort((a,b) => b.score-a.score);
}

export async function repositoryHits(corpora, session, signal) {
  const query = session.messages.findLast(m => m.speakerId==='user')?.text || session.topic.prompt;
  if (!corpora.length) return new Map();
  const docs = [];
  for (const corpus of corpora) {
    for (const entry of corpus.entries) {
      for (let pos=0;pos<entry.text.length;pos+=480) {
        docs.push({entry, pos, input:entry.name+'\n'+entry.text.slice(pos,pos+560)});
        if (pos+560>=entry.text.length) break;
      }
    }
  }
  // Bound CPU work for large archives. Keep the lexical search over the entire repository.
  let candidates = docs;
  if (docs.length > 96) {
    const coarse = sparseOrder(query,docs);
    candidates = coarse.slice(0,72).concat(Array.from({length:24},(_,i) => docs[Math.floor(i*docs.length/24)]));
  }
  const hits = new Map();
  for (const {doc,score} of await rank(query,candidates,signal)) {
    if (score>0 && !hits.has(doc.entry)) hits.set(doc.entry, {pos:doc.pos, score, order:hits.size});
    if (hits.size===6) break;
  }
  return hits;
}
function sparseOrder(query,docs) {
  const terms = [...sparse(query.slice(0,384)).keys()].slice(0,28);
  return docs.map(doc => {
    const text = doc.input.toLowerCase();
    return {doc,n:terms.reduce((n,t) => n+Number(text.includes(t)),0)};
  }).sort((a,b)=>b.n-a.n).map(x=>x.doc);
}
