import {rank} from './vectors.mjs';

// Summarize sealed blocks once. Keep a raw tail, plus verbatim evidence from older blocks.
export async function recall(session, signal, summarize, review=false) {
  const log = session.messages;
  const end = Math.max(0, Math.floor((log.length - 12)/12)*12);
  if (!end) return {messages:log, summary:''};
  const old = session.memory;
  const from = old?.through <= end && old.lastId === log[old.through-1]?.id ? old.through : 0;
  if (from < end) {
    const added = log.slice(from,end);
    const prior = from ? old.summary : '';
    const perTurn = Math.max(16,Math.min(320,Math.floor(16000/added.length)));
    const transcript = added.map(m => m.speakerId+'：'+m.text.slice(0,perTurn)).join('\n');
    let summary;
    if (summarize) {
      try {
        summary = (await summarize(prior,transcript)).trim().slice(0,1600);
      } catch { signal?.throwIfAborted(); }
    }
    if (!summary) {
      const digest = [prior,...added.map(m => m.speakerId+'：'+m.text.split(/[。！？\n]/)[0].slice(0,60))].filter(Boolean).join('\n');
      summary = digest.length>1600 ? digest.slice(0,500)+'\n…\n'+digest.slice(-1090) : digest;
    }
    session.memory = {through:end,lastId:log[end-1].id,summary};
  }
  const query = (log.findLast(m => m.speakerId==='user')?.text || session.topic.prompt);
  const older = log.slice(0,end).filter(m=>!review || m.speakerId==='user');
  const scored = await rank(query, older.map(m=>({input:m.text,message:m})),signal);
  const ids = new Set(scored.slice(0,review?10:5).map(({doc})=>doc.message.id));
  if (older.length) ids.add(older[0].id);
  const messages = log.filter((m,i)=> i>=end || ids.has(m.id));
  return {messages,summary:session.memory.summary};
}
