/* 管理界面五功能页（左设定、右试用，plan-backend §3.4）：LLM/翻译/ASR/OCR/下载器。
   依赖 admin.js 的公共工具（el/badge/api/saveCfg/field/select/fmtSize/settingsCard）。
   文案经 t()（i18n.js）中英双语；语言表与扩展端 i18n.js TRANSLATE_LANGS 对齐（42 种）。 */
'use strict';

const PAGES = {};

// ===== LLM =====

PAGES.llm = async function (main) {
  main.innerHTML = '';
  main.append(el('h1', {}, t('LLM (llama.cpp)')));
  const wrap = el('div', { class: 'cols' });
  const left = el('div', { class: 'col-left' });
  const right = el('div', { class: 'col-right' });
  wrap.append(left, right);

  const cfg = (await api('/api/config')).config || {};
  const st = await api('/api/llm/status').catch(() => ({}));
  // 卡片清单由下方编辑器统一拉取（/api/llm/models），此处只留引用供下拉回填
  let cards = [];

  // ---- 通用设定（默认模型 + 内部端口 + ctx + 并行槽位 + mode + idle） ----
  let selTouched = false;
  const port = el('input', { type: 'number', value: cfg.llm?.port ?? 7788 });
  const ctx = el('input', { type: 'number', value: cfg.llm?.ctx ?? 16384 });
  const par = el('input', { type: 'number', value: cfg.llm?.parallel ?? 2, min: '1' });
  const mode = select([['resident', t('resident (always on)')], ['on-demand', t('on-demand')]],
    cfg.llm?.mode ?? 'resident');
  const idle = el('input', { type: 'number', value: cfg.llm?.idle_timeout ?? 600 });
  const modelSel = el('select', { onchange: () => { selTouched = true; editor.expand(modelSel.value); } });
  function fillModelSel() {
    // 轮询重绘不重置用户选择：动过下拉后以当前值为准
    const cur = selTouched ? modelSel.value : (cfg.llm?.model || '').toLowerCase();
    modelSel.innerHTML = '';
    for (const c of cards) {
      modelSel.append(el('option', {
        value: c.name,
        ...(String(cur).toLowerCase() === String(c.name).toLowerCase() ? { selected: '' } : {}),
      }, c.name));  // 下拉只显卡片名；说明/下载状态看下方「模型卡片」区
    }
  }
  const setCard = settingsCard(t('General Settings'), [
    [t('Default model'), modelSel],
    [t('Internal port'), port],
    [t('Context length (ctx)'), ctx, t('Per-request context; total context sent to llama-server = ctx × parallel slots')],
    [t('Parallel slots'), par, t('Concurrent inference slots (-np) on llama-server; requests beyond this queue')],
    [t('Run mode'), mode],
    [t('Idle exit (seconds, on-demand only)'), idle],
  ], (inputs, hint) => saveCfg('llm', {
    model: inputs[0].value,
    port: Number(inputs[1].value) || 7788,
    ctx: Number(inputs[2].value) || 16384,
    parallel: Math.max(1, Number(inputs[3].value) || 2),
    mode: inputs[4].value,
    idle_timeout: Number(inputs[5].value) || 600,
  }, hint));
  setCard.prepend(el('div', { class: 'hint' },
    t('Status: {s} · internal port {p} · saving General Settings auto-reloads llama-server', {
      // 三态——running=探活 200；starting=进程活但未就绪（下载/加载模型中）
      s: st.running ? t('llama-server running')
        : st.starting ? t('llama-server starting') : t('not running'),
      p: st.port ?? cfg.llm?.port ?? 7788,
    })));
  left.append(setCard);

  // ---- 模型卡片（可编辑；ui/cards.js 共用组件）：选上方下拉即展开该卡 ----
  const editor = ModelCardEditor({
    base: '/api/llm/models',
    hint: t('Pick "Default model" above or click a card in the list — its details show in the form below. Built-in cards are read-only — edits are saved as a new card. Models auto-download at llama-server startup (HF → hf-mirror → fallback URL) into the HF hub cache.'),
    onChanged: async (name) => {
      await editor.refresh(name);
      cards = editor.cards();
      fillModelSel();
    },
    onSetDefault: async (name) => {
      const r = await saveCfg('llm', { model: name }, setCard.hint);
      if (!r) return;
      modelSel.value = name;  // 下拉与「默认」徽标同步
      selTouched = true;
      await editor.refresh(name);
      cards = editor.cards();
      fillModelSel();
    },
  });
  left.append(editor.el);
  editor.refresh().then(() => {
    cards = editor.cards();
    fillModelSel();
    editor.expand(cfg.llm?.model);  // 默认展开当前所选卡
  });

  // ---- 试用（对话 + 图片上传，OpenAI 兼容 /v1/chat/completions 流式） ----
  const msgs = [];
  const list = el('div', { class: 'chat' });
  let imageData = null;  // dataURL，附加到下一条 user 消息
  const fileInput = el('input', { type: 'file', accept: 'image/*' });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => { imageData = reader.result; preview.src = imageData; };
    reader.readAsDataURL(f);
  });
  const preview = el('img', { class: 'thumb hidden', alt: 'preview' });
  const clearImg = el('button', {
    class: 'btn ghost hidden',
    onclick: () => { imageData = null; preview.src = ''; preview.classList.add('hidden'); clearImg.classList.add('hidden'); },
  }, t('Remove image'));
  const input = el('textarea', { rows: 8, placeholder: t('Type a message (optionally attach an image)…') });
  // 思考开关（默认不思考）——llama.cpp /v1/chat/completions 支持请求级
  // chat_template_kwargs 硬开关；Qwen3/Qwen3.5 系模板默认 enable_thinking=true 须显式关，
  // 其他模板忽略未知 kwargs 无害
  const thinkChk = el('input', { type: 'checkbox' });
  const send = el('button', {
    class: 'btn primary',
    onclick: async () => {
      const text = input.value.trim();
      if (!text && !imageData) return;
      const content = imageData
        ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: imageData } }]
        : text;
      msgs.push({ role: 'user', content });
      renderMsgs();
      input.value = ''; imageData = null;
      preview.classList.add('hidden'); clearImg.classList.add('hidden');
      send.disabled = true;
      const bubble = el('div', { class: 'msg assistant hint' }, t('Generating…'));
      list.append(bubble);
      try {
        // 流式：SSE data: 行逐 delta 追加（reasoning_content=思考过程，content=正文）
        const resp = await fetch('/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // max_tokens 兜底——不传时 llama-server 默认无限生成
          // （n_predict=-1），部分模型 EOS 收敛不干脆会输出超长；4096 给
          // thinking 模型留思考空间。请求级思考硬开关——默认不思考
          // （thinkChk 未勾传 false），勾选后 Qwen3/Qwen3.5 系模板输出 reasoning_content
          body: JSON.stringify({ model: 'local', messages: msgs, stream: true, max_tokens: 4096,
            chat_template_kwargs: { enable_thinking: thinkChk.checked } }),
        });
        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          throw new Error(data.error?.message || data.message || data.error || `HTTP ${resp.status}`);
        }
        bubble.classList.remove('hint');
        // --jinja 把 <think> 内容放 delta.reasoning_content——灰字实时滚动，
        // 完成后折叠进「思考过程」区
        const thinkBox = el('div', { class: 'msg-think hidden' });
        const mainBox = el('div', {});
        bubble.append(thinkBox, mainBox);
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let acc = '';
        let think = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            const s = line.trim();
            if (!s.startsWith('data:')) continue;
            const payload = s.slice(5).trim();
            if (payload === '[DONE]') continue;
            try {
              const j = JSON.parse(payload);
              const d = j.choices?.[0]?.delta || {};
              think += d.reasoning_content || '';
              acc += d.content || '';
              if (think) {
                thinkBox.textContent = think;
                thinkBox.classList.remove('hidden');
              }
              mainBox.textContent = acc;
              list.scrollTop = list.scrollHeight;
            } catch (_e) { /* 忽略不完整 JSON 行 */ }
          }
        }
        bubble.remove();
        const out = { role: 'assistant', content: acc };
        if (think) out.reasoning = think;  // 思考过程随气泡保留（历史折叠显示）
        msgs.push(out);
        renderMsgs();
      } catch (e) {
        bubble.classList.add('hint');
        bubble.textContent = t('Failed: {msg}', { msg: e.message });
      }
      send.disabled = false;
    },
  }, t('Send'));
  function renderMsgs() {
    list.innerHTML = '';
    for (const m of msgs) {
      const text = typeof m.content === 'string'
        ? m.content
        : m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
          + (m.content.some((p) => p.type === 'image_url') ? t(' [image]') : '');
      if (m.role === 'assistant' && m.reasoning) {
        // 带思考过程的消息——思考折叠区（默认收起，点击展开）+ 正文
        list.append(el('div', { class: 'msg assistant' },
          el('details', { class: 'msg-think' },
            el('summary', {}, t('Thought process')),
            el('div', {}, m.reasoning)),
          el('div', {}, text)));
      } else {
        list.append(el('div', { class: `msg ${m.role}` }, text));
      }
    }
    list.scrollTop = list.scrollHeight;
  }
  const chatCard = el('div', { class: 'card' },
    el('h2', {}, t('Playground · Chat')),
    list, preview, clearImg,
    el('div', { class: 'chatbar' }, fileInput,
      el('span', { class: 'hint' }, t('Attach image (multimodal image_url)'))),
    input,
    el('div', { class: 'chatbar' },
      el('label', { class: 'hint' }, thinkChk, t('Think')),
      send,
      el('button', { class: 'btn ghost', onclick: () => { msgs.length = 0; renderMsgs(); } }, t('Clear chat'))));
  right.append(chatCard);
  main.append(wrap);
};

// ===== 翻译 =====

// 42 种语言，顺序与扩展端 src/lib/i18n.js TRANSLATE_LANGS 一致
const LANGS = [
  ['en', 'English'], ['zh', 'Chinese'], ['hi', 'Hindi'], ['es', 'Spanish'], ['fr', 'French'],
  ['ar', 'Arabic'], ['bn', 'Bengali'], ['pt', 'Portuguese'], ['ru', 'Russian'], ['ur', 'Urdu'],
  ['id', 'Indonesian'], ['de', 'German'], ['ja', 'Japanese'], ['tr', 'Turkish'], ['fil', 'Filipino'],
  ['vi', 'Vietnamese'], ['ta', 'Tamil'], ['ko', 'Korean'], ['fa', 'Persian'], ['it', 'Italian'],
  ['ms', 'Malay'], ['pl', 'Polish'], ['uk', 'Ukrainian'], ['nl', 'Dutch'], ['ro', 'Romanian'],
  ['sh', 'Serbo-Croatian'], ['el', 'Greek'], ['hu', 'Hungarian'], ['cs', 'Czech'], ['sv', 'Swedish'],
  ['he', 'Hebrew'], ['bg', 'Bulgarian'], ['da', 'Danish'], ['fi', 'Finnish'], ['nb', 'Norwegian Bokmål'],
  ['sk', 'Slovak'], ['ca', 'Catalan'], ['lt', 'Lithuanian'], ['sl', 'Slovenian'], ['mk', 'Macedonian'],
  ['lv', 'Latvian'], ['is', 'Icelandic'],
];

PAGES.translate = async function (main) {
  main.innerHTML = '';
  main.append(el('h1', {}, t('Translate')));
  // 双栏同 LLM 页：左列设定+模型卡片上下堆叠（不并排挤成窄条），右列试用
  const wrap = el('div', { class: 'cols' });
  const left = el('div', { class: 'col-left' });
  const right = el('div', { class: 'col-right' });
  wrap.append(left, right);

  // ---- 设定（下拉元素=模型，标签=模型名）+ 模型卡片（可编辑，ui/cards.js） ----
  const cfg = (await api('/api/config')).config || {};
  const chosen = cfg.translate?.model ?? '';
  const modelSel = el('select', { onchange: () => editor.expand(modelSel.value) });
  const par = el('input', { type: 'number', min: '1',
    value: cfg.translate_llm?.parallel ?? 2 });
  function fillSel(models) {
    // 下拉只显卡片名；说明/下载状态看下方「模型卡片」区（选卡即展开该卡）
    const cur = modelSel.value || chosen;
    modelSel.innerHTML = '';
    for (const m of models) {
      modelSel.append(el('option', {
        value: m.name,
        ...(m.name === cur ? { selected: '' } : {}),
      }, m.name));
    }
  }
  const setCard = settingsCard(t('Settings'), [
    [t('Translation model'), modelSel,
     t('All entries are llama.cpp cards served by the dedicated Translate LLM engine (independent start/stop on the Overview page; first request may cold-start it).')],
    [t('Parallel slots'), par, t('Concurrent inference slots (-np) on the translate LLM engine; requests beyond this queue')],
  ], (_i, hint) => {
    const v = modelSel.value;
    // 联动写入：translate.model=路由选择，同时同步 translate_llm.model（实例按卡启动）
    const patch = { translate: { model: v },
      translate_llm: { model: v, parallel: Math.max(1, Number(par.value) || 2) } };
    return saveCfg(null, patch, hint);
  });
  left.append(setCard);

  const editor = ModelCardEditor({
    base: '/api/translate/models',
    withTranslatePrompt: true,
    hint: t('Pick the translation model above or click a card in the list — its details show in the form below. Built-in cards are read-only — edits are saved as a new card.'),
    onChanged: async (name) => {
      await editor.refresh(name);
      fillSel(editor.cards());
    },
    onSetDefault: async (name) => {
      const patch = { translate: { model: name }, translate_llm: { model: name } };
      const r = await saveCfg(null, patch, setCard.hint);
      if (!r) return;
      modelSel.value = name;
      await editor.refresh(name);
      fillSel(editor.cards());
    },
  });
  left.append(editor.el);
  await editor.refresh(chosen);
  fillSel(editor.cards());

  // ---- 试用 ----
  const from = select([['auto', t('Auto detect')], ...LANGS], 'auto');
  const to = select(LANGS, 'zh');
  const text = el('textarea', { rows: 4, placeholder: t('Enter text to translate…') });
  const out = el('div', { class: 'result' });
  right.append(el('div', { class: 'card' },
    el('h2', {}, t('Playground')),
    el('div', { class: 'hint' }, t('Model follows the Settings card; start/stop the serving engine on the Overview page.')),
    el('div', { class: 'chatbar' }, field(t('Source language'), from), field(t('Target language'), to)),
    text,
    el('button', {
      class: 'btn primary',
      onclick: async (e) => {
        out.textContent = t('Translating…');
        try {
          const r = await api('/api/translate', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: text.value, from: from.value, to: to.value }),
          });
          out.textContent = r.text;
        } catch (err) { out.textContent = t('Failed: {msg}', { msg: err.message }); }
      },
    }, t('Translate')),
    out));
  main.append(wrap);
};

// ===== ASR =====

PAGES.asr = async function (main) {
  main.innerHTML = '';
  main.append(el('h1', {}, t('ASR (Speech-to-Text)')));
  // 双栏：左列 通用设定 / 模型卡（引擎清单，点行展开详情、「设为默认」切换
  // 引擎；GPU 设定并入 faster-whisper 展开区）/ 结果缓存；右列试用
  const wrap = el('div', { class: 'cols' });
  const left = el('div', { class: 'col-left' });
  const right = el('div', { class: 'col-right' });
  wrap.append(left, right);

  const cfg = (await api('/api/config')).config || {};
  const st = await api('/api/asr/status').catch(() => ({}));

  // ---- 通用设定（运行模式/结果缓存/转写并发/VAD 模型路径，全卡共用；
  //      引擎锁定 transcribe-cpp 不再入 patch） ----
  const mode = select([['resident', t('resident (always on)')], ['on-demand', t('on-demand')]],
    cfg.asr?.mode ?? 'resident');
  const cacheOn = el('input', { type: 'checkbox', checked: cfg.asr?.cache !== false ? '' : null });
  const jslots = el('input', { type: 'number', min: '1', value: cfg.asr?.job_slots ?? 2 });
  const vpath = el('input', { value: cfg.asr?.vad_model_path || '' });
  const asrPatch = () => ({
    mode: mode.value, cache: cacheOn.checked,
    job_slots: Math.max(1, Number(jslots.value) || 2),
    vad_model_path: vpath.value.trim(),
  });
  const setCard = settingsCard(t('Settings'), [
    [t('Run mode'), mode],
    [t('Result cache'), cacheOn, t('Deduplicate by video_id or audio content hash')],
    [t('Concurrent transcription slots'), jslots,
     t('Max simultaneous transcriptions (URL jobs + uploads share the pool); CPU is near-saturated at 1, tune up mainly for CUDA')],
    [t('VAD model path (optional)'), vpath,
     t('Leave empty for models/ inside the backend directory; the gguf auto-downloads on first use (HuggingFace, hf-mirror fallback). Or fill in a local file path.')],
  ], (_i, hint) => saveCfg('asr', asrPatch(), hint));
  left.append(setCard);

  // ---- 模型卡（transcribe.cpp 卡片，/api/asr/models，api/cards.py 同构；
  //      参照 cards.js 列表+详情形态）：清单行点开下方详情；内置卡只读
  //      （改动另存为新卡）；「设为默认」写 asr.model 指针；「下载」预拉
  //      卡 gguf 进 backend/models/ ----
  const ASR_FAMILIES = [
    ['whisper', 'whisper (default; VAD + windowed transcription)'],
    ['qwen3', 'qwen3 (no timestamps; window bounds as timeline)'],
    ['moss', 'moss (speaker diarization; no VAD by default)'],
    ['voxtral', 'voxtral (realtime; no timestamps; window bounds as timeline)'],
  ];
  const VAD_PARAM_KEYS = ['threshold', 'neg_threshold', 'min_speech_ms',
    'min_silence_ms', 'speech_pad_ms', 'max_speech_ms'];
  let cards = [];
  let curName = null;   // 查看中的卡名（null=未选）
  let adding = false;   // 「+ 新增卡片」态：详情区渲染新卡空表单
  const cardList = el('div', { class: 'mcards' });
  const cardDetail = el('div', { class: 'mform' });
  const detailHint = el('div', { class: 'hint' });

  const descOf = (c) => (currentLang() === 'zh'
    ? (c.desc || c.desc_en || '') : (c.desc_en || c.desc || ''));

  function renderCardList() {
    cardList.innerHTML = '';
    if (!cards.length) {
      cardList.append(el('div', { class: 'hint' },
        t('No cards yet — add one with "+ New card".')));
      return;
    }
    for (const c of cards) {
      const sel = !adding && curName != null && String(c.name) === curName;
      const info = el('div', { class: 'grow' },
        el('div', {}, el('strong', {}, c.name), ' ',
          ...(c.is_default ? [badge(true, t('Default'))] : []),
          ...(c.builtin ? [badge(true, t('Built-in'))] : [badge(false, '', t('Custom'))]),
          ...(c.installed == null ? [] : [badge(c.installed, t('Downloaded'), t('Not downloaded'))])),
        el('div', { class: 'hint mrow-sub' },
          `${c.family} · ${c.gguf} · vad=${c.vad}${c.diarize === 'on' ? ' · diarize=on' : ''}`));
      const d = descOf(c);
      if (d) info.append(el('div', { class: 'hint mrow-sub' }, d));
      const row = el('div', { class: 'mcard' + (sel ? ' sel' : '') },
        el('div', { class: 'mrow' }, info));
      row.addEventListener('click', () => {
        adding = false;
        curName = String(c.name);
        renderCardList(); renderCardDetail();
      });
      cardList.append(row);
    }
  }

  // 表单 → 提交体（空值不写；vad/diarize/max_window_sec/vad_params 留空＝
  // 交后端按 family 补全，白名单同 core/asr_tc.normalize_card）
  function asrCardPayload(inputs) {
    const val = (k) => (inputs[k] ? inputs[k].value.trim() : '');
    const body = { name: val('name'), family: val('family'), gguf: val('gguf') };
    if (val('hf_repo')) body.hf_repo = val('hf_repo');
    if (val('vad')) body.vad = val('vad');
    if (val('diarize')) body.diarize = val('diarize');
    const mw = val('max_window_sec');
    if (mw !== '' && Number.isFinite(Number(mw))) body.max_window_sec = Number(mw);
    for (const k of ['desc', 'desc_en']) if (val(k)) body[k] = val(k);
    const vp = {};
    for (const k of VAD_PARAM_KEYS) {
      const raw = val('vp_' + k);
      if (raw !== '' && Number.isFinite(Number(raw))) vp[k] = Number(raw);
    }
    if (Object.keys(vp).length) body.vad_params = vp;
    return body;
  }

  // 下方详情表单（src=null → 新卡空表单；内置卡只读、Save=另存为新卡）
  function renderCardForm(src) {
    const isNew = !src;
    const c = src || { name: '', family: 'whisper', gguf: '', builtin: false };
    const inputs = {};
    const form = el('div', { class: 'mform' });
    const mk = (key, label, rows) => {
      const input = rows > 1 ? el('textarea', { rows }) : el('input', {});
      input.value = c[key] != null ? String(c[key]) : '';
      inputs[key] = input;
      form.append(field(label, input));
    };
    mk('name', t('Name (unique ID)'), 1);
    inputs.family = select(ASR_FAMILIES, c.family || 'whisper');
    form.append(field(t('Model family'), inputs.family));
    mk('gguf', t('GGUF file name (stored in backend/models/)'), 1);
    mk('hf_repo', t('HF repo (empty = locate only, no auto-download)'), 1);
    inputs.vad = select([['', t('Family default (whisper/qwen3/voxtral on, moss off)')],
      ['on', 'on'], ['off', 'off']], c.vad || '');
    form.append(field(t('VAD (blank = family default)'), inputs.vad));
    mk('max_window_sec', t('Max window seconds (blank = family default)'), 1);
    inputs.diarize = select([['', t('Off (default)')], ['on', 'on'], ['off', 'off']],
      c.diarize || '');
    form.append(field(t('Diarize (speaker labels; blank = off)'), inputs.diarize));
    mk('desc', 'Description (中文)', 3);
    mk('desc_en', 'Description (English)', 3);
    const vpBar = el('div', { class: 'chatbar' });
    for (const k of VAD_PARAM_KEYS) {
      const inp = el('input', { type: 'number', step: 'any', placeholder: k });
      const cur = (c.vad_params || {})[k];
      if (cur != null) inp.value = String(cur);
      inputs['vp_' + k] = inp;
      vpBar.append(field(k, inp));
    }
    form.append(el('div', { class: 'hint' }, t('VAD params (blank = built-in defaults)')), vpBar);

    const submit = async (method) => {
      const body = asrCardPayload(inputs);
      detailHint.className = 'hint';
      detailHint.textContent = t('Saving…');
      try {
        const r = await api('/api/asr/models'
          + (method === 'PUT' ? '/' + encodeURI(c.name) : ''), {
          method, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error(r.error || 'failed');
        await refreshCards(body.name || c.name);
      } catch (e) {
        detailHint.className = 'error';
        detailHint.textContent = e.message === 'builtin_card'
          ? t('Built-in cards are read-only — change the Name to save as a new card.')
          : e.message === 'duplicate_name'
            ? t('That name already exists — pick another one.')
            : t('Save failed: {msg}', { msg: e.message });
      }
    };

    const btns = el('div', { class: 'chatbar' });
    if (c.builtin) {
      form.append(el('div', { class: 'hint' },
        t('Built-in card: read-only. Edits are saved as a NEW card — give it a different Name.')));
      btns.append(el('button', { class: 'btn primary', onclick: () => submit('POST') },
        t('Save')));
    } else if (isNew) {
      btns.append(el('button', { class: 'btn primary', onclick: () => submit('POST') },
        t('Add card')));
    } else {
      btns.append(el('button', { class: 'btn primary', onclick: () => submit('PUT') },
        t('Save')));
      btns.append(el('button', {
        class: 'btn', onclick: async () => {
          if (!confirm(t('Delete card {name}? (the gguf file in backend/models/ is kept)',
            { name: c.name }))) return;
          try {
            const r = await api('/api/asr/models/' + encodeURI(c.name), { method: 'DELETE' });
            if (!r.ok) throw new Error(r.error || 'failed');
            curName = null;
            await refreshCards();
          } catch (e) {
            detailHint.className = 'error';
            detailHint.textContent = e.message === 'builtin_card'
              ? t('Built-in cards cannot be deleted.')
              : t('Delete failed: {msg}', { msg: e.message });
          }
        },
      }, t('Delete')));
    }
    if (c.name && !c.is_default) {
      btns.append(el('button', {
        class: 'btn', onclick: async () => {
          await saveCfg('asr', { ...asrPatch(), model: c.name }, detailHint);
          await refreshCards();
        },
      }, t('Set as default')));
    }
    // 下载按钮（设为默认右侧）：手动预拉卡 gguf 进 backend/models/，
    // 进行中 2s 轮询进度；表单被重渲染/切页后轮询随 form 脱离 DOM 自行停止
    if (c.name) {
      const dlBtn = el('button', { class: 'btn' });
      let poll = null;
      const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };
      const tick = async () => {
        if (!form.isConnected) { stopPoll(); return; }  // 表单已重渲染/切走
        let c2 = null;
        try {
          const r = await api('/api/asr/models');
          c2 = (r.cards || []).find((x) => String(x.name) === String(c.name)) || null;
        } catch (_e) { return; /* 下轮重试 */ }
        const d = c2 && c2.download;
        if (d && d.state === 'running') {
          dlBtn.disabled = true;
          const p = t('Downloading {p}%', { p: Math.round(d.progress || 0) });
          dlBtn.textContent = p;
          detailHint.className = 'hint';
          detailHint.textContent = p + (d.source ? ' · ' + d.source : '');
          return;  // 继续轮询
        }
        stopPoll();
        if (d && d.state === 'failed') {
          dlBtn.disabled = false;
          dlBtn.textContent = t('Download');
          detailHint.className = 'error';
          detailHint.textContent = t('Download failed: {msg}', { msg: d.error || '' });
          return;
        }
        const inst = c2 ? Boolean(c2.installed) : Boolean(c.installed);
        dlBtn.disabled = inst;
        dlBtn.textContent = inst ? t('Downloaded') : t('Download');
        if (d && d.state === 'done') {
          detailHint.className = 'hint';
          detailHint.textContent = t('Model downloaded into backend/models/.');
        }
      };
      const running = c.download && c.download.state === 'running';
      dlBtn.disabled = Boolean(running) || Boolean(c.installed);
      dlBtn.textContent = running
        ? t('Downloading {p}%', { p: Math.round(c.download.progress || 0) })
        : (c.installed ? t('Downloaded') : t('Download'));
      dlBtn.addEventListener('click', async () => {
        dlBtn.disabled = true;
        detailHint.className = 'hint';
        detailHint.textContent = t('Download started…');
        try {
          await api('/api/asr/models/download/' + encodeURI(c.name), { method: 'POST' });
          stopPoll();
          poll = setInterval(tick, 2000);
          await tick();
        } catch (e) {
          dlBtn.disabled = false;
          detailHint.className = 'error';
          detailHint.textContent = t('Download failed: {msg}', { msg: e.message });
        }
      });
      btns.append(dlBtn);
    }
    form.append(btns, detailHint);
    return form;
  }

  function renderCardDetail() {
    cardDetail.innerHTML = '';
    if (adding) { cardDetail.append(renderCardForm(null)); return; }
    const c = curName == null ? null
      : cards.find((x) => String(x.name) === curName);
    cardDetail.append(c ? renderCardForm(c)
      : el('div', { class: 'mform mform-empty' },
        t('Select a card above to view and edit its details.')));
  }

  async function refreshCards(selectName) {
    try {
      const r = await api('/api/asr/models');
      cards = r.cards || [];
      if (selectName != null) {
        curName = cards.some((x) => String(x.name) === String(selectName))
          ? String(selectName) : null;
      } else if (curName != null && !cards.some((x) => String(x.name) === curName)) {
        curName = null;  // 原选中卡已被删除
      }
      adding = false;
      renderCardList(); renderCardDetail();
    } catch (e) {
      cards = []; curName = null; adding = false;
      cardList.innerHTML = ''; cardDetail.innerHTML = '';
      cardList.append(el('div', { class: 'error' },
        t('Failed to load cards: {msg}', { msg: e.message })));
    }
  }

  // st.devices 是对象数组（{name, kind, device_type, memory_total}），直 join
  //   会渲染成 [object Object]——取显示名（name 优先，回落 kind）。
  const devNames = (st.devices || []).map((d) => d.name || d.kind);
  const devLine = devNames.length
    ? ' ' + t('Compute devices: {list}', { list: devNames.join(' / ') })
      + ((st.gpu || {}).available ? ' · ' + t('GPU available') : '')
    : '';
  left.append(el('div', { class: 'card' },
    el('h2', {}, t('Models')),
    el('div', { class: 'hint' },
      t('Click a card to expand its details; use "Set as default" to switch the model.') + devLine),
    el('div', { class: 'chatbar' },
      el('button', {
        class: 'btn', onclick: () => {
          adding = true; curName = null;
          renderCardList(); renderCardDetail();
        },
      }, t('+ New card'))),
    cardList, cardDetail));
  refreshCards();

  // ---- 缓存管理 ----
  const cacheCard = el('div', { class: 'card' }, el('h2', {}, t('Result Cache')));
  async function renderCache() {
    cacheCard.innerHTML = '';
    cacheCard.append(el('h2', {}, t('Result Cache')));
    const r = await api('/api/asr/cache').catch(() => ({ items: [] }));
    const items = r.items || [];
    cacheCard.append(el('div', { class: 'hint' }, t('{n} entries', { n: items.length })));
    if (items.length) {
      // 条目 ID 完整显示不截断——key 自带站点前缀（bilibili-BVxx / youtube-<v> /
      // 站点路径哈希），旧条目无 key 时回落 video_id
      cacheCard.append(el('ul', { class: 'models' },
        ...items.slice(0, 20).map((it) => el('li', {}, it.key || it.video_id || ''))));
      cacheCard.append(el('button', {
        class: 'btn ghost',
        onclick: async () => {
          await api('/api/asr/cache', { method: 'DELETE' });
          renderCache();
        },
      }, t('Clear cache')));
    }
  }
  cacheCard.append(el('div', { class: 'hint' }, t('Loading…')));
  renderCache();
  left.append(cacheCard);

  // ---- 试用（上传即建 job，1s 增量轮询——转写过程流式出部分结果，
  //      长音频不用等全部完成；协议与 URL 任务同构 /api/asr/jobs?after=N） ----
  const lang = el('input', { placeholder: t('Optional, e.g. en / ja / zh') });
  const out = el('div', { class: 'result' });
  const prog = el('div', { class: 'hint' });
  const file = el('input', { type: 'file', accept: 'audio/*,video/*' });
  let jobTimer = null;
  let cursor = 0;  // 段游标：只拉新增段

  const fmtTs = (sec) => {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return (h ? String(h).padStart(2, '0') + ':' : '')
      + String(m).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  };

  function stopPoll() { clearInterval(jobTimer); jobTimer = null; }

  function pollJob(id) {
    stopPoll();
    cursor = 0;
    out.textContent = '';
    const tick = async () => {
      try {
        const s = await api(`/api/asr/jobs/${id}?after=${cursor}`);
        for (const seg of s.segments || []) {
          out.textContent += (out.textContent ? '\n' : '')
            + `[${fmtTs(seg.start)}] ${seg.text}`;
        }
        cursor = s.segments_total ?? cursor;
        out.scrollTop = out.scrollHeight;
        if (s.status === 'downloading') {
          prog.textContent = t('Downloading… {p}%', { p: s.progress?.download ?? 0 });
        } else if (s.status === 'transcribing') {
          prog.textContent = t('Transcribing… {p}%', { p: s.progress?.transcribe ?? 0 });
        } else if (s.status === 'queued') {
          prog.textContent = t('Queued…');
        } else if (s.status === 'completed') {
          prog.textContent = (s.cached ? t('[cache hit] ') : '')
            + t('Done. {n} segments', { n: s.segments_total ?? 0 });
          stopPoll();
        } else if (s.status === 'failed') {
          prog.textContent = t('Failed: {msg}', { msg: s.error || t('unknown error') });
          stopPoll();
        }
      } catch (_e) { /* 下轮重试 */ }
    };
    tick();
    jobTimer = setInterval(tick, 1000);
  }

  right.append(el('div', { class: 'card' },
    el('h2', {}, t('Playground · Upload Audio to Transcribe')),
    field(t('Audio file (mp3/m4a/wav/webm…)'), file),
    field(t('Language hint'), lang, t('Leave empty for auto-detect')),
    el('button', {
      class: 'btn primary',
      onclick: async () => {
        const f = file.files[0];
        if (!f) { out.textContent = t('Select a file first.'); return; }
        out.textContent = '';
        prog.textContent = t('Uploading…');
        const fd = new FormData();
        fd.append('file', f);
        if (lang.value.trim()) fd.append('language', lang.value.trim());
        try {
          const r = await api('/api/asr/jobs', { method: 'POST', body: fd });
          pollJob(r.id);
        } catch (err) { prog.textContent = t('Failed: {msg}', { msg: err.message }); }
      },
    }, t('Transcribe')),
    prog, out));
  main.append(wrap);
};

// ===== OCR =====

PAGES.ocr = async function (main) {
  main.innerHTML = '';
  main.append(el('h1', {}, t('OCR (Image Text Recognition)')));
  // 双栏：左列 模型卡（引擎清单，选中的才在下方展开说明与设定），右列试用
  const wrap = el('div', { class: 'cols' });
  const left = el('div', { class: 'col-left' });
  const right = el('div', { class: 'col-right' });
  wrap.append(left, right);

  const cfg = (await api('/api/config')).config || {};
  const st = await api('/api/llm/status').catch(() => null);
  const cur = st && Array.isArray(st.cards)
    ? (st.cards.find((c) => c.name === st.model) || null) : null;
  const curDesc = cur ? (currentLang() === 'zh'
    ? (cur.desc || cur.desc_en || '') : (cur.desc_en || cur.desc || '')) : '';
  let curEngine = cfg.ocr?.engine ?? 'rapidocr';  // 默认引擎（实际生效；行上「默认」徽标）
  let viewEngine = curEngine;                     // 当前点开查看的引擎（行高亮、下方详情）
  const mode = select([['resident', t('resident (always on)')], ['on-demand', t('on-demand')]],
    cfg.ocr?.mode ?? 'resident');

  // ---- 模型卡（参照 LLM 模型卡片）：引擎行清单 + 下方所点引擎详情。
  //      行点击只展开详情不写配置；切换默认引擎用详情区「设为默认」按钮 ----
  const ENGINE_ROWS = [
    ['llm', 'llm', t('Vision model — uses the model selected on the LLM page. Current: {m}',
      { m: (st && st.model) || t('not selected') })],
    ['rapidocr', 'rapidocr',
     t('Local lightweight (rapidocr-onnxruntime), CPU-friendly, no GPU')],
  ];
  const engineList = el('div', { class: 'mcards' });
  const engineDetail = el('div', { class: 'mform' });
  const detailHint = el('div', { class: 'hint' });
  const saveOcr = (hint) => saveCfg('ocr', { engine: curEngine, mode: mode.value }, hint);

  function renderEngineList() {
    engineList.innerHTML = '';
    for (const [id, name] of ENGINE_ROWS) {
      const row = el('div', { class: 'mcard' + (id === viewEngine ? ' sel' : ''),
        'data-engine': id },
        el('div', { class: 'mrow' },
          el('div', { class: 'grow' },
            el('div', {}, el('strong', {}, name), ' ',
              ...(id === curEngine ? [badge(true, t('Default'))] : [])))));
      row.addEventListener('click', () => pickEngine(id));
      engineList.append(row);
    }
  }

  function renderEngineDetail() {
    engineDetail.innerHTML = '';
    engineDetail.append(el('div', { class: 'hint' },
      ENGINE_ROWS.find((e) => e[0] === viewEngine)[2]));
    if (viewEngine === 'llm') {
      if (curDesc) engineDetail.append(el('div', { class: 'hint' }, curDesc));
      engineDetail.append(el('div', { class: 'hint' },
        t('Pick and start the model on the LLM page — OCR follows it.')));
      // 无本地字段；选择/启停都归 LLM 页
    } else {
      engineDetail.append(field(t('Run mode'), mode));
    }
    const btns = el('div', { class: 'chatbar' });
    if (viewEngine !== 'llm') {  // llm 无本地字段，无保存按钮
      btns.append(el('button', {
        class: 'btn', onclick: () => saveOcr(detailHint),
      }, t('Save Settings')));
    }
    if (viewEngine !== curEngine) {  // 已是默认引擎时不出按钮（行上「默认」徽标即标识）
      btns.append(el('button', { class: 'btn', onclick: setDefault }, t('Set as default')));
    }
    if (btns.children.length) engineDetail.append(btns, detailHint);
  }

  function pickEngine(id) {
    viewEngine = id;  // 只切换查看，不写配置
    renderEngineList();
    renderEngineDetail();
  }

  async function setDefault() {
    curEngine = viewEngine;
    renderEngineList();
    renderEngineDetail();  // 「设为默认」按钮随已默认消失
    await saveOcr(detailHint);
  }

  left.append(el('div', { class: 'card' },
    el('h2', {}, t('Models')),
    el('div', { class: 'hint' }, t('Click a card to expand its details; use "Set as default" to switch the engine.')),
    engineList, engineDetail));
  renderEngineList();
  renderEngineDetail();

  const file = el('input', { type: 'file', accept: 'image/*' });
  const preview = el('img', { class: 'thumb hidden', alt: 'preview' });
  const out = el('div', { class: 'result' });
  right.append(el('div', { class: 'card' },
    el('h2', {}, t('Playground · Image Recognition')),
    field(t('Image file'), file),
    preview,
    el('button', {
      class: 'btn primary',
      onclick: async () => {
        const f = file.files[0];
        if (!f) { out.textContent = t('Select an image first.'); return; }
        preview.src = URL.createObjectURL(f);
        preview.classList.remove('hidden');
        out.textContent = t('Recognizing…');
        const fd = new FormData();
        fd.append('file', f);
        try {
          const r = await api('/api/ocr', { method: 'POST', body: fd });
          out.textContent = r.text || t('(no text recognized)');
        } catch (err) { out.textContent = t('Failed: {msg}', { msg: err.message }); }
      },
    }, t('Recognize')),
    out));
  main.append(wrap);
};

// ===== 下载器 =====

// yt-dlp --cookies-from-browser 支持的浏览器
const YTDL_BROWSERS = [
  ['', 'off'], ['firefox', 'firefox'], ['chrome', 'chrome'], ['edge', 'edge'],
  ['brave', 'brave'], ['chromium', 'chromium'], ['vivaldi', 'vivaldi'],
  ['opera', 'opera'], ['safari', 'safari (macOS)'],
];

PAGES.ytdl = async function (main) {
  main.innerHTML = '';
  main.append(el('h1', {}, t('Downloader (yt-dlp)')));
  const wrap = el('div', { class: 'cols' });

  const cfg = (await api('/api/config')).config || {};
  const fmt = select([['m4a', t('m4a (native audio stream)')], ['bestaudio', t('bestaudio (best audio)')]],
    cfg.ytdl?.format ?? 'm4a');
  const cookiefile = el('input', { value: cfg.ytdl?.cookiefile ?? '' });
  const cfb = select(YTDL_BROWSERS.map(([v, label]) => [v, label === 'off' ? t('off') : label]),
    cfg.ytdl?.cookies_from_browser ?? '');
  wrap.append(settingsCard(t('Settings'), [
    [t('Default format'), fmt, t('Only for callers that do not pass an explicit format (e.g. the extension). The buttons below always send their own format')],
    [t('Cookie file path'), cookiefile, t('Netscape format; relative paths resolve against backend/. Only needed for login-walled content; export from a throwaway account. Takes priority over browser cookies')],
    [t('Cookies from browser'), cfb, t('Auto-pick cookies from a logged-in browser (yt-dlp --cookies-from-browser). Chrome 127+ on Windows fails due to App-Bound Encryption — Firefox is the most reliable; requires the target site to be logged in')],
  ], (_i, hint) => saveCfg('ytdl', {
    format: fmt.value,
    cookiefile: cookiefile.value.trim(),
    cookies_from_browser: cfb.value,
  }, hint)));

  // ---- 试用（解析结果数据驱动 参数下拉——分辨率/音质/字幕轨道） ----
  const url = el('input', { placeholder: t('Video page URL (Bilibili/YouTube etc.)') });
  const heightSel = select([['', t('Best (no limit)')]], '');
  const abrSel = select([['', t('Best (no limit)')]], '');
  const subSel = select([['', t('Default (original language)')]], '');
  // 解析成功后重填数值下拉（首个空档=不限）
  const fillSel = (sel, opts) => {
    sel.innerHTML = '';
    for (const [v, label] of opts) sel.append(el('option', { value: v }, label));
  };
  // 字幕轨道下拉：optgroup 手动/机器，值带 manual:/auto: 前缀（提交前剥掉）。
  // 默认项「原始语言」由 backend 取视频原声语言轨（无该字段落首个）。
  // 解析成功后预选界面语言轨道（zh/en 按主语言码匹配，如 zh-Hans→zh），无匹配保持「默认」
  const fillSubs = (subs) => {
    subSel.innerHTML = '';
    subSel.append(el('option', { value: '' }, t('Default (original language)')));
    const manual = subs?.manual || [];
    const auto = subs?.auto || [];
    if (manual.length) {
      const g = el('optgroup', { label: t('manual') });
      for (const lang of manual) g.append(el('option', { value: `manual:${lang}` }, lang));
      subSel.append(g);
    }
    if (auto.length) {
      const g = el('optgroup', { label: t('auto (machine)') });
      for (const lang of auto) g.append(el('option', { value: `auto:${lang}` }, lang));
      subSel.append(g);
    }
    if (!manual.length && !auto.length) {
      subSel.append(el('option', { value: '', disabled: '' }, t('No subtitles')));
    }
    const ui = currentLang();
    // 先剥 ai- 机器轨前缀再取主码——B站轨道 ai-zh 原判成 'ai'，匹配不上界面语言 zh
    const primary = (v) => v.split(':')[1].toLowerCase().replace(/^ai-/, '').split('-')[0];
    const all = [...manual.map((l) => `manual:${l}`), ...auto.map((l) => `auto:${l}`)];
    const hit = all.find((v) => primary(v) === ui);
    if (hit) subSel.value = hit;
  };
  const info = el('div', { class: 'result hidden' });
  const prog = el('div', { class: 'hint' });
  const save = el('div');  // 完成后的保存文件链接
  const player = el('video', { controls: '', class: 'hidden' });  // video 兼容音频/视频产物
  let taskId = null;
  let timer = null;

  const resolveBtn = el('button', {
    class: 'btn',
    onclick: async () => {
      if (!url.value.trim()) { info.classList.remove('hidden'); info.textContent = t('Enter a URL first.'); return; }
      info.classList.remove('hidden');
      info.textContent = t('Resolving…');
      try {
        const q = new URLSearchParams({ url: url.value.trim() });
        const r = await api(`/api/ytdl/resolve?${q}`);
        fillSel(heightSel, [['', t('Best (no limit)')], ...(r.heights || []).map((h) => [String(h), `${h}p`])]);
        fillSel(abrSel, [['', t('Best (no limit)')], ...(r.abrs || []).map((a) => [String(a), `${a} kbps`])]);
        fillSubs(r.subs);
        const nSubs = ((r.subs?.manual || []).length) + ((r.subs?.auto || []).length);
        info.innerHTML = '';
        const kv = el('div', { class: 'kv' });
        const row = (k, v) => { if (v) kv.append(el('span', {}, k), el('span', {}, v)); };
        row(t('Title'), r.title);
        row(t('Uploader'), r.uploader);
        row(t('Duration'), r.duration != null ? t('{d}s', { d: r.duration }) : '');
        row(t('Container'), r.ext);
        row(t('Approx. size'), r.filesize ? fmtSize(r.filesize) : '');
        row(t('Subtitle tracks'), nSubs ? String(nSubs) : t('none'));
        row(t('Resolutions'), (r.heights || []).map((h) => `${h}p`).join(' · ') || t('none'));
        row(t('Audio qualities'), (r.abrs || []).map((a) => `${a} kbps`).join(' · ') || t('none'));
        info.append(kv);
        if (r.thumbnail) info.append(el('img', { src: r.thumbnail, class: 'thumb', alt: 'thumbnail' }));
      } catch (e) { info.textContent = t('Resolve failed: {msg}', { msg: e.message }); }
    },
  }, t('Resolve'));

  // 统一下载提交：params 由各按钮按当前下拉给出（video→height，audio→abr）
  async function startTask(format, params) {
    if (!url.value.trim()) { prog.textContent = t('Enter a URL first.'); return; }
    prog.textContent = t('Submitting download…');
    save.innerHTML = '';
    player.classList.add('hidden');
    try {
      const body = { url: url.value.trim(), format, ...params };
      const r = await api('/api/ytdl/download', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      taskId = r.id;
      prog.textContent = t('Task {id} · queued', { id: r.id });
      clearInterval(timer);
      timer = setInterval(poll, 1000);
    } catch (e) { prog.textContent = t('Failed: {msg}', { msg: e.message }); }
  }

  const dlAudio = el('button', { class: 'btn primary',
    onclick: () => startTask('m4a', abrSel.value ? { abr: Number(abrSel.value) } : {}) }, t('Audio (m4a)'));
  const dlVideo = el('button', { class: 'btn primary',
    onclick: () => startTask('mp4', heightSel.value ? { height: Number(heightSel.value) } : {}) }, t('Video (mp4)'));
  const dlSubs = el('button', {
    class: 'btn',
    onclick: async () => {
      if (!url.value.trim()) { prog.textContent = t('Enter a URL first.'); return; }
      prog.textContent = t('Fetching subtitles…');
      try {
        const q = new URLSearchParams({ url: url.value.trim() });
        if (subSel.value) q.set('lang', subSel.value.split(':')[1] || '');  // 剥 manual:/auto: 前缀
        const r = await api(`/api/ytdl/subtitles?${q}`);
        // cues 拼成 SRT 存为文件（timestamps 取整毫秒，标准 SRT 序号块）
        const ts = (s) => {
          const total = Math.max(0, s);
          const ms = Math.round((total - Math.floor(total)) * 1000);
          const h = String(Math.floor(total / 3600)).padStart(2, '0');
          const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
          const sec = String(Math.floor(total % 60)).padStart(2, '0');
          return `${h}:${m}:${sec},${String(ms).padStart(3, '0')}`;
        };
        const srt = r.cues.map((c, i) =>
          `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}\n`).join('\n');
        const a = el('a', {
          href: URL.createObjectURL(new Blob([srt], { type: 'text/plain' })),
          // 第592次：保存文件名用站点-视频 key（响应带 key），无 key 兜底旧名
          download: (r.key || 'subtitles') + '.srt',
        }, t('Save subtitles.srt ({lang}, {kind}, {n} cues)', { lang: r.lang, kind: r.kind, n: r.cues.length }));
        save.innerHTML = '';
        save.append(a);
        a.click();  // 直接触发浏览器下载
        prog.textContent = t('Subtitles ready: {lang} ({kind}), {n} cues.',
          { lang: r.lang, kind: r.kind, n: r.cues.length });
      } catch (e) { prog.textContent = t('Failed: {msg}', { msg: e.message }); }
    },
  }, t('Subtitles'));

  async function poll() {
    if (!taskId) return;
    try {
      const r = await api(`/api/ytdl/status?id=${taskId}`);
      const task = r.task || {};  // 命名避开全局翻译函数 t()
      if (task.state === 'running') {
        prog.textContent = t('Downloading {p}%', { p: task.progress ?? 0 });
      } else if (task.state === 'done') {
        clearInterval(timer);
        prog.textContent = t('Done: {name}', { name: task.filename });
        // 第592次：产物落盘文件名为站点-视频 key（task.key），/media 按 stem 精确匹配；
        // 老后端任务无 key 字段回退 taskId（旧 uuid 产物 stem 仍可命中）
        const mediaId = task.key || taskId;
        player.src = `/media/${mediaId}`;
        player.classList.remove('hidden');
        save.innerHTML = '';
        save.append(el('a', { href: `/media/${mediaId}`, download: task.filename || '' }, t('Save file')));
      } else if (task.state === 'error') {
        clearInterval(timer);
        prog.textContent = t('Failed: {msg}', { msg: task.error || t('unknown error') });
      }
    } catch (_e) { /* 下轮重试 */ }
  }

  wrap.append(el('div', { class: 'card' },
    el('h2', {}, t('Playground · Resolve → Download')),
    field(t('Video URL'), url),
    el('div', { class: 'chatbar' }, resolveBtn),
    el('div', { class: 'chatbar' },
      field(t('Resolution (video only)'), heightSel),
      field(t('Audio quality (abr cap)'), abrSel),
      field(t('Subtitle language'), subSel)),
    el('div', { class: 'chatbar' }, dlAudio, dlVideo, dlSubs),
    info, prog, save, player));
  main.append(wrap);
};

window.Pages = PAGES;
