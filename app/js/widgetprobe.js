// Test-run a widget out of the user's sight so the agent can see what it does: console
// output, uncaught errors, what is on its canvas, and the result of code run inside it.
// The widget gets the same kind of sandboxed srcdoc frame the chat uses, plus a probe script.

// Runs first inside the widget. Reports console output and errors to the parent and answers
// 'eval' and 'look' requests.
const PROBE = `<script>(function(){
var send=function(m){m.__wally='probe';try{parent.postMessage(m,'*')}catch(e){}};
var fmt=function(v){if(typeof v==='string')return v;if(v instanceof Error)return v.stack||String(v);try{return JSON.stringify(v)}catch(e){return String(v)}};
['log','info','warn','error','debug'].forEach(function(l){var o=console[l].bind(console);console[l]=function(){send({kind:'log',level:l,text:[].map.call(arguments,fmt).join(' ').slice(0,2000)});o.apply(null,arguments)}});
addEventListener('error',function(e){send({kind:'log',level:'uncaught',text:String(e.error&&e.error.stack||e.message)+(e.lineno?' (line '+e.lineno+')':'')})});
addEventListener('unhandledrejection',function(e){send({kind:'log',level:'uncaught',text:String(e.reason&&e.reason.stack||e.reason)})});
var look=function(done){
  var cs=[].slice.call(document.querySelectorAll('canvas')).sort(function(a,b){return b.width*b.height-a.width*a.height});
  var out={title:document.title,text:(document.body?document.body.innerText:'').slice(0,1500),elements:document.querySelectorAll('*').length,canvases:cs.map(function(c){return c.width+'x'+c.height})};
  if(!cs.length)return done(out);
  var fired=false;var grab=function(){if(fired)return;fired=true;try{out.image=cs[0].toDataURL('image/png')}catch(e){out.imageError=String(e)}done(out)};
  requestAnimationFrame(grab);setTimeout(grab,400);
};
addEventListener('message',function(e){var m=e.data;if(!m||m.__wally!=='probe-req')return;
  if(m.kind==='look')look(function(o){send({kind:'reply',id:m.id,value:o})});
  if(m.kind==='eval'){var F=Object.getPrototypeOf(async function(){}).constructor;
    Promise.resolve().then(function(){return new F(m.code)()}).then(function(v){var p;try{p=v===undefined?'undefined':JSON.parse(JSON.stringify(v))}catch(x){p=String(v)}send({kind:'reply',id:m.id,value:p})},function(err){send({kind:'reply',id:m.id,error:String(err&&err.stack||err)})});}
});
})();</script>`;

function withProbe(html) {
  const m = /<head[^>]*>/i.exec(html) || /<html[^>]*>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + PROBE + html.slice(m.index + m[0].length);
  return PROBE + html;
}

/**
 * Run html in a hidden frame. Resolves to
 * { logs: [{level, text}], result?, resultError?, look: { title, text, elements, canvases, image? } }.
 */
export async function inspectWidget({ html, code, waitMs = 1500, width = 480, height = 360, timeoutMs = 15000 }) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  // On screen but invisible: a frame scrolled out of view has its animation frames throttled.
  frame.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;border:0;opacity:0;pointer-events:none;z-index:-1`;
  const logs = [];
  const waiting = new Map();
  let seq = 0;
  const onMessage = (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || m.__wally !== 'probe') return;
    if (m.kind === 'log') { if (logs.length < 200) logs.push({ level: m.level, text: m.text }); }
    else if (m.kind === 'reply') { waiting.get(m.id)?.(m); waiting.delete(m.id); }
  };
  const ask = (req, ms) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`The widget did not answer within ${ms} ms (it may be stuck in a loop or failed to load).`)); }, ms);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    frame.contentWindow.postMessage({ __wally: 'probe-req', id, ...req }, '*');
  });
  addEventListener('message', onMessage);
  try {
    frame.srcdoc = withProbe(String(html));
    await new Promise((resolve) => { frame.onload = resolve; document.body.append(frame); setTimeout(resolve, 5000); });
    await new Promise((r) => setTimeout(r, Math.min(Math.max(waitMs, 0), 10000)));
    const out = { logs };
    if (code) {
      try {
        const r = await ask({ kind: 'eval', code }, timeoutMs);
        if (r.error) out.resultError = r.error; else out.result = r.value;
      } catch (e) { out.resultError = e.message; }
    }
    try { out.look = (await ask({ kind: 'look' }, 3000)).value; } catch (e) { out.look = { error: e.message }; }
    return out;
  } finally {
    removeEventListener('message', onMessage);
    frame.remove();
  }
}
