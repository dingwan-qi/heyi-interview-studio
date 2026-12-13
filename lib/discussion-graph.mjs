import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { generateReview, generateTurn } from './coach.mjs';

const state = Annotation.Root({
  action: Annotation(),
  session: Annotation(),
  speakerId: Annotation(),
  text: Annotation(),
  review: Annotation(),
  reads: Annotation(),
  memory: Annotation(),
});

function chooseSpeaker(room) {
  const { messages, teammates: members } = room;
  const last = messages.at(-1);
  if (last?.speakerId === 'user') {
    const addressed = members.find(person => last.text.includes(person.name));
    if (addressed) return addressed.id;
  }
  const aiTurns = messages.filter(message => message.speakerId !== 'user');
  const candidates = members.filter(person => person.id !== aiTurns.at(-1)?.speakerId);
  const recent = aiTurns.slice(-members.length);
  const overdue = recent.length === members.length
    ? candidates.filter(person => recent.every(turn => turn.speakerId !== person.id)) : [];
  const eligible = overdue.length ? overdue : candidates;
  const prompt = last?.speakerId === 'user' ? last.text : '';
  const nearEnd = room.expiresAt - Date.now() <= 90_000 && messages.some(m => m.speakerId === 'user');
  let preferred;
  if (nearEnd || /总结|归纳|收束|形成结论|汇总观点|统一意见/.test(prompt)) preferred = 'xu';
  else if (/覆盖|优先|排序|标准|权衡|取舍/.test(prompt)) preferred = 'zhou';
  if (eligible.some(person => person.id === preferred && !person.personality)) return preferred;
  const count = id => aiTurns.filter(message => message.speakerId === id).length;
  return eligible.sort((a, b) => count(a.id) - count(b.id))[0].id;
}

async function takeTurn({ session, speakerId }, { signal, configurable }) {
  const reads = [];
  const text = await generateTurn({ session, speakerId, signal, stream: configurable?.stream, onRepositoryRead: files => reads.push(...files) });
  return { text, reads, memory: session.memory };
}

async function reviewDiscussion({ session }, { signal }) {
  const reads = [];
  const review = await generateReview({ session, signal, onRepositoryRead: files => reads.push(...files) });
  return { review, reads, memory: session.memory };
}

// Each invocation advances one HTTP action. The room store owns durable state and
// checks the revision again before committing a result from this graph.
export const discussionGraph = new StateGraph(state)
  .addNode('selectSpeaker', ({ session }) => ({ speakerId: chooseSpeaker(session) }))
  .addNode('takeTurn', takeTurn)
  .addNode('reviewDiscussion', reviewDiscussion)
  .addConditionalEdges(START, ({ action }) => action, { next: 'selectSpeaker', finish: 'reviewDiscussion' })
  .addEdge('selectSpeaker', 'takeTurn')
  .addEdge('takeTurn', END)
  .addEdge('reviewDiscussion', END)
  .compile({ name: 'heyi-discussion' });
