'use strict';

const $ = (selector) => document.querySelector(selector);
const main = $('#main');
const iconPaths = {
  chat: '<path d="M4 5h16v11H9l-5 4V5z"/><path d="M8 9h8M8 12h5"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  settings:
      '<path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  users:
      '<circle cx="9" cy="8" r="3"/><path d="M3 19v-1a6 6 0 0 1 12 0v1m0-14a3 3 0 0 1 0 6m2 2a5 5 0 0 1 4 5v1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  history: '<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2"/>',
  mic:
      '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-4 0h8"/>',
  volume: '<path d="m4 9 4 0 5-4v14l-5-4H4zM16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
  mute: '<path d="m4 9 4 0 5-4v14l-5-4H4zM17 9l5 6m0-6-5 6"/>',
  quote: '<path d="M5 7h6v6l-4 4m-2-4h6m3-6h6v6l-4 4m-2-4h6"/>',
  book: '<path d="M5 3h13v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm3 5h7m-7 4h7"/>',
  hand:
      '<path d="M7 12V7a1.5 1.5 0 0 1 3 0v4-7a1.5 1.5 0 0 1 3 0v7-6a1.5 1.5 0 0 1 3 0v6-4a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-13 4L3 13a1.5 1.5 0 0 1 2.5-1.5L7 14z"/>'
};
function ico(name, size = 18) {
  return `<svg aria-hidden="true" width="${size}" height="${
      size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${
      iconPaths[name]}</svg>`;
}
function heading(icon, title) {
  return `<div class="section-heading"><span class="heading-icon">${ico(icon)}</span><h2>${
      title}</h2></div>`;
}
function el(tag, cls, value) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (value !== undefined) node.textContent = value;
  return node;
}
function txt(id, value) {
  $(id).textContent = value;
}
function listen(id, fn) {
  $(id).addEventListener('click', fn);
}
function saved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem('heyi.' + key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function save(key, val) {
  try {
    localStorage.setItem('heyi.' + key, JSON.stringify(val));
  } catch {
  }
}
let config, session, view = 'lobby', topicId, duration = 20, draft = '', draftKey = '',
                     held = false, sending = false, finishing = false, listening = false;
let generation = 0, speakSeq = 0, nextTimer, clockTimer, noticeTimer, speechTimer, nextJob = null,
    interruptJob = null, rec = null, speaking = false, nextFailed = false, expiryAttempted = false;
let muted = saved('muted', false);
let customTopic = '', useCustomTopic = false, personalities = {};
let lineup = 'shared';
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const hasTts = Boolean(window.speechSynthesis && window.SpeechSynthesisUtterance);
const shortRoles = {
  lin: '分析依据，梳理取舍',
  zhou: '追问假设，检验方案',
  xu: '整合分歧，推动共识'
};
const who = (id) => id === 'user' ?
    {name: '我', role: '候选人'} :
    (session?.teammates || config.teammates).find(x => x.id === id) || {name: '队友', role: '队友'};
const freshKey = () =>
    window.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
async function api(path, body, signal) {
  const opts = {method: body === undefined ? 'GET' : 'POST', signal, cache: 'no-store'};
  if (body !== undefined) {
    opts.headers = {'Content-Type': 'application/json'};
    opts.body = JSON.stringify(body);
  }
  const response = await fetch('/api/' + path, opts);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `训练室暂时无法响应（${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return data;
}
function toast(msg) {
  clearTimeout(noticeTimer);
  txt('#notice span', msg);
  $('#notice').hidden = false;
  noticeTimer = setTimeout(() => $('#notice').hidden = true, 7000);
}
function displayMode(mode, activeLineup) {
  const p = $('#mode-pill');
  p.hidden = false;
  if (activeLineup === 'multi') {
    p.textContent = view === 'lobby' && !config.multiModel?.ready ? '三模型 · 待配置' : '三模型讨论';
    p.title = '林澈使用 DeepSeek，周宁使用 OpenAI，许言使用 Grok。';
    return;
  }
  if (mode === 'model' && config.sharedProvider === 'DeepSeek' && view !== 'review') {
    p.textContent = 'DeepSeek';
    p.title = '三位队友和复盘都使用 ' + config.sharedModel;
    return;
  }
  p.textContent = mode === 'model' ? '模型模式' : '本地演练 · 规则回复';
  p.title = mode === 'model' ? '本场由配置的大模型生成队友回复' :
                               '本地示范模式使用规则生成队友回复及复盘';
}
function updateHeader() {
  const history = $('#history-btn');
  history.hidden = view === 'room';
  history.innerHTML =
      view === 'lobby' ? `${ico('history', 16)}历史复盘` : `${ico('chat', 16)}训练准备`;
  displayMode(session?.mode || config.mode, session?.lineup || (view === 'lobby' ? lineup : 'shared'));
}
function avatar(id) {
  const a =
      el('span', 'avatar ' + (['lin', 'zhou', 'xu', 'user'].includes(id) ? id : 'lin'),
         who(id).name.slice(0, 1));
  a.setAttribute('aria-hidden', 'true');
  return a;
}
function roster(editable = false) {
  const list = el('div', 'roster');
  for (const t of session?.teammates || config.teammates) {
    const row = el('div', 'teammate'), info = el('div', 'teammate-info');
    const defaultDescription = shortRoles[t.id] || t.role;
    const description = el('small');
    const role = el('span', 'role-tag');
    const updateDescription = (value) => {
      description.textContent = value.trim() || defaultDescription;
      role.textContent = value.trim() ? '自定义' : t.role;
    };
    updateDescription((editable ? personalities[t.id] : t.personality) || '');
    const nameLine = el('div', 'teammate-name');
    nameLine.append(el('strong', '', t.name), role);
    info.append(nameLine, description);
    const modelInfo = el('div', 'teammate-model');
    modelInfo.dataset.speaker = t.id;
    modelInfo.hidden = true;
    if (!editable && session?.lineup === 'multi' && t.modelLabel) {
      modelInfo.textContent = t.modelLabel + ' · ' + t.model;
      modelInfo.hidden = false;
    }
    info.append(modelInfo);
    row.append(avatar(t.id), info);
    if (editable) {
      row.classList.add('editable-teammate');
      const edit = el('button', 'edit-personality', '设定性格');
      const field = el('div', 'personality-field');
      const label = el('label', 'field-label', t.name + '的性格');
      const input = el('textarea', 'setup-input');
      edit.type = 'button';
      edit.id = 'edit-' + t.id;
      edit.setAttribute('aria-label', '设定' + t.name + '的性格');
      field.id = 'personality-field-' + t.id;
      field.hidden = true;
      input.id = 'personality-' + t.id;
      label.htmlFor = input.id;
      input.rows = 2;
      input.maxLength = 200;
      input.placeholder = '例如：说话直接，喜欢用反例追问。留空沿用默认性格。';
      input.value = personalities[t.id] || '';
      input.oninput = () => {
        personalities[t.id] = input.value;
        updateDescription(input.value);
      };
      edit.setAttribute('aria-controls', field.id);
      edit.setAttribute('aria-expanded', 'false');
      edit.onclick = () => {
        field.hidden = !field.hidden;
        edit.setAttribute('aria-expanded', String(!field.hidden));
        edit.textContent = field.hidden ? '设定性格' : '收起';
        edit.setAttribute('aria-label', (field.hidden ? '设定' : '收起') + t.name + '的性格');
        if (!field.hidden) input.focus();
      };
      field.append(label, input);
      row.append(edit, field);
    }
    list.append(row);
  }
  return list;
}
function stopSpeech() {
  speakSeq++;
  clearTimeout(speechTimer);
  if (hasTts && speaking) window.speechSynthesis.cancel();
  speaking = false;
}
function stopRecognition() {
  if (rec) {
    const old = rec;
    rec = null;
    old.onend = null;
    old.onresult = null;
    old.onerror = null;
    try {
      old.abort();
    } catch {
    }
  }
  listening = false;
}
function clearLive() {
  generation++;
  clearTimeout(nextTimer);
  clearInterval(clockTimer);
  nextJob?.abort();
  nextJob = null;
  stopRecognition();
  stopSpeech();
  interruptJob = null;
}
function showLobby() {
  clearLive();
  view = 'lobby';
  session = null;
  draft = '';
  draftKey = '';
  held = false;
  nextFailed = false;
  finishing = false;
  sending = false;
  updateHeader();
  main.innerHTML = `<section class="hero"><div class="hero-copy"><div class="hero-tag">${
      ico('chat',
          16)}无领导小组讨论</div><h1><span>一个人，</span><span>也能练群面。</span></h1><p>和三位 AI 队友限时讨论，结束后回看你的发言与反馈。</p><button class="action" id="start" type="button">开始本场训练 ${
      ico('arrow',
          17)}</button></div><img class="hero-art" src="/assets/discussion.webp" alt=""></section>
  <div class="grid-lobby"><section class="panel">${
      heading(
          'settings',
          '训练设置')}<div class="topic-heading"><span class="field-label" id="topic-label">讨论题目</span>
          <div class="topic-switch" role="group" aria-labelledby="topic-label">
            <button type="button" id="use-preset-topic">预设题目</button>
            <button type="button" id="use-custom-topic">自定义题目</button>
          </div></div>
          <div id="preset-topic-fields"><div class="select-wrap"><select id="topic" class="topic-select" aria-label="选择预设题目"></select>${
      ico('down',
          16)}</div><p id="topic-prompt" class="prompt"></p></div>
          <div id="custom-topic-fields" hidden><textarea id="custom-topic" class="setup-input" rows="4" maxlength="2000" aria-label="自定义讨论题目" placeholder="输入你想讨论的问题，可以附上背景、限制条件或需要达成的目标。"></textarea>
          <span class="field-error" id="custom-topic-error" role="alert" hidden>请输入讨论题目，再开始训练。</span></div>
          <p class="field-label" id="duration-label">讨论时长</p><div class="durations" id="durations" role="group" aria-labelledby="duration-label"></div></section><section class="panel">${
      heading('users', '本场队友')}<div id="lineup-controls" class="topic-heading"><span class="field-label" id="lineup-label">队友模型</span>
          <div class="topic-switch" role="group" aria-labelledby="lineup-label"><button type="button" id="lineup-shared">共用模型</button><button type="button" id="lineup-multi">三种模型</button></div></div>
          <p id="lineup-note" class="lineup-note" role="status" hidden></p><div id="roster"></div></section></div>`;
  const select = $('#topic');
  for (const t of config.topics) {
    const o = el('option', '', t.title);
    o.value = t.id;
    select.append(o);
  }
  topicId = config.topics.some(x => x.id === topicId) ? topicId : config.topics[0].id;
  select.value = topicId;
  const prompt = () => {
    topicId = select.value;
    txt('#topic-prompt', config.topics.find(t => t.id === topicId).prompt);
  };
  prompt();
  select.onchange = prompt;
  const input = $('#custom-topic');
  input.value = customTopic;
  input.oninput = () => {
    customTopic = input.value;
    input.removeAttribute('aria-invalid');
    $('#custom-topic-error').hidden = true;
  };
  function setTopicMode(custom, focus = false) {
    useCustomTopic = custom;
    $('#use-preset-topic').setAttribute('aria-pressed', String(!custom));
    $('#use-custom-topic').setAttribute('aria-pressed', String(custom));
    $('#preset-topic-fields').hidden = custom;
    $('#custom-topic-fields').hidden = !custom;
    if (focus) (custom ? input : select).focus();
  }
  listen('#use-preset-topic', () => setTopicMode(false, true));
  listen('#use-custom-topic', () => setTopicMode(true, true));
  setTopicMode(useCustomTopic);
  if (!config.durations.includes(duration)) duration = config.durations[0];
  for (const d of config.durations) {
    const b = el('button', 'duration-button', `${d} 分钟`);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(duration === d));
    b.onclick = () => {
      duration = d;
      $('#durations')
          .querySelectorAll('button')
          .forEach(n => n.setAttribute('aria-pressed', String(n === b)));
    };
    $('#durations').append(b);
  }
  $('#roster').append(roster(true));
  const multi = config.multiModel;
  $('#lineup-controls').hidden = !multi;
  if (config.mode === 'demo') txt('#lineup-shared', '本地演练');
  function setLineup(value) {
    lineup = multi && value === 'multi' ? 'multi' : 'shared';
    const selected = lineup === 'multi';
    const blocked = selected && !multi.ready;
    $('#lineup-shared').setAttribute('aria-pressed', String(!selected));
    $('#lineup-multi').setAttribute('aria-pressed', String(selected));
    for (const info of $('#roster').querySelectorAll('.teammate-model')) {
      const provider = multi?.providers.find(p => p.speakerId === info.dataset.speaker);
      info.hidden = !selected || !provider;
      if (!info.hidden) {
        info.textContent = provider.label + ' · ' + provider.model;
        if (!provider.configured) info.append(el('span', 'missing-key', '缺少密钥'));
      }
    }
    const note = $('#lineup-note');
    note.hidden = !blocked;
    if (blocked) {
      const missing = multi.providers.filter(p => !p.configured).map(p => p.label).join('、');
      note.textContent = '请在项目 .env 中补上' + (missing ? ' ' + missing + ' ' : '') + '密钥，保存后刷新本页。';
      $('#start').setAttribute('aria-describedby', 'lineup-note');
    } else {
      $('#start').removeAttribute('aria-describedby');
    }
    $('#start').disabled = blocked;
    updateHeader();
  }
  listen('#lineup-multi', () => setLineup('multi'));
  listen('#lineup-shared', () => setLineup('shared'));
  setLineup(lineup);
  listen('#start', async () => {
    if (useCustomTopic && !input.value.trim()) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', 'custom-topic-error');
      $('#custom-topic-error').hidden = false;
      input.focus();
      return;
    }
    const b = $('#start');
    b.disabled = true;
    $('#lineup-multi').disabled = $('#lineup-shared').disabled = true;
    txt('#start', '正在进入…');
    try {
      const options = {topicId: useCustomTopic ? 'custom' : topicId, durationMinutes: duration, personalities, lineup};
      if (useCustomTopic) options.customTopic = input.value.trim();
      const s = await api('sessions', options);
      save('current', s.id);
      openSession(s);
    } catch (e) {
      toast(e.message);
      b.disabled = false;
      $('#lineup-multi').disabled = $('#lineup-shared').disabled = false;
      b.innerHTML = `开始本场训练 ${ico('arrow', 17)}`;
    }
  });
}
function showHistory() {
  clearLive();
  view = 'history';
  session = null;
  updateHeader();
  main.innerHTML =
      '<div class="page-head"><div><h1>历史复盘</h1><p>这台设备上已完成的训练</p></div></div><section class="panel" id="past"></section>';
  const entries = saved('history', []);
  if (!entries.length) {
    $('#past').append(el('p', 'empty', '还没有已完成的训练。结束第一场讨论后，可以在这里回看。'));
    return;
  }
  for (const entry of entries) {
    const row = el('div', 'history-row'), info = el('div'),
          b = el('button', 'soft-button', '查看复盘');
    info.append(
        el('strong', '', entry.title), el('small', '', new Date(entry.at).toLocaleString('zh-CN')));
    row.append(info, b);
    $('#past').append(row);
    b.onclick = async () => {
      b.disabled = true;
      try {
        const s = await api('sessions/' + encodeURIComponent(entry.id));
        if (view === 'history') openSession(s);
      } catch (e) {
        toast(e.message);
      } finally {
        b.disabled = false;
      }
    };
  }
}
function evidenceLine(msg) {
  const row = el('article', 'bubble-row' + (msg.speakerId === 'user' ? ' mine' : ''));
  row.dataset.msg = msg.id;
  const body = el('div', 'bubble-body'),
        time =
            el('time', '',
               new Date(msg.at).toLocaleTimeString(
                   'zh-CN', {hour: '2-digit', minute: '2-digit', hour12: false}));
  body.append(el('strong', '', who(msg.speakerId).name), time, el('p', 'bubble', msg.text));
  row.append(avatar(msg.speakerId), body);
  return row;
}
function openSession(s) {
  clearLive();
  session = s;
  draft = '';
  draftKey = '';
  held = false;
  sending = false;
  finishing = false;
  nextFailed = false;
  expiryAttempted = false;
  if (s.status === 'finished') {
    showReview();
    return;
  }
  view = 'room';
  updateHeader();
  main.innerHTML =
      `<div class="room-head"><div><h1 id="room-title"></h1><p>无领导小组讨论 · 1 位练习者与 3 位队友</p></div><div class="room-controls"><span class="timer" aria-label="剩余时间">${
          ico('clock',
              18)}<span id="clock"></span></span><button class="soft-button" id="end" type="button">结束讨论</button></div></div>
    <div class="room-grid"><section class="panel chat"><div class="chat-toolbar"><span class="signal-label"><i class="signal-dot"></i><span id="status" role="status"></span></span><button class="quiet-button" id="audio" type="button"></button></div><div id="messages" class="messages" role="log" aria-live="polite" aria-label="讨论记录"></div><form class="composer" id="composer"><label for="draft" class="field-label">我的发言</label><textarea id="draft" maxlength="2000" placeholder="输入观点，或点下方话筒发言…"></textarea><div class="composer-buttons"><div class="composer-left"><button type="button" class="soft-button" id="mic"></button><button type="button" class="quiet-button" id="hold"></button></div><button type="submit" class="primary" id="send">发送 ${
          ico('arrow',
              15)}</button></div><p class="speech-tip" id="speech-tip"></p></form></section><aside class="room-side"><section class="panel">${
          heading(
              'book',
              '讨论题目')}<p class="prompt" id="room-prompt"></p></section><section class="panel roster-panel">${
          heading('users', '本场队友')}<div id="room-roster"></div></section></aside></div>`;
  txt('#room-title', s.topic.title);
  txt('#room-prompt', s.topic.prompt);
  $('#room-roster').append(roster());
  $('#mic').disabled = !SR;
  txt('#speech-tip',
      SR ? '语音转为文字后可修改并发送。' : '当前浏览器不支持语音识别，可输入文字发言。');
  $('#draft').oninput = () => {
    draft = $('#draft').value;
    draftKey = '';
    if (draft.trim() && !held) takeFloor();
    controls();
  };
  $('#draft').onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      sendDraft();
    }
  };
  $('#composer').onsubmit = e => {
    e.preventDefault();
    sendDraft();
  };
  listen('#hold', () => {
    if (!held && !nextFailed) {
      takeFloor();
      $('#draft').focus();
    } else {
      held = false;
      nextFailed = false;
      scheduleNext(100, true);
      controls();
    }
  });
  listen('#mic', toggleMic);
  listen('#audio', () => {
    muted = !muted;
    save('muted', muted);
    if (muted) {
      stopSpeech();
      scheduleNext();
    }
    controls();
  });
  listen('#end', () => {
    const dlg = $('#finish-dialog');
    if (!dlg.open) dlg.showModal();
    clearTimeout(nextTimer);
  });
  renderChat();
  clock();
  if (view === 'room' && !expiryAttempted) {
    clockTimer = setInterval(clock, 500);
    scheduleNext(550);
  }
}
function controls() {
  if (view !== 'room') return;
  const turns = aiCount(), blocked = sending || finishing || expired(), waiting = nextJob !== null,
        shouldResume = held || nextFailed;
  txt('#status',
      finishing      ? '正在整理复盘…' :
          sending    ? '正在提交发言…' :
          listening  ? '正在听你发言…' :
          held       ? '你已获得发言权' :
          speaking   ? '队友正在发言…' :
          waiting    ? '队友正在思考…' :
          nextFailed ? '队友暂时未能回应' :
          turns >= 2 ? '轮到你发言' :
                       '讨论进行中');
  $('#hold').innerHTML =
      shouldResume ? `${ico('arrow', 15)}让队友继续` : `${ico('hand', 15)}我要插话`;
  $('#hold').disabled = blocked || listening || (shouldResume && Boolean(draft.trim()));
  $('#audio').innerHTML = `${ico(muted || !hasTts ? 'mute' : 'volume', 15)}${
      !hasTts   ? '无语音播报' :
          muted ? '播报已关' :
                  '播报已开'}`;
  $('#audio').disabled = !hasTts;
  $('#audio').setAttribute('aria-pressed', String(hasTts && !muted));
  $('#mic').innerHTML = `${ico('mic', 15)}${listening ? '结束录音' : '语音输入'}`;
  $('#mic').disabled = !SR || blocked;
  $('#send').disabled = blocked || listening || !draft.trim();
  $('#end').disabled = finishing || sending;
  $('#draft').disabled = blocked || listening;
  $('.signal-dot').classList.toggle('active', listening || speaking || waiting);
}
function renderChat() {
  if (view !== 'room') return;
  const box = $('#messages');
  const bottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  const existing = new Set(Array.from(box.querySelectorAll('[data-msg]'), x => x.dataset.msg));
  if (!session.messages.length && !box.children.length)
    box.append(el('p', 'empty', '讨论即将开始。你也可以先提出一个观点。'));
  if (session.messages.length) box.querySelector('.empty')?.remove();
  for (const msg of session.messages)
    if (!existing.has(msg.id)) box.append(evidenceLine(msg));
  if (bottom) box.scrollTop = box.scrollHeight;
  controls();
}
function accept(s) {
  if (!session || s.id !== session.id || s.revision < session.revision) return false;
  session = s;
  if (s.status === 'finished') {
    if (view !== 'review') showReview();
  } else
    renderChat();
  return true;
}
function expired() {
  return session && Date.now() >= session.expiresAt;
}
function clock() {
  if (view !== 'room') return;
  const sec = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000));
  txt('#clock',
      `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`);
  $('.timer').classList.toggle('late', sec < 61);
  if (!sec && !expiryAttempted && !sending) {
    expiryAttempted = true;
    finishRoom();
  }
}
function path(action) {
  return `sessions/${encodeURIComponent(session.id)}/${action}`;
}
function aiCount() {
  let n = 0;
  for (let i = session.messages.length - 1; i >= 0 && session.messages[i].speakerId !== 'user'; i--)
    n++;
  return n;
}
function takeFloor() {
  if (view !== 'room' || finishing || sending) return;
  held = true;
  generation++;
  clearTimeout(nextTimer);
  nextJob?.abort();
  nextJob = null;
  stopSpeech();
  const route = path('interrupt');
  if (!interruptJob) {
    const task = api(route, {})
                     .then(s => accept(s))
                     .catch(e => {
                       if (view === 'room') toast(e.message);
                     })
                     .finally(() => {
                       if (interruptJob === task) interruptJob = null;
                     });
    interruptJob = task;
  }
  controls();
}
function scheduleNext(ms = 850, manual = false) {
  clearTimeout(nextTimer);
  if (view !== 'room' || sending || finishing || held || speaking || listening || draft.trim() ||
      nextJob || nextFailed || expired() || aiCount() >= 2 || $('#finish-dialog').open)
    return;
  nextTimer = setTimeout(() => requestNext(manual), ms);
}
async function requestNext(manual) {
  if (interruptJob) await interruptJob;
  if (view !== 'room' || held || draft.trim() || finishing || sending || speaking || nextJob ||
      expired() || aiCount() >= 2 || $('#finish-dialog').open)
    return;
  const seq = generation, controller = new AbortController();
  nextJob = controller;
  controls();
  const before = session.messages.at(-1)?.id;
  try {
    const snapshot = await api(path('next'), {revision: session.revision}, controller.signal);
    if (generation !== seq || !accept(snapshot) || view !== 'room') return;
    const msg = snapshot.messages.at(-1);
    if (msg && msg.id !== before && msg.speakerId !== 'user') {
      held = false;
      speak(msg);
    } else if (manual)
      toast('当前正在等待你的发言。');
  } catch (e) {
    if (!controller.signal.aborted && view === 'room' && generation === seq) {
      nextFailed = true;
      toast(e.message);
    }
  } finally {
    if (nextJob === controller) {
      nextJob = null;
      controls();
      if (!speaking) scheduleNext();
    }
  }
}
function speak(msg) {
  if (!hasTts || muted || held || listening) return;
  stopSpeech();
  const ticket = speakSeq;
  const utterance = new SpeechSynthesisUtterance(msg.text);
  utterance.lang = 'zh-CN';
  utterance.rate = 1;
  const chinese = window.speechSynthesis.getVoices().filter(v => /^zh/i.test(v.lang));
  const index = config.teammates.findIndex(t => t.id === msg.speakerId);
  if (chinese.length) utterance.voice = chinese[Math.max(0, index) % chinese.length];
  const complete = () => {
    if (ticket !== speakSeq) return;
    clearTimeout(speechTimer);
    speaking = false;
    controls();
    scheduleNext();
  };
  utterance.onend = complete;
  utterance.onerror = complete;
  speaking = true;
  controls();
  try {
    window.speechSynthesis.speak(utterance);
    speechTimer = setTimeout(() => {
      if (ticket === speakSeq) {
        stopSpeech();
        controls();
        scheduleNext();
      }
    }, Math.max(9000, Math.min(90000, msg.text.length * 440)));
  } catch {
    complete();
  }
}
async function sendDraft() {
  const text = draft.trim();
  if (!text || view !== 'room' || sending || finishing || expired() || listening) return;
  if (!held) takeFloor();
  sending = true;
  controls();
  const key = draftKey || freshKey();
  draftKey = key;
  try {
    if (interruptJob) await interruptJob;
    const s = await api(path('turn'), {text, requestId: key});
    if (!accept(s) || view !== 'room') return;
    draft = '';
    draftKey = '';
    $('#draft').value = '';
    held = false;
    nextFailed = false;
  } catch (e) {
    toast(e.message);
  } finally {
    sending = false;
    controls();
    scheduleNext(350);
  }
}
function toggleMic() {
  if (listening) {
    try {
      rec.stop();
    } catch {
      stopRecognition();
      controls();
    }
    return;
  }
  if (!SR || sending || finishing || expired()) return;
  takeFloor();
  let capture;
  try {
    capture = new SR();
  } catch {
    toast('这台设备无法启动语音识别，可直接输入文字。');
    controls();
    return;
  }
  rec = capture;
  capture.lang = 'zh-CN';
  capture.interimResults = true;
  capture.continuous = false;
  const original = draft.trim();
  capture.onresult = event => {
    if (rec !== capture || view !== 'room') return;
    let words = '';
    for (let i = 0; i < event.results.length; i++) words += event.results[i][0].transcript;
    draft = [original, words.trim()].filter(Boolean).join(' ').slice(0, 2000);
    draftKey = '';
    $('#draft').value = draft;
    controls();
  };
  capture.onerror = event => {
    if (rec !== capture) return;
    const reason = {
      'not-allowed': '麦克风权限未开启。',
      'audio-capture': '未找到可用麦克风。',
      'network': '语音识别服务连接失败。',
      'no-speech': '没有识别到声音。'
    }[event.error];
    if (event.error !== 'aborted')
      toast((reason || '语音识别暂时不可用。') + '你可以直接输入文字。');
  };
  capture.onend = () => {
    if (rec === capture) {
      rec = null;
      listening = false;
      controls();
    }
  };
  try {
    capture.start();
    listening = true;
    controls();
  } catch {
    stopRecognition();
    controls();
    toast('未能启动话筒，可输入文字发言。');
  }
}
async function finishRoom() {
  if (!session || view !== 'room' || finishing || sending) return;
  const dlg = $('#finish-dialog');
  if (dlg.open) dlg.close();
  finishing = true;
  generation++;
  clearTimeout(nextTimer);
  nextJob?.abort();
  nextJob = null;
  stopSpeech();
  stopRecognition();
  controls();
  try {
    if (interruptJob) await interruptJob;
    const s = await api(path('finish'), {});
    accept(s);
  } catch (e) {
    try {
      const s = await api('sessions/' + encodeURIComponent(session.id));
      if (s.status === 'finished') {
        accept(s);
        toast(e.message);
        return;
      }
    } catch {
    }
    if (e.status === 502) {
      session = {...session, status: 'finished', review: null};
      showReview();
    }
    toast(e.message);
  } finally {
    finishing = false;
    controls();
    scheduleNext();
  }
}
function showReview() {
  clearLive();
  view = 'review';
  finishing = false;
  updateHeader();
  const s = session;
  if (saved('current', null) === s.id) save('current', null);
  const history = saved('history', []);
  if (!history.some(v => v.id === s.id))
    save('history', [{id: s.id, title: s.topic.title, at: Date.now()}, ...history].slice(0, 50));
  main.innerHTML =
      `<div class="page-head"><div><h1>本场复盘</h1><p id="review-topic"></p></div><button class="primary" id="again" type="button">再练一场 ${
          ico('arrow',
              16)}</button></div><section class="panel review-top"><h2>讨论回顾</h2><p id="summary"></p></section><div class="review-grid"><section class="panel">${
          heading('quote', '发言反馈')}<div id="items"></div></section><section class="panel">${
          heading(
              'chat', '讨论记录')}<div class="transcript" id="transcript"></div></section></div>`;
  txt('#review-topic',
      `${s.topic.title} · 我的发言 ${s.messages.filter(m => m.speakerId === 'user').length} 次`);
  txt('#summary', s.review?.summary || '讨论已结束，发言记录已保存。可以重新生成本场反馈。');
  listen('#again', () => {
    lineup = s.lineup || 'shared';
    useCustomTopic = s.topic.id === 'custom';
    if (useCustomTopic) customTopic = s.topic.prompt;
    else topicId = s.topic.id;
    personalities = Object.fromEntries((s.teammates || []).map(t => [t.id, t.personality || '']));
    duration = s.durationMinutes;
    showLobby();
  });
  const trans = $('#transcript');
  for (const msg of s.messages) trans.append(evidenceLine(msg));
  if (!s.messages.length) trans.append(el('p', 'empty', '本场没有发言记录。'));
  const list = $('#items');
  for (const x of s.review?.items || []) {
    const article = el('article', 'review-item');
    article.append(
        el('h3', '', x.title), el('p', '', x.observation), el('p', 'advice', x.suggestion));
    for (const id of x.evidenceIds || []) {
      const m = s.messages.find(v => v.id === id);
      if (!m) continue;
      const b = el('button', 'evidence');
      b.type = 'button';
      b.title = '定位到这条原话';
      b.innerHTML = ico('quote', 15);
      b.append(el('span', '', `${who(m.speakerId).name}：“${m.text}”`));
      b.onclick = () => {
        const row = Array.from(trans.children).find(r => r.dataset.msg === m.id);
        if (!row) return;
        trans.querySelectorAll('.highlight').forEach(v => v.classList.remove('highlight'));
        row.classList.add('highlight');
        row.tabIndex = -1;
        row.focus({preventScroll: true});
        row.scrollIntoView({block: 'nearest'});
      };
      article.append(b);
    }
    list.append(article);
  }
  if (!s.review) {
    const retry = el('button', 'soft-button', '重新生成复盘');
    retry.type = 'button';
    retry.onclick = async () => {
      retry.disabled = true;
      retry.textContent = '正在生成…';
      try {
        const updated = await api('sessions/' + encodeURIComponent(s.id) + '/finish', {});
        if (view === 'review' && session?.id === s.id) {
          session = updated;
          showReview();
        }
      } catch (e) {
        toast(e.message);
      } finally {
        retry.disabled = false;
        retry.textContent = '重新生成复盘';
      }
    };
    list.append(retry);
  } else if (!list.children.length)
    list.append(el('p', 'empty', '本场没有可引用的个人发言，下次可以先提出一个观点。'));
}
async function init() {
  try {
    config = await api('config');
    lineup = config.multiModel?.ready ? 'multi' : 'shared';
    const id = saved('current', null);
    if (id) {
      try {
        const s = await api('sessions/' + encodeURIComponent(id));
        openSession(s);
        return;
      } catch (e) {
        if (e.status !== 404) throw e;
        save('current', null);
      }
    }
    showLobby();
  } catch (e) {
    main.replaceChildren(el('p', 'empty', '无法打开训练室。' + e.message));
    const actions = el('div', 'row'), retry = el('button', 'primary', '重新连接');
    retry.onclick = init;
    actions.append(retry);
    if (config) {
      const back = el('button', 'quiet-button', '返回训练准备');
      back.onclick = () => {
        save('current', null);
        showLobby();
      };
      actions.append(back);
    }
    main.append(actions);
  }
}
listen('#notice button', () => $('#notice').hidden = true);
listen('#history-btn', () => {
  if (!config) return;
  if (view === 'lobby')
    showHistory();
  else if (view !== 'room')
    showLobby();
});
listen('#keep-talking', () => $('#finish-dialog').close());
$('#finish-dialog').addEventListener('close', () => scheduleNext());
listen('#confirm-finish', finishRoom);
window.addEventListener('pagehide', () => {
  clearLive();
});
init();
