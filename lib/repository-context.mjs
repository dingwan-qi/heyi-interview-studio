// Each turn searches the original text again. Only the passages returned here enter the prompt.
const textBudget = 24000;
const fileBudget = 32;
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const stop = new Set('这个 这些 那个 如何 是否 什么 怎么 哪些 可以 我们 你们 因为 讨论 项目 文件 仓库 代码 技术 具体 根据 关于 方案 说明 实现 进行 the and for with from this that file files repo repository https github com js ts py md'.split(' '));
const relatedTerms = [
  [/鉴权|认证|登录/, ['auth', 'login']], [/缓存/, ['cache']], [/并发|加锁/, ['mutex', 'lock']],
  [/路由/, ['router', 'route']], [/限流/, ['ratelimit', 'rate_limit']], [/队列/, ['queue']],
  [/数据库|持久化/, ['database', 'storage']], [/重试/, ['retry']], [/测试/, ['test']],
];

function searchTerms(primary, previous, topic) {
  const terms = new Map();
  function add(term, weight) {
    if (term.length >= 2 && term.length <= 128 && !stop.has(term) && !/^\d+$/.test(term))
      terms.set(term, Math.max(weight, terms.get(term) ?? 0));
  }
  for (const [query, weight] of [[primary, 8], [previous, 2], [topic, 1]]) {
    for (const id of query.match(/[a-z_$][\w$]*(?:-[a-z0-9_]+)*/gi) ?? []) add(id.toLowerCase(), weight);
    for (const {segment, isWordLike} of words.segment(query))
      if (isWordLike && /\p{Script=Han}/u.test(segment)) add(segment, weight);
    for (const [pattern, aliases] of relatedTerms)
      if (pattern.test(query)) for (const alias of aliases) add(alias, weight * 0.7);
  }
  return [...terms].sort((a,b) => b[1] - a[1]).slice(0, 28);
}

function nameInQuery(query, name) {
  const at = query.indexOf(name);
  return at !== -1 && !/[\w.-]/.test(query[at + name.length] ?? '');
}

function requestedPosition(query, text, anchor) {
  const line = /(?:#L|\bline\s+|第\s*)(\d+)\s*(?:行)?/i.exec(query);
  if (line) {
    let from = 0;
    for (let n = 1; n < Number(line[1]); n++) {
      const end = text.indexOf('\n', from);
      if (end < 0) return text.length;
      from = end + 1;
    }
    return from;
  }
  if (/末尾|尾部|最后几行|end of (?:the )?file/i.test(query)) return text.length;
  return anchor;
}

function takePassage(text, anchor, length) {
  let start = Math.max(0, Math.min(text.length - length, anchor - Math.floor(length / 4)));
  let end = Math.min(text.length, start + length);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
  return {text: text.slice(start, end), start};
}

export function selectRepositoryMaterials(corpora, session, hits = new Map()) {
  if (!corpora.length) return [];
  const lastUser = session.messages.findLast(m => m.speakerId === 'user');
  const primary = (lastUser?.text ?? session.topic.prompt).toLowerCase();
  const previous = session.messages.slice(-5).filter(m => m !== lastUser).map(m => m.text).join('\n').toLowerCase();
  const topic = session.topic.prompt.toLowerCase();
  const terms = searchTerms(primary, previous, topic);
  const frequency = terms.map(() => 0);
  const candidates = [];
  let characters = 0;
  for (const corpus of corpora) {
    for (const entry of corpus.entries) {
      const path = entry.name.toLowerCase();
      const base = path.split('/').at(-1);
      const source = corpus.repository.toLowerCase() + '/' + path;
      const full = entry.text.toLowerCase();
      const matches = [];
      terms.forEach(([term], i) => {
        const at = full.indexOf(term);
        const inPath = path.includes(term);
        if (at !== -1 || inPath) {
          matches.push({i, at, inPath});
          frequency[i]++;
        }
      });
      const named = nameInQuery(primary, source) ? 3 : nameInQuery(primary, path) ? 2 : nameInQuery(primary, base) ? 1 : 0;
      let score = named * 5000;
      if (nameInQuery(previous, source) || nameInQuery(previous, path)) score += 12;
      if (nameInQuery(topic, path)) score += 8;
      if (/^(?:readme(?:\..*)?|package\.json|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|dockerfile)$/i.test(base))
        score += path === base ? 3 : 1;
      characters += entry.text.length;
      candidates.push({ corpus, entry, matches, named, score, anchor: 0 });
    }
  }
  for (const item of candidates) {
    let strongest = 0;
    for (const {i, at, inPath} of item.matches) {
      const relevance = terms[i][1] * (0.25 + Math.log((1 + candidates.length) / (1 + frequency[i])));
      item.score += relevance * (inPath ? 2 : 1);
      // A path token can occur in boilerplate imports. Prefer a separate queried symbol in the body.
      const strength = relevance * (inPath ? 0.15 : 1);
      if (at !== -1 && strength > strongest) {
        strongest = strength;
        item.anchor = at;
      }
    }
  }
  for (const item of candidates) {
    const hit = hits.get(item.entry);
    if (!hit || item.named) continue;
    if (item.score < 10 || !item.matches.length) item.anchor = hit.pos;
    item.score += 36 * hit.score / (1 + hit.order * 0.3);
  }
  candidates.sort((a,b) => b.score - a.score ||
    a.entry.name.length - b.entry.name.length || a.entry.name.localeCompare(b.entry.name));
  const fits = candidates.length <= fileBudget && characters <= textBudget;
  const selected = [];
  let remaining = textBudget;
  for (const {corpus, entry, anchor, named} of candidates) {
    if (selected.length === fileBudget || remaining < 1) break;
    const length = fits ? entry.text.length : Math.min(remaining, named ? 7000 : 4000);
    const at = named ? requestedPosition(primary, entry.text, anchor) : anchor;
    const {text, start} = takePassage(entry.text, at, length);
    if (!text.trim()) continue;
    const offset = Math.max(0, Math.min(text.length - 1, at - start));
    const lineEnd = text.indexOf('\n', offset);
    const focusLine = text.slice(Math.max(text.lastIndexOf('\n', offset - 1) + 1, offset - 35),
      Math.min(lineEnd < 0 ? text.length : lineEnd, offset + 128)).trim();
    selected.push({kind: 'repository', repository: corpus.repository, revision: corpus.revision,
      name: entry.name, text, focusLine, truncated: text.length < entry.text.length});
    remaining -= text.length;
  }
  return selected;
}
