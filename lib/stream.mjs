// Only expose the speech string, never raw JSON, reasoning or tool arguments.
function speechPrefix(raw) {
  const m = /"speech"\s*:\s*"((?:[^"\\]|\\.)*)/u.exec(raw);
  if (!m) return '';
  const prefix = m[1].replace(/\\u[0-9a-f]{0,3}$/i,'');
  try { return JSON.parse('"'+prefix+'"').replace(/[\uD800-\uDBFF]$/,''); }
  catch { return ''; }
}
export async function streamedMessage(response, onText, structured) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    return (await response.json())?.choices?.[0]?.message;
  }
  const message = {content:'', tool_calls:[]};
  let buffer='', finished=false, shown='';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer+=chunk;
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('\n');
      if (!data) continue;
      if (data==='[DONE]') {
        if (!finished) throw new Error('Incomplete model stream');
        return message;
      }
      const choice = JSON.parse(data).choices?.[0];
      if (!choice) continue;
      const delta = choice.delta || {};
      if (choice.finish_reason) {
        if (!['stop','tool_calls'].includes(choice.finish_reason)) throw new Error('Truncated model stream');
        finished = true;
      }
      if (delta.reasoning_content) message.reasoning_content=(message.reasoning_content||'')+delta.reasoning_content;
      for (const piece of delta.tool_calls || []) {
        const i = piece.index;
        if (!Number.isInteger(i) || i<0 || i>=4) throw new Error('Invalid tool index');
        const call = message.tool_calls[i] ??= {id:'',type:'function',function:{name:'',arguments:''}};
        call.id += piece.id || '';
        call.function.name += piece.function?.name || '';
        call.function.arguments += piece.function?.arguments || '';
      }
      if (delta.content) {
        message.content += delta.content;
        const next = structured ? speechPrefix(message.content) : message.content;
        if (next.length>shown.length && !message.tool_calls.length) {
          onText(next.slice(shown.length));
          shown=next;
        }
      }
    }
  }
  if (!finished) throw new Error('Incomplete model stream');
  return message;
}
