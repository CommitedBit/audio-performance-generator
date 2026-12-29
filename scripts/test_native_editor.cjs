#!/usr/bin/env node
// One synthetic request against an already running, isolated Story Theater stack.
// NODE_PATH=<playwright node_modules> node scripts/test_native_editor.cjs http://127.0.0.1:8000/ --capability voice --provider chatterbox
'use strict';
const { createHash } = require('node:crypto');
const { isDeepStrictEqual, parseArgs } = require('node:util');

class CheckFailed extends Error {}
function check(value, reason) {
  if (!value) throw new CheckFailed(reason);
}
const labels = {voice: 'Voice', sfx: 'SFX', music: 'Music'};
const prompts = {
  voice: 'The lantern is lit. We can begin the rehearsal.',
  sfx: 'A gentle wooden knock inside a quiet room.',
  music: 'Original instrumental cue, delicate marimba and soft pizzicato strings, no vocals.',
};

function parseCli(args) {
  const {values, positionals, tokens} = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      engine: {type:'string', default:'chromium'}, capability: {type:'string'}, provider: {type:'string'},
      seconds: {type:'string'}, prompt: {type:'string'}, 'timeout-ms': {type:'string'}, stub: {type:'boolean'},
    },
  });
  const names = tokens.filter(t => t.kind === 'option').map(t => t.name);
  check(names.length === new Set(names).size, 'Duplicate option');
  const [url] = positionals;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(url);
  check(positionals.length === 1 && match && Number(match[1]) <= 65535, 'Use http://127.0.0.1:<port>/ only');
  const {capability, provider, engine, stub = false} = values;
  check(Object.hasOwn(labels,capability) && provider && /^[a-z0-9][a-z0-9._-]*$/.test(provider), 'Provide capability and provider ID');
  check(stub ? provider === 'stub-' + capability : !/^(stub|placeholder|elevenlabs)/.test(provider), 'Provider mode mismatch');
  check(['chromium','webkit'].includes(engine), 'Unsupported browser');
  const prompt = (values.prompt ?? prompts[capability]).trim().replace(/\r\n?/g,'\n');
  check(prompt.length > 0 && prompt.length <= 5000, 'Invalid synthetic prompt');
  const seconds = values.seconds === undefined ? undefined : Number(values.seconds);
  const timeout = Number(values['timeout-ms'] ?? 600000);
  check(seconds === undefined || (seconds > 0 && Number.isFinite(seconds)), 'Invalid seconds');
  check(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647, 'Invalid timeout');
  const voice = capability === 'voice' ? (stub ? 'stub-a' : 'default') : undefined;
  const kind = capability === 'voice' ? 'speech' : capability;
  return {url, origin:new URL(url).origin, engine, capability, provider, prompt, seconds, timeout, stub, voice, kind};
}

function checkModel(config, catalog) {
  const rows = catalog.providers.filter(p => p.id === config.provider);
  const [model] = rows;
  check(rows.length === 1 && model.available === true && model.remote === false &&
    model.capability === config.capability, 'Missing, unavailable, ambiguous or remote provider');
  check(config.stub ? model.name === 'Placeholder ' + (config.capability === 'sfx' ? 'SFX' : config.capability)
    : !/placeholder|\bstub\b/i.test(model.name), 'Unexpected model name');
  if (config.voice) {
    const choices = model.voices.filter(v => v.id === config.voice);
    check(choices.length === 1 && choices[0].cloned === false, 'Built-in voice unavailable');
  }
  const spec = model.params.find(p => p.name === 'seconds');
  check(config.seconds === undefined || (spec && config.seconds >= (spec.minimum ?? 0)
    && config.seconds <= (spec.maximum ?? Infinity)), 'Length unsupported by model');
  return model;
}

// Local providers share providers.base.pcm_to_wav (canonical 16-bit PCM).
function inspectWav(bytes, meta) {
  check(bytes.length > 44 && bytes.toString('latin1',0,4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString('latin1',8,16) === 'WAVEfmt ' && bytes.readUInt32LE(16) === 16 &&
    bytes.readUInt16LE(20) === 1 && bytes.readUInt16LE(34) === 16 && bytes.toString('latin1',36,40) === 'data' &&
    bytes.readUInt32LE(40) === bytes.length - 44, 'Expected a complete local PCM16 WAV');
  const channels = bytes.readUInt16LE(22);
  const rate = bytes.readUInt32LE(24);
  const frames = (bytes.length - 44) / (channels * 2);
  check([1,2].includes(channels) && rate > 0 && Number.isInteger(frames) && bytes.readUInt16LE(32) === channels * 2 &&
    bytes.readUInt32LE(28) === rate * channels * 2 && meta.sample_rate === rate &&
    Number.isFinite(meta.duration) && Math.abs(frames / rate - meta.duration) < 1 / rate, 'WAV metadata mismatch');
  let varied = false;
  for (let i = 44 + 2 * channels; i < bytes.length; i += 2) {
    if (bytes.readInt16LE(i) !== bytes.readInt16LE(i - 2 * channels)) { varied = true; break; }
  }
  check(varied, 'Empty or constant audio');
  return {bytes:bytes.length, channels, sample_rate:rate, frames, duration:frames / rate,
    sha256:createHash('sha256').update(bytes).digest('hex')};
}

function guard(c, state) {
  const submit = '/api/v1/audio/' + c.kind + (c.voice ? '?wait=false' : '');
  return async route => {
    const req = route.request();
    const url = new URL(req.url());
    check(url.origin === c.origin && !url.username && !url.password, 'Blocked external request');
    const path = url.pathname + url.search;
    const method = req.method();
    const headers = req.headers();
    check(!['authorization','x-api-key','x-story-account','x-story-project','cookie'].some(k => k in headers),
      'Credentials or account scope detected');
    const session = path === '/api/v1/session';
    const models = path === '/api/v1/models';
    const poll = state.job && path === '/api/v1/jobs/' + state.job.id;
    const audio = state.job?.status === 'done' && path === '/api' + state.job.audio_url;
    if (method === 'POST') {
      check(state.armed && !state.submitted && state.session && state.model && path === submit, 'Unexpected submission');
      const expected = {provider:c.provider, prompt:c.prompt, params:{}};
      if (c.voice) expected.voice_id = c.voice;
      if (state.seconds !== undefined) expected.seconds = state.seconds;
      check(isDeepStrictEqual(req.postDataJSON(),expected), 'Submission differs from selection');
      state.submitted = 1; // Consume before forwarding, including on an uncertain response.
    } else {
      check(method === 'GET' && (session || !url.pathname.startsWith('/api/') ||
        (state.session && (models || poll || audio))), 'Unexpected API request');
    }
    // A redirect can otherwise escape Playwright's request interception.
    const res = await route.fetch({maxRedirects:0, maxRetries:0, timeout:c.timeout});
    const status = res.status();
    check(!res.headers()['set-cookie'] && !(status >= 300 && status < 400), 'Unexpected cookie or redirect');
    if (session) {
      check(status === 404, 'Requires accounts disabled (session HTTP 404)');
      state.session = (state.session ?? 0) + 1;
    } else if (models) {
      check(status === 200, 'Model discovery failed');
      state.model = checkModel(c, await res.json());
    } else if (method === 'POST' || poll) {
      check(status === 200 || (method === 'POST' && status === 202), 'Job HTTP ' + status);
      const job = await res.json();
      check(/^(?:[\w.-]+:)?[a-f0-9]{32}$/.test(job.id) && (!state.job || state.job.id === job.id) &&
        job.kind === c.kind && job.meta?.provider === c.provider, 'Job identity or provider mismatch');
      state.job = job;
      check(['queued','running','done'].includes(job.status) && !job.error, 'Generation failed or cancelled');
      if (job.status === 'done') {
        check(/^[a-f0-9]{32}$/.test(job.audio_id) && job.audio_url === '/v1/audio/' + job.audio_id &&
          job.meta.mime === 'audio/wav', 'Unexpected recording result');
      }
    } else if (audio) {
      check(status === 200 && !state.wav && res.headers()['content-type']?.split(';')[0] === 'audio/wav',
        'Expected one full WAV response');
      state.wav = inspectWav(await res.body(),state.job.meta);
    }
    await route.fulfill({response:res});
  };
}
module.exports = {parseCli, checkModel, inspectWav, guard, installProbe, checkPlayback, journey};

// Inject only in the disposable test context. Keep the editor's real decoder,
// clip gain, clock and source. Put a separate silent gain before the destination.
function installProbe() {
  const receipts = new WeakMap(), targets = new WeakMap(), sinks = new WeakMap();
  const evidence = {starts:0, stops:0, stop_click:false, ended:false, disconnected:false};
  const {connect, disconnect} = AudioNode.prototype;
  const {start, stop} = AudioBufferSourceNode.prototype;
  const {decodeAudioData} = BaseAudioContext.prototype;
  let source, when;
  BaseAudioContext.prototype.decodeAudioData = async function(data, ...args) {
    // The decoder detaches the ArrayBuffer, so hash its bytes before passing it on.
    const bytes = data.byteLength;
    const digest = await crypto.subtle.digest('SHA-256',data);
    const buffer = await decodeAudioData.call(this,data,...args);
    const sha256 = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,'0')).join('');
    receipts.set(buffer,{bytes,sha256});
    return buffer;
  };
  AudioNode.prototype.connect = function(destination,...args) {
    if (destination === this.context.destination) {
      const sink = this.context.createGain();
      sink.gain.value = 0;
      if (sink.gain.value !== 0) throw new Error('Silent sink unavailable');
      connect.call(sink,destination);
      connect.call(this,sink,...args);
      sinks.set(this,sink);
      return destination;
    }
    targets.set(this,destination);
    return connect.call(this,destination,...args);
  };
  AudioNode.prototype.disconnect = function(...args) {
    const result = disconnect.call(this,...args);
    if (source && targets.get(source) === this) evidence.disconnected = true;
    return result;
  };
  AudioBufferSourceNode.prototype.start = function(at, offset, duration) {
    const sink = sinks.get(targets.get(this));
    const buffer = this.buffer;
    if (sink?.gain.value !== 0 || !receipts.has(buffer) || source) throw new Error('Unverified playback graph');
    this.addEventListener('ended',() => { evidence.ended = true; },{once:true});
    start.call(this,at,offset,duration);
    source = this;
    when = at;
    evidence.starts++;
    Object.assign(evidence, receipts.get(buffer), {offset, duration, sink_gain:sink.gain.value,
      sample_rate:buffer.sampleRate, channels:buffer.numberOfChannels, frames:buffer.length, decoded_duration:buffer.duration});
  };
  document.addEventListener('click',event => {
    if (event.isTrusted && event.target.closest('button')?.textContent.trim() === 'Stop' && !evidence.ended) {
      evidence.stop_click = true;
    }
  },true);
  AudioBufferSourceNode.prototype.stop = function(...args) {
    const result = stop.call(this,...args);
    if (source === this && !evidence.ended) {
      evidence.stops++;
      evidence.elapsed = this.context.currentTime - when;
    }
    return result;
  };
  window.editorProbe = () => ({...evidence, playing:!!source && source.context.state === 'running' &&
    source.context.currentTime > when && !evidence.ended && !evidence.stops});
}

function checkPlayback(p, wav, offset, engine) {
  // WebKit can omit ended for a source whose gain was immediately disconnected.
  // Still require the real trusted Stop, native stop() and disconnect() in both.
  check(p.starts === 1 && p.sink_gain === 0 && p.stops === 1 && p.stop_click &&
    (p.ended || engine === 'webkit') && p.disconnected && !p.playing &&
    p.elapsed > 0 && p.elapsed < p.duration, 'Expected one muted source stopped during playback');
  check(p.bytes === wav.bytes && p.sha256 === wav.sha256 && p.channels === wav.channels &&
    Number.isInteger(p.sample_rate) && p.sample_rate > 0 && Number.isSafeInteger(p.frames) && p.frames > 0 &&
    Math.abs(p.frames / p.sample_rate - p.decoded_duration) < 1e-6,
    'Decoded source differs from downloaded WAV');
  // Browsers resample to the active AudioContext rate. Allow one decoded frame.
  const tolerance = 1 / p.sample_rate + 1e-6;
  check(Math.abs(p.decoded_duration - wav.duration) <= tolerance && Math.abs(p.offset - offset) < 1e-6 &&
    Math.abs(p.duration - (wav.duration - offset)) <= tolerance, 'Playback did not follow the trim');
}

async function silentPlayback(page, button, wav, offset, engine) {
  check(await page.evaluate(() => typeof window.editorProbe === 'function'), 'Silent probe unavailable');
  const errors = page.locator('.playback-error');
  await button('Play').click();
  await page.waitForFunction(() => window.editorProbe().playing || document.querySelector('.playback-error'));
  check(await errors.count() === 0 && await button('Play').isDisabled(), 'Editor could not play the clip');
  await button('Stop').click();
  await page.waitForFunction(webkit => {
    const p = window.editorProbe();
    return (p.disconnected && (p.ended || webkit)) || document.querySelector('.playback-error');
  }, engine === 'webkit');
  const result = await page.evaluate(() => window.editorProbe());
  checkPlayback(result,wav,offset,engine);
  check(await errors.count() === 0 && await button('Play').isEnabled() && await button('Stop').isDisabled(),
    'Editor did not return to stopped state');
  return result;
}

// The legacy editor caches only audio. Never equate a cache hit with a saved story.
async function cachedDigest(page) {
  return page.evaluate(async () => {
    function read(request) {
      return new Promise((resolve,reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onupgradeneeded = () => request.transaction.abort();
      });
    }
    const db = await read(indexedDB.open('keyval-store'));
    try {
      const items = await read(db.transaction('keyval').objectStore('keyval').getAll());
      if (items.length !== 1 || !(items[0] instanceof Blob)) return null;
      const hash = await crypto.subtle.digest('SHA-256', await items[0].arrayBuffer());
      return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2,'0')).join('');
    } finally { db.close(); }
  });
}

async function journey(page, c, state) {
  state.phase = 'opening editor';
  await page.goto(c.url, {waitUntil:'domcontentloaded'});
  const label = labels[c.capability];
  const button = name => page.getByRole('button',{name, exact:true});
  await button(label).click();
  const clip = page.locator('.timeline .clip');
  check(state.session === 1 && await clip.count() === 0, 'Unexpected initial editor state');

  state.phase = 'selecting local model';
  const picker = page.getByRole('combobox',{name:'Model', exact:true});
  await picker.selectOption(c.provider);
  check(state.model && await picker.inputValue() === c.provider &&
    await picker.locator('option:checked').textContent() === state.model.name, 'Selected model mismatch');
  if (c.voice) await page.getByRole('combobox',{name:'Voice',exact:true}).selectOption(c.voice);
  if (state.model.params.some(p => p.name === 'seconds')) {
    const length = page.getByRole('spinbutton',{name:'Length in seconds'});
    if (c.seconds !== undefined) await length.fill(String(c.seconds));
    state.seconds = Number(await length.inputValue());
    check(state.seconds > 0 && (c.seconds === undefined || c.seconds === state.seconds), 'Unexpected duration selection');
  }
  await page.locator('textarea').fill(c.prompt);
  state.phase = 'generating';
  state.armed = true;
  await button('Generate ' + label).click();
  await clip.or(page.locator('.panel .error')).first().waitFor({timeout:c.timeout});
  check(state.submitted === 1 && state.job?.status === 'done' && state.wav, 'Missing completed generation');
  state.phase = 'checking timeline';
  check(await clip.count() === 1 && await clip.getAttribute('title') === c.prompt &&
    await clip.locator('..').locator('.track-label').textContent() === label, 'Unexpected timeline placement');
  const geometry = () => clip.evaluate(e => ({left: parseFloat(e.style.left), width: parseFloat(e.style.width)}));
  const before = await geometry();
  check(before.left === 0 && Math.abs(before.width - state.wav.duration * 100) < 0.1, 'Duration mismatch on timeline');
  state.phase = 'trimming left handle';
  const handle = clip.locator('.left-handle');
  await handle.scrollIntoViewIfNeeded();
  const box = await handle.boundingBox();
  const delta = Math.min(25, Math.floor((before.width - 10) / 2));
  check(box && delta > 0, 'Clip too short for a trim');
  const x = Math.floor(box.x + box.width / 2), y = Math.floor(box.y + box.height / 2);
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x + delta,y,{steps:4});
  await page.mouse.up();
  await page.waitForFunction(() => {
    const el = document.querySelector('.timeline .clip');
    return el && parseFloat(el.style.left) > 0;
  });
  // Inspect after pointer release and a render, never the drag preview alone.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const after = await geometry();
  check(Math.abs(after.left - delta) < 0.1 && Math.abs(after.width + delta - before.width) < 0.1,
    'Left trim failed or moved the far edge');
  state.phase = 'playing and stopping trimmed clip silently';
  const playback = await silentPlayback(page,button,state.wav,delta / 100,c.engine);
  state.phase = 'reloading legacy editor';
  state.armed = false;
  state.model = null;
  await page.reload({waitUntil:'domcontentloaded'});
  await button(label).click();
  await picker.selectOption(c.provider);
  check(state.session === 2 && state.model && await clip.count() === 0 && state.submitted === 1,
    'Unexpected state after reload');
  check(await cachedDigest(page) === state.wav.sha256, 'WAV cache mismatch after reload');
  return {
    ok:true, scope:'accounts disabled, disposable context, online reload', engine:c.engine,
    stub:c.stub, capability:c.capability, provider:c.provider, voice_id:c.voice, requested_seconds:state.seconds,
    submissions:state.submitted, job_id:state.job.id, status:state.job.status, result_provider:state.job.meta.provider,
    audio_id:state.job.audio_id, wav:state.wav, timeline:{track:label, clips:1, prompt_matched:true,
      trim_start_seconds:after.left / 100, trimmed_duration_seconds:after.width / 100},
    reload:{clips:0, timeline:'in-memory only', cached_wav_matches:true}, playback_tested:true, playback,
  };
}

async function main(state) {
  const c = parseCli(process.argv.slice(2));
  state.phase = 'launching browser';
  const engine = require('playwright')[c.engine];
  const options = {serviceWorkers:'block', acceptDownloads:false, viewport:{width:1440,height:980}};
  // WebKit private mode cannot cache Blob values in IndexedDB. The empty
  // path asks Playwright for a new temporary profile removed on close.
  const browser = c.engine === 'webkit'
    ? await engine.launchPersistentContext('',{...options,headless:true,timeout:c.timeout})
    : await engine.launch({headless:true,timeout:c.timeout});
  let timer;
  try {
    const context = c.engine === 'webkit' ? browser : await browser.newContext(options);
    await context.addInitScript(installProbe);
    context.setDefaultTimeout(Math.min(c.timeout,20000));
    let fail;
    const failure = new Promise((_,reject) => { fail = reject; });
    const intercept = guard(c,state);
    await context.route('**/*',async route => {
      try { await intercept(route); }
      catch (error) {
        fail(error);
        await route.abort().catch(() => {});
      }
    });
    await context.routeWebSocket('**/*', ws => ws.close());
    const page = await context.newPage();
    page.on('pageerror',() => fail(new CheckFailed('Editor JavaScript error')));
    timer = setTimeout(() => fail(new CheckFailed('Session timeout')), c.timeout);
    return await Promise.race([journey(page,c,state), failure]);
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

if (require.main === module) {
  const state = {phase:'parsing arguments'};
  main(state).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Browser errors can include request headers, page content or prompts.
    console.log(JSON.stringify({ok:false, phase:state.phase, submissions:state.submitted ?? 0,
      job_id:state.job?.id, error:error instanceof CheckFailed ? error.message : error.name}));
    process.exitCode = 1;
  });
}
