/** Local reading history, bookmarks, queue and text-to-speech source mapping. */
(() => {
  if (globalThis.SesliOkuLibrary) return;
  const i18n = globalThis.SesliOkuI18n;
  const t = (key, params, fallback) =>
    i18n ? i18n.t(key, params, fallback) : fallback ?? key;
  const worker = typeof document === "undefined";
  const empty = () => ({ pages: {}, bookmarks: [], queue: [], queueRunning: false, queueItemId: null, queueTabId: null, export: null, sites: {} });
  let data = empty();
  let loaded = false;
  let revision = 0;
  let writes = Promise.resolve();
  const listeners = new Set();
  function pageKey(url) {
    const parsed = new URL(url);
    if (!["http:", "https:", "file:"].includes(parsed.protocol) && !(parsed.protocol === "chrome-extension:" && parsed.host === chrome.runtime.id && parsed.pathname === "/src/reader.html")) throw new Error(t("errors.libraryPage"));
    parsed.hash = ""; return parsed.href;
  }
  function queueUrl(url) {
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol)) throw new Error(t("errors.queueUrl"));
    return parsed.href;
  }
  function clean(value) {
    const result = empty();
    if (!value || typeof value !== "object") return result;
    for (const [url, entry] of Object.entries(value.pages || {}).slice(-100)) {
      try { const key = pageKey(url); result.pages[key] = { ...entry, url: key, exclusions: Array.isArray(entry.exclusions) ? entry.exclusions.slice(0, 50) : [] }; } catch {}
    }
    result.bookmarks = Array.isArray(value.bookmarks) ? value.bookmarks.filter(item => item?.id && item.url && item.anchor).slice(-300) : [];
    result.queue = Array.isArray(value.queue) ? value.queue.filter(item => item?.id && /^https?:\/\//i.test(item.url)).slice(0, 50) : [];
    result.queueRunning = value.queueRunning === true;
    result.queueItemId = value.queueItemId || null;
    result.queueTabId = Number.isInteger(value.queueTabId) ? value.queueTabId : null;
    result.export = value.export || null;
    for (const [origin, rule] of Object.entries(value.sites || {}).slice(0,100)) {
      try { if (new URL(origin).origin !== origin || !/^https?:/.test(origin)) continue;
        result.sites[origin] = { settings: rule.settings || {}, theme: rule.theme || 'modern', colorMode: rule.colorMode || 'original', exclusions: Array.isArray(rule.exclusions) ? rule.exclusions.slice(0,50) : [] };
      } catch {}
    }
    return result;
  }
  const notify = () => { for (const listener of listeners) listener(data); };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.readingLibrary) { revision++; data = clean(changes.readingLibrary.newValue); notify(); }
  });
  const ready = chrome.storage.local.get("readingLibrary").then(stored => {
    if (!revision) data = clean(stored.readingLibrary);
    loaded = true; notify(); return data;
  });
  async function rpc(type, payload = {}) {
    const response = await chrome.runtime.sendMessage({ target: "background", type, ...payload });
    if (!response?.ok) throw new Error(response?.error || t("errors.generic"));
    return response;
  }
  function mutate(operation) {
    if (!worker) return rpc("LIBRARY_MUTATE", { operation }).then(result => { data = clean(result.library); notify(); return data; });
    const task = writes.then(async () => {
      const stored = await chrome.storage.local.get(["readingLibrary","syncJournal"]);
      const next = clean(stored.readingLibrary);
      const op = operation;
      if (op.type === "progress") {
        const url = pageKey(op.url); const old = next.pages[url] || {};
        next.pages[url] = { ...old, url, title: String(op.title || url).slice(0, 250), anchor: op.anchor, completed: !!op.completed, updated: Math.max(Date.now(),(Number(old.updated)||0)+1,(Number(stored.syncJournal?.removedPages?.[url])||0)+1) };
      } else if(op.type === 'syncMerge') {
        for(const [url,page]of Object.entries(op.pages||{}))if((page.updated||0)>(next.pages[url]?.updated||0))next.pages[url]={...next.pages[url],...page,exclusions:next.pages[url]?.exclusions||[]};
        for(const [url,stamp]of Object.entries(op.removedPages||{}))if((next.pages[url]?.updated||0)<=stamp)delete next.pages[url];
        const items=new Map(next.bookmarks.map(item=>[item.id,item]));
        for(const item of op.bookmarks||[]){const old=items.get(item.id);if(!old||(item.updated||item.created||0)>(old.updated||old.created||0))items.set(item.id,item);}
        next.bookmarks=[...items.values()].filter(item=>(op.removed?.[item.id]||0)<(item.updated||item.created||0)).sort((a,b)=>(a.created||0)-(b.created||0)).slice(-300);
      } else if (op.type === "bookmark") {
        const url = pageKey(op.url);
        const duplicate = next.bookmarks.find(item => item.url === url && item.anchor.quote === op.anchor.quote && item.anchor.charOffset === op.anchor.charOffset);
        if (!duplicate) next.bookmarks.push({ id: crypto.randomUUID(), url, title: String(op.title || url).slice(0, 250), anchor: op.anchor, created: Date.now(), updated: Date.now() });
        next.bookmarks = next.bookmarks.slice(-300);
      } else if (op.type === "bookmarkRemove") next.bookmarks = next.bookmarks.filter(item => item.id !== op.id);
      else if (op.type === "exclude") {
        const url = pageKey(op.url); const old = next.pages[url] || { url, title: op.title || url };
        const exclusions = [...(old.exclusions || [])].filter(item => item.selector !== op.selector);
        if (exclusions.length >= 50) throw new Error(t("errors.exclusionLimit"));
        exclusions.push({ id: crypto.randomUUID(), selector: String(op.selector).slice(0, 1000), quote: String(op.quote || "").slice(0, 180) });
        next.pages[url] = { ...old, exclusions, updated: Date.now() };
      } else if (op.type === "excludeRemove") {
        const entry = next.pages[pageKey(op.url)]; if (entry) entry.exclusions = (entry.exclusions || []).filter(item => item.id !== op.id);
      } else if (op.type === "queueAdd") {
        const url = queueUrl(op.url);
        if (next.queue.length >= 50) throw new Error(t("errors.queueLimit"));
        if (!next.queue.some(item => item.url === url && item.status !== "done")) next.queue.push({ id: crypto.randomUUID(), url, title: String(op.title || url).slice(0, 250), status: "pending" });
      } else if (op.type === "queueRemove") next.queue = next.queue.filter(item => item.id !== op.id);
      else if (op.type === "itemEdit") {
        const list = op.collection === 'queue' ? next.queue : next.bookmarks;
        const item = list.find(entry=>entry.id===op.id); if (!item) throw new Error(t("errors.recordMissing"));
        item.note = String(op.note || '').slice(0,3000); item.tags = tags(op.tags); item.updated = Math.max(Date.now(),(Number(item.updated||item.created)||0)+1,(Number(stored.syncJournal?.removed?.[item.id])||0)+1);
      } else if (op.type === 'siteSave') {
        const origin = siteOrigin(op.url); if (!origin) throw new Error(t("errors.siteSaveUnavailable"));
        if (!next.sites[origin] && Object.keys(next.sites).length >= 100) throw new Error(t("errors.siteLimit"));
        next.sites[origin] = { settings: op.settings, theme: op.theme, colorMode: op.colorMode, exclusions: next.pages[pageKey(op.url)]?.exclusions ?? next.sites[origin]?.exclusions ?? [] };
      } else if (op.type === 'sitePatch') {
        const rule = Object.hasOwn(next.sites,op.origin) ? next.sites[op.origin] : null; if (!rule) throw new Error(t("errors.siteMissing"));
        if (op.patch.settings) rule.settings = {...rule.settings,...op.patch.settings};
        if (op.patch.theme) rule.theme = op.patch.theme;
        if (op.patch.colorMode) rule.colorMode = op.patch.colorMode;
      } else if (op.type === 'siteRemove') delete next.sites[op.origin];
      else if (op.type === "queueMove") {
        const from = next.queue.findIndex(item => item.id === op.id); const to = Math.max(0, Math.min(next.queue.length - 1, from + (op.direction < 0 ? -1 : 1)));
        if (from >= 0) { const [item] = next.queue.splice(from, 1); next.queue.splice(to, 0, item); }
      } else if (op.type === "queueStart") {
        next.queue = next.queue.map(item => ({ ...item, status: "pending", error: "" })); next.queueRunning = !!next.queue.length; next.queueItemId = null; next.queueTabId = null;
      } else if (op.type === "queueState") {
        if ("running" in op) next.queueRunning = !!op.running;
        if ("itemId" in op) next.queueItemId = op.itemId;
        if ("tabId" in op) next.queueTabId = op.tabId;
        if (op.id) { const item = next.queue.find(item => item.id === op.id); if (item) { item.status = op.status; item.error = String(op.error || "").slice(0, 250); } }
      } else if (op.type === "queueStop") {
        next.queueRunning = false; next.queueItemId = null; next.queueTabId = null;
        next.queue = next.queue.map(item => item.status === "reading" ? { ...item, status: "pending" } : item);
      } else if (op.type === "export") {
        if (op.begin) {
          if (["working", "paused"].includes(next.export?.status)) throw new Error(t("experience.exportBusy"));
        } else if (op.jobId && (next.export?.jobId !== op.jobId || !(op.from || ["working"]).includes(next.export.status))) return next;
        next.export = op.value;
      }
      else if (op.type === "forget") delete next.pages[pageKey(op.url)];
      else throw new Error(t("errors.unknownLibraryAction"));
      const pages = Object.entries(next.pages).sort((a, b) => (a[1].updated || 0) - (b[1].updated || 0)).slice(-100);
      next.pages = Object.fromEntries(pages);
      await chrome.storage.local.set({ readingLibrary: next }); data = next; notify(); return next;
    });
    writes = task.catch(() => {}); return task;
  }
  const tags = value => [...new Set((Array.isArray(value) ? value : String(value || '').split(',')).map(tag=>String(tag).trim().slice(0,40)).filter(Boolean))].slice(0,12);
  function siteOrigin(url) { try { const parsed=new URL(url);return /^https?:$/.test(parsed.protocol) ? parsed.origin : ''; } catch { return ''; } }
  async function action(action, args = {}) {
    try {
      return await rpc("LIBRARY_ACTION", { action, args });
    } catch (error) {
      if (action === "exportVideo" && /Receiving end does not exist|Extension context invalidated/i.test(error?.message)) {
        throw new Error(t("errors.videoReload"));
      }
      throw error;
    }
  }
  function subscribe(listener) { listeners.add(listener); listener(data); return () => listeners.delete(listener); }
  // Resolve text before considering a DOM path: paths can survive while their text changes.
  function resolveAnchor(anchor, chunks) {
    const quote=String(anchor.quote||'');const offset=Math.max(0,Number(anchor.charOffset)||0);
    const target=String(anchor.target||quote.slice(offset,offset+80));
    const candidates=[];
    if(target.length>=8)for(const [index,chunk]of chunks.entries()){
      let at=-1;while((at=chunk.text.indexOf(target,at+1))>=0){
        const before=String(anchor.before||'');const after=String(anchor.after||'');
        let score=0;const left=chunk.text.slice(Math.max(0,at-before.length),at);const right=chunk.text.slice(at+target.length,at+target.length+after.length);
        if(before&&left===before)score+=4;if(after&&right===after)score+=4;
        if(quote&&chunk.text.startsWith(quote))score+=2;
        candidates.push({index,charOffset:at,score});
      }
    }
    if(!candidates.length&&quote){for(const [index,chunk]of chunks.entries()){const at=chunk.text.indexOf(quote);if(at>=0)candidates.push({index,charOffset:at+offset,score:1});}}
    // A paragraph can be split into different chunks or acquire new whitespace.
    if(!candidates.length&&target.length>=8){
      const normalize=text=>text.replace(/\s+/g,' ').trim();
      const source=chunks.map(chunk=>chunk.text).join(' ');const spans=[];let normalized='';
      for(let i=0;i<source.length;i++){if(/\s/.test(source[i])){if(normalized.endsWith(' '))continue;normalized+=' ';}else normalized+=source[i];spans.push(i);}
      const needle=normalize(target);let at=-1;
      while((at=normalized.indexOf(needle,at+1))>=0){
        const absolute=spans[at];let index=0,start=0;while(index<chunks.length-1&&start+chunks[index].text.length<=absolute){start+=chunks[index].text.length+1;index++;}
        const before=normalize(String(anchor.before||''));const after=normalize(String(anchor.after||''));let score=0;
        if(before&&normalized.slice(0,at).trimEnd().endsWith(before))score+=4;
        if(after&&normalized.slice(at+needle.length).trimStart().startsWith(after))score+=4;
        candidates.push({index,charOffset:Math.max(0,absolute-start),score});
      }
    }
    candidates.sort((a,b)=>b.score-a.score);
    if(candidates.length===1||(candidates[0]&&candidates[0].score>candidates[1].score)){
      const point=candidates[0];const unchanged=chunks[point.index].text.startsWith(quote)&&point.charOffset===offset;
      return {index:point.index,anchor:{...anchor,charOffset:point.charOffset,seconds:unchanged?anchor.seconds:0},repaired:!unchanged};
    }
    if(candidates.length>1)throw new Error(t("errors.anchorAmbiguous"));
    throw new Error(t("errors.anchorMissing"));
  }
  function dictionary(text) {
    const rules = [];
    for (const line of String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
      const split = line.indexOf("=");
      if (split <= 0 || !line.slice(split + 1).trim()) throw new Error(t("errors.dictionaryFormat"));
      const from = line.slice(0, split).trim(); const to = line.slice(split + 1).trim();
      if (from.length > 100 || to.length > 200) throw new Error(t("errors.dictionaryLength"));
      rules.push({ from, to });
      if (rules.length > 200) throw new Error(t("errors.dictionaryLimit"));
    }
    return rules;
  }
  function pronounce(source, rules = []) {
    const valid = rules.filter(rule => rule?.from && rule?.to).sort((a, b) => b.from.length - a.from.length);
    const pattern = valid.length ? new RegExp(valid.map(rule => rule.from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "giu") : null;
    let text = ""; const origins = []; let cursor = 0;
    const append = (value, start, end, replacement) => {
      text += value;
      for (let index = 0; index < value.length; index++) origins.push(replacement ? { start, end } : { start: start + index, end: start + index + 1 });
    };
    for (const match of pattern ? source.matchAll(pattern) : []) {
      const previous = source[match.index - 1] || ""; const following = source[match.index + match[0].length] || "";
      if ((/[\p{L}\p{N}]/u.test(match[0][0]) && /[\p{L}\p{N}]/u.test(previous)) ||
          (/[\p{L}\p{N}]/u.test(match[0].at(-1)) && /[\p{L}\p{N}]/u.test(following))) continue;
      const rule = valid.find(item => item.from.toLocaleLowerCase() === match[0].toLocaleLowerCase());
      if (!rule) continue;
      append(source.slice(cursor, match.index), cursor, match.index, false);
      append(rule.to, match.index, match.index + match[0].length, true); cursor = match.index + match[0].length;
    }
    append(source.slice(cursor), cursor, source.length, false);
    return { text, origins };
  }
  function mapBoundaries(spoken, boundaries) {
    let cursor = 0;
    return boundaries.map(boundary => {
      const word = String(boundary.text || "").trim(); if (!word) return null;
      let index = spoken.text.indexOf(word, cursor);
      if (index < 0) { const match = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu").exec(spoken.text.slice(cursor)); if (match) index = cursor + match.index; }
      if (index < 0) return null;
      cursor = index + word.length;
      const first = spoken.origins[index]; const last = spoken.origins[cursor - 1];
      return first && last ? { start: first.start, end: last.end } : null;
    });
  }
  function detectLanguage(text, explicit = "", fallback = "tr") {
    if (explicit) return explicit.toLowerCase().split(/[-_]/)[0];
    if (/\p{Script=Han}/u.test(text)) return /\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text) ? "ja" : "zh";
    if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) return "ja";
    if (/\p{Script=Hangul}/u.test(text)) return "ko";
    if (/\p{Script=Arabic}/u.test(text)) return "ar";
    if (/\p{Script=Cyrillic}/u.test(text)) return "ru";
    const dictionaries = {
      tr: "ve bir bu için ile olan olarak değil daha gibi ancak kadar sonra çok da de", en: "the and is are was were for with this that from of to in you it not",
      de: "der die das und ist sind mit nicht ein eine auf für", fr: "le la les des et est pour une dans avec pas", es: "el los las una que del para con por pero como", it: "gli della che per una sono non con", pt: "uma não para com são dos das pelo",
    };
    const words = text.toLocaleLowerCase().match(/[\p{L}]+/gu) || [];
    let language = fallback.split("-")[0]; let best = 1;
    for (const [key, values] of Object.entries(dictionaries)) {
      const set = new Set(values.split(" ")); let score = words.filter(word => set.has(word)).length;
      if (key === "tr") score += (text.match(/[ğışİĞŞ]/g) || []).length * 2;
      if (score > best) { best = score; language = key; }
    }
    return language;
  }
  function stripMp3Tags(bytes) {
    let start = 0; let end = bytes.length;
    if (bytes[0] === 73 && bytes[1] === 68 && bytes[2] === 51 && bytes.length >= 10) {
      const size = ((bytes[6] & 127) << 21) | ((bytes[7] & 127) << 14) | ((bytes[8] & 127) << 7) | (bytes[9] & 127);
      start = Math.min(end, 10 + size + (bytes[5] & 16 ? 10 : 0));
    }
    if (end - start >= 128 && bytes[end - 128] === 84 && bytes[end - 127] === 65 && bytes[end - 126] === 71) end -= 128;
    return bytes.slice(start, end);
  }
  function partialExportFilename(filename) {
    const suffix = t("library.partialSuffix").replace(/[\\/:*?"<>|]/g, "_");
    return filename.replace(/\.(mp[34])$/i, extension => ` - ${suffix}${extension}`);
  }
  function mount(root) {
    root.classList.add("reading-library");
    const groups = [['records','library.group.records'],['documents','library.group.documents'],['statistics','library.group.statistics'],['management','library.group.management']];
    const tabPrefix = `library-${crypto.randomUUID()}`;
    root.innerHTML = `<div class="library-current" role="status">${t("library.loading")}</div>
      <div class="library-buttons"><button type="button" class="pref-button" data-library="resume" data-i18n="library.resume">${t("library.resume")}</button><button type="button" class="pref-button" data-library="bookmark" data-i18n="library.addBookmark">${t("library.addBookmark")}</button></div>
      <div class="library-export" role="status" tabindex="-1"></div>

      <div class="pref-tabs library-tabs" role="tablist" aria-label="${t("library.tabsLabel")}" data-i18n-aria-label="library.tabsLabel">${groups.map(([key,labelKey],index)=>`<button type="button" class="pref-tab" role="tab" id="${tabPrefix}-tab-${key}" data-library-tab="${key}" aria-controls="${tabPrefix}-panel-${key}" aria-selected="${index===0}" tabindex="${index===0?0:-1}" data-i18n="${labelKey}">${t(labelKey)}</button>`).join('')}</div>
      ${groups.map(([key])=>`<section class="library-panel" role="tabpanel" id="${tabPrefix}-panel-${key}" data-library-panel="${key}" aria-labelledby="${tabPrefix}-tab-${key}" ${key==='records'?'':'hidden'}></section>`).join('')}
      <div class="library-feedback" role="status"></div>`;
    root.querySelector('[data-library-panel="records"]').innerHTML = `      <label class="library-search"><span data-i18n="library.search">${t("library.search")}</span><input type="search" placeholder="${t("library.searchPlaceholder")}" aria-label="${t("library.search")}" data-i18n-placeholder="library.searchPlaceholder" data-i18n-aria-label="library.search"></label>
      <details><summary data-i18n="library.bookmarks">${t("library.bookmarks")}</summary><ul class="library-bookmarks"></ul></details>
      <details><summary data-i18n="library.queue">${t("library.queue")}</summary><div class="library-buttons"><button type="button" class="pref-button" data-library="queueCurrent" data-i18n="library.queueCurrent">${t("library.queueCurrent")}</button><button type="button" class="pref-button" data-library="queueStart" data-i18n="library.queueStart">${t("library.queueStart")}</button><button type="button" class="pref-button" data-library="queueStop" data-i18n="library.queueStop">${t("library.queueStop")}</button></div><div class="library-url"><input type="url" placeholder="https://…" aria-label="${t("library.queueUrlPlaceholder")}" data-i18n-aria-label="library.queueUrlPlaceholder"><button type="button" class="pref-button" data-library="queueAdd" data-i18n="library.queueAdd">${t("library.queueAdd")}</button></div><ul class="library-queue"></ul></details>
<div class="library-buttons"><button type="button" class="pref-button" data-library="focus" data-i18n="library.focus">${t("library.focus")}</button></div>`;
    root.querySelector('[data-library-panel="documents"]').innerHTML = `
      <div class="library-buttons">
        <button type="button" class="pref-button" data-library="export" data-i18n="library.export">${t("library.export")}</button>
        <button type="button" class="pref-button" data-library="prepareVideo" aria-expanded="false" aria-controls="${tabPrefix}-video-options" data-i18n="library.prepareVideo">${t("library.prepareVideo")}</button>
      </div>
      <div class="library-video-options" id="${tabPrefix}-video-options" hidden>
        <div class="field" data-caption-field hidden>
          <label for="${tabPrefix}-caption-transition" data-i18n="library.captionTransition">${t("library.captionTransition")}</label>
          <select id="${tabPrefix}-caption-transition" data-caption-transition>
            <option value="none" data-i18n="library.captionTransition.none">${t("library.captionTransition.none")}</option>
          </select>
        </div>
        <div class="library-buttons">
          <button type="button" class="pref-button" data-library="exportVideo" data-i18n="library.exportVideo">${t("library.exportVideo")}</button>
          <button type="button" class="pref-button" data-library="dismissVideo" data-i18n="reader.cancel">${t("reader.cancel")}</button>
        </div>
      </div>
      <div class="library-buttons library-export-job" hidden>
        <button type="button" class="pref-button" data-library="pauseExport" hidden data-i18n="library.pauseExport">${t("library.pauseExport")}</button>
        <button type="button" class="pref-button" data-library="resumeExport" hidden data-i18n="library.resumeExport">${t("library.resumeExport")}</button>
        <button type="button" class="pref-button" data-library="downloadPartial" hidden data-i18n="library.downloadPartial">${t("library.downloadPartial")}</button>
        <button type="button" class="pref-button" data-library="resumeVideo" data-i18n="library.resumeVideo" hidden>${t("library.resumeVideo")}</button>
        <button type="button" class="pref-button" data-library="downloadVideo" data-i18n="library.downloadVideo" hidden>${t("library.downloadVideo")}</button>
        <button type="button" class="pref-button" data-library="cancelExport" data-i18n="library.cancelExport" hidden>${t("library.cancelExport")}</button>
      </div>`;
    root.querySelector('[data-library-panel="management"]').innerHTML = `      <details><summary data-i18n="library.exclusions">${t("library.exclusions")}</summary><button type="button" class="pref-button" data-library="pickExclude" data-i18n="library.pickExclude">${t("library.pickExclude")}</button><ul class="library-exclusions"></ul></details>
      <details><summary data-i18n="library.dictionary">${t("library.dictionary")}</summary><label><span data-i18n="library.dictionaryLabel">${t("library.dictionaryLabel")}</span><textarea rows="4" class="library-dictionary" placeholder="${t("library.dictionaryPlaceholder")}" aria-label="${t("library.dictionary")}" data-i18n-placeholder="library.dictionaryPlaceholder" data-i18n-aria-label="library.dictionary"></textarea></label><button type="button" class="pref-button" data-library="dictionary" data-i18n="library.saveDictionary">${t("library.saveDictionary")}</button></details>
`;
    function activateGroup(key, focus=false) {
      if(!groups.some(([id])=>id===key))return;
      globalThis.SesliOkuSettings?.closeDropdowns();
      if (key !== "documents") setVideoOptionsOpen(false, false);
      for(const tab of root.querySelectorAll('[data-library-tab]')){
        const selected=tab.dataset.libraryTab===key;
        tab.setAttribute('aria-selected',String(selected));tab.tabIndex=selected?0:-1;
        if(selected&&focus)tab.focus();
      }
      for(const panel of root.querySelectorAll('[data-library-panel]'))panel.hidden=panel.dataset.libraryPanel!==key;
      const scroller=root.closest('.preferences');if(scroller)scroller.scrollTop=0;
      root.dispatchEvent(new CustomEvent('library-group-change',{bubbles:true,detail:key}));
    }
    const onTabClick=event=>{const tab=event.target.closest('[data-library-tab]');if(tab)activateGroup(tab.dataset.libraryTab);};
    const onTabKey=event=>{
      const tab=event.target.closest('[data-library-tab]');
      if(!tab||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
      event.preventDefault();event.stopPropagation();
      const index=groups.findIndex(([key])=>key===tab.dataset.libraryTab);
      const next=event.key==='Home'?0:event.key==='End'?groups.length-1:(index+(event.key==='ArrowRight'?1:groups.length-1))%groups.length;
      activateGroup(groups[next][0],true);
    };
    const onActivate=event=>activateGroup(event.detail);
    root.addEventListener('click',onTabClick);root.addEventListener('keydown',onTabKey);root.addEventListener('library-activate',onActivate);
    let context = null; const drafts=new Map();
    const videoOptions = root.querySelector(".library-video-options");
    const prepareVideo = root.querySelector('[data-library="prepareVideo"]');
    const submitVideo = root.querySelector('[data-library="exportVideo"]');
    const dismissVideo = root.querySelector('[data-library="dismissVideo"]');
    const captionTransition = root.querySelector("[data-caption-transition]");
    const exportStatus = root.querySelector(".library-export");
    const exportJob = root.querySelector(".library-export-job");
    const pauseExport = root.querySelector('[data-library="pauseExport"]');
    const resumeExport = root.querySelector('[data-library="resumeExport"]');
    const downloadPartial = root.querySelector('[data-library="downloadPartial"]');
    const cancelExport = root.querySelector('[data-library="cancelExport"]');
    const resumeVideo = root.querySelector('[data-library="resumeVideo"]');
    const downloadVideo = root.querySelector('[data-library="downloadVideo"]');
    let submittingVideo = false;
    let lastTransition = "none";
    function setVideoOptionsOpen(open, notifyLayout = true) {
      if (videoOptions.hidden === !open) return;
      if (!open) globalThis.SesliOkuSettings?.closeDropdowns();
      if (open && captionTransition.value !== lastTransition) {
        captionTransition.value = lastTransition;
        captionTransition.dispatchEvent(new Event("change"));
      }
      videoOptions.hidden = !open;
      prepareVideo.setAttribute("aria-expanded", String(open));
      if (notifyLayout) root.dispatchEvent(new CustomEvent("library-group-change", { bubbles: true, detail: "documents" }));
    }
    videoOptions.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.defaultPrevented || submittingVideo) return;
      event.preventDefault();
      setVideoOptionsOpen(false);
      prepareVideo.focus();
    });
    const feedback = text => { root.querySelector(".library-feedback").textContent = text; };
    const button = (label, actionName, args = {}) => { const node = document.createElement("button"); node.type = "button"; node.className = "pref-button"; node.textContent = label; node.dataset.library = actionName; node._libraryArgs = args; return node; };
    function refresh(value) {
      let key = ""; try { if (context?.url) key = pageKey(context.url); } catch {}
      const page = value.pages[key];
      root.querySelector(".library-current").textContent = page?.anchor && !page.completed
        ? t("library.status.savedPosition", { title: context?.title || page.title })
        : context?.title || t("library.status.noPosition");
      root.querySelector('[data-library="resume"]').disabled = !page?.anchor || page.completed;
      const active=root.getRootNode().activeElement||document.activeElement;
      if(!active?.closest('.library-item')) {
      const bookmarks = root.querySelector(".library-bookmarks"); bookmarks.replaceChildren();
      const searchLocale = i18n?.locale() || "tr";
      const query = root.querySelector('[type="search"]').value.toLocaleLowerCase(searchLocale);
      const matches = item => [item.title,item.url,item.note,...(item.tags||[])].join(' ').toLocaleLowerCase(searchLocale).includes(query);
      const editor = (item,collection,title) => {
        const key=collection+':'+item.id;const draft=drafts.get(key)||item;
        const details=document.createElement('details');details.className='library-item';const summary=document.createElement('summary');summary.textContent=title;
        const note=document.createElement('textarea');note.rows=2;note.value=draft.note||'';note.setAttribute('aria-label',t('library.noteLabel'));note.placeholder=t('library.notePlaceholder');
        const labels=document.createElement('input');labels.type='text';labels.value=Array.isArray(draft.tags)?draft.tags.join(', '):(draft.tags||'');labels.placeholder=t('library.tagsPlaceholder');labels.setAttribute('aria-label',t('library.tagsLabel'));
        const save=document.createElement('button');save.type='button';save.className='pref-button';save.textContent=t('library.saveNote');save.addEventListener('click',async()=>{try{await action('itemEdit',{collection,id:item.id,note:note.value,tags:labels.value});drafts.delete(key);feedback(t('library.noteSaved'));}catch(error){feedback(error.message);}});
        const remember=()=>drafts.set(key,{note:note.value,tags:labels.value});note.addEventListener('input',remember);labels.addEventListener('input',remember);
        details.append(summary,note,labels,save);return details;
      };
      for (const item of value.bookmarks.filter(matches)) {
        const row = document.createElement("li"); const title = document.createElement("span"); title.textContent = `${item.title} — ${item.anchor.quote.slice(0, 80)}`;
        row.append(editor(item,'bookmarks',title.textContent), button(t("library.open"), "bookmarkOpen", { id: item.id }), button(t("library.remove"), "bookmarkRemove", { id: item.id })); bookmarks.appendChild(row);
      }
      if (!bookmarks.children.length) bookmarks.textContent = t("library.noBookmarks");
      const queue = root.querySelector(".library-queue"); queue.replaceChildren();
      for (const item of value.queue.filter(matches)) {
        const row = document.createElement("li"); const title = document.createElement("span"); title.textContent = `${item.status === "reading" ? "▶ " : item.status === "done" ? "✓ " : item.status === "error" ? "! " : ""}${item.title}`; title.title = item.error || item.url;
        row.append(editor(item,'queue',title.textContent), button("↑", "queueMove", { id: item.id, direction: -1 }), button("↓", "queueMove", { id: item.id, direction: 1 }), button(t("library.remove"), "queueRemove", { id: item.id })); queue.appendChild(row);
      }
      if (!queue.children.length) queue.textContent = t("library.emptyQueue");
      }
      root.querySelector('[data-library="queueStop"]').disabled = !value.queueRunning;
      root.querySelector('[data-library="queueStart"]').disabled = !value.queue.length;
      const exclusions = root.querySelector(".library-exclusions"); exclusions.replaceChildren();
      for (const item of page?.exclusions || []) { const row = document.createElement("li"); const text = document.createElement("span"); text.textContent = item.quote || item.selector; row.append(text, button(t("library.removeExclusion"), "excludeRemove", { id: item.id, url: key })); exclusions.appendChild(row); }
      if (!exclusions.children.length) exclusions.textContent = t("library.noExclusions");
      refreshExport(value);
    }
    function refreshExport(value) {
      const job = value.export;
      const working = job?.status === "working";
      const paused = job?.status === "paused";
      const busy = working || paused;
      const canPause = job?.kind === "mp3" || job?.kind === "mp4";
      const workingKey = { offline: "library.export.workingOffline", mp4: "library.export.workingMp4" }[job?.kind] || "library.export.workingMp3";
      let exportText = working
        ? t(workingKey, { percent: job.percent })
        : job?.status === "done"
          ? t(job.kind === "offline" ? "library.export.offlineDone" : "library.export.downloaded", { filename: job.filename })
          : job?.status === "error"
            ? job.error
            : job?.status === "canceled"
              ? t("library.export.canceled")
              : "";
      if (paused) exportText = job.kind.toUpperCase() + " · " + t("player.paused") + " · " + job.percent + "%";
      if (paused || (working && job.kind === "mp4")) {
        if (Number.isInteger(job.completed) && job.total > 0) {
          exportText += " · " + t("library.export.videoParts", { completed: job.completed, total: job.total });
        }
      } else if (working && job.waitingSince) {
        const seconds = Math.max(0, Math.floor((Date.now() - job.waitingSince) / 1000));
        exportText += " · " + t(job.phase === "tempo" ? "library.export.tempo" : "library.export.parts", { completed: job.completed, total: job.total, current: job.completed + 1, chars: job.chars, seconds, speed: job.speed });
        if (seconds >= 30 && job.phase !== "tempo") exportText += " · " + t("library.export.slow");
        exportText += " · " + t("library.export.keepOpen");
      }
      if (exportStatus.textContent !== exportText) exportStatus.textContent = exportText;
      if (busy && !videoOptions.hidden) {
        const active = root.getRootNode().activeElement;
        const restoreFocus = active === prepareVideo || videoOptions.contains(active);
        setVideoOptionsOpen(false);
        if (restoreFocus) exportStatus.focus({ preventScroll: true });
      }
      prepareVideo.disabled = busy || submittingVideo;
      submitVideo.disabled = busy || submittingVideo;
      dismissVideo.disabled = submittingVideo;
      root.querySelector('[data-library="export"]').disabled = busy || submittingVideo;
      pauseExport.hidden = !(canPause && working);
      resumeExport.hidden = !(canPause && paused);
      downloadPartial.hidden = !(canPause && job.completed > 0 && (busy || (job.background && job.status === "error")));
      cancelExport.hidden = !busy;
      resumeVideo.hidden = !(job?.background && job.status === "error");
      downloadVideo.hidden = !(job?.background && job.status === "done");
      exportJob.hidden = [pauseExport, resumeExport, downloadPartial, cancelExport, resumeVideo, downloadVideo].every(button => button.hidden);
    }
    root.querySelector('[type="search"]').addEventListener('input',()=>refresh(data));
    root.addEventListener('focusout',()=>setTimeout(()=>refresh(data),0));
    const progressTimer = setInterval(() => {
      if (root.isConnected && data.export?.status === "working" && data.export.kind !== "mp4") refreshExport(data);
    }, 1000);
    const unsubscribe = subscribe(refresh);
    action("context").then(result => {
      context = result.context;
      if (context?.captionTransitions?.length) {
        for (const id of context.captionTransitions) {
          const key = `library.captionTransition.${id}`;
          const option = new Option(t(key), id);
          option.dataset.i18n = key;
          captionTransition.add(option);
        }
        captionTransition.closest("[data-caption-field]").hidden = false;
      }
      refresh(data);
      root.dispatchEvent(new Event('library-context'));
    }).catch(error => feedback(error.message));
    const unsubscribeSettings = globalThis.SesliOkuSettings.subscribe(settings => {
      if (document.activeElement !== root.querySelector(".library-dictionary") && root.getRootNode().activeElement !== root.querySelector(".library-dictionary")) root.querySelector(".library-dictionary").value = (settings.pronunciationRules || []).map(rule => `${rule.from} = ${rule.to}`).join("\n");
    });
    root.addEventListener("click", async event => {
      const target = event.target.closest("[data-library]"); if (!target || target.disabled) return;
      let name = target.dataset.library; const args = { ...(target._libraryArgs || {}) };
      try {
        if (name === "dictionary") { await globalThis.SesliOkuSettings.update({ pronunciationRules: dictionary(root.querySelector(".library-dictionary").value) }); feedback(t("library.dictionarySaved")); return; }
        if (name === "queueAdd") { args.url = root.querySelector('input[type="url"]').value; name = "queueAddUrl"; }
        if (name === "queueCurrent") { args.url = context?.url; args.title = context?.title; name = "queueAddUrl"; }
        if (name === "prepareVideo") {
          if (context?.videoExport === "reload") throw new Error(t("errors.videoReload"));
          if (context?.videoExport && context.videoExport !== "available") throw new Error(t("errors.videoUnavailable"));
          feedback("");
          setVideoOptionsOpen(videoOptions.hidden);
          return;
        }
        if (name === "dismissVideo") {
          setVideoOptionsOpen(false);
          prepareVideo.focus();
          return;
        }
        if (name === "exportVideo") {
          if (videoOptions.hidden) return;
          args.captionTransition = captionTransition.value;
          const hadFocus = root.getRootNode().activeElement === submitVideo;
          submittingVideo = true;
          refreshExport(data);
          try {
            await action(name, args);
            lastTransition = args.captionTransition;
            setVideoOptionsOpen(false);
            if (hadFocus && exportStatus.textContent) exportStatus.focus({ preventScroll: true });
            feedback("");
          } finally {
            submittingVideo = false;
            refreshExport(data);
          }
          return;
        }
        if (name === "export") setVideoOptionsOpen(false);
        if (exportJob.contains(target)) {
          if (target.hidden) return;
          args.jobId = data.export?.jobId;
          target.disabled = true;
          try {
            const result = await action(name, args);
            feedback(result.message ?? "");
          } finally {
            target.disabled = false;
          }
          return;
        }
        const result = await action(name, args); feedback(result.message ?? t("library.done"));
        if (name === "pickExclude" && location.protocol === "chrome-extension:") window.close();
      } catch (error) { feedback(error.message); }
    });
    const toolsUi = globalThis.SesliOkuTools?.mount(root, { action, feedback, button, context: () => context, refresh });
    const releaseI18n = i18n?.observe(root) || (() => {});
    const unsubscribeLocale = (i18n?.subscribe(() => {
      if (!root.isConnected) return;
      refresh(data);
    })) || (() => {});
    return { activateGroup, dispose() { clearInterval(progressTimer); root.removeEventListener('click',onTabClick);root.removeEventListener('keydown',onTabKey);root.removeEventListener('library-activate',onActivate);unsubscribe(); unsubscribeSettings(); releaseI18n(); unsubscribeLocale(); toolsUi?.dispose(); } };
  }
  const css = `
    @layer base, themes, preferences, experience;
    @layer experience {
      .wrap .preferences { max-height: min(62vh, 540px); overflow-y: auto; overscroll-behavior: contain; }
      .reading-library { grid-column: 1 / -1; min-width: 0; font-size: 11px; }
      .library-current, .library-export, .library-feedback { margin-bottom: 7px; }
      .library-buttons, .library-url { display: flex; flex-wrap: wrap; gap: 5px; margin: 7px 0; }
      .library-item { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .reading-library input:is([type="search"],[type="text"],[type="number"]) { box-sizing: border-box; min-width: 0; width: 100%; padding: 5px; font: inherit; color: inherit; background: var(--panel, #242a24); border: 1px solid var(--border, #56604a); user-select: text; -webkit-user-select: text; }
      .library-tabs { flex-wrap:wrap; margin:8px 0 0; }
      .library-panel { min-width:0; }
      .library-panel[hidden] { display:none !important; }
      .library-video-options {
        box-sizing: border-box; max-inline-size: 24rem; margin-block: 8px; padding: 9px;
        border: 1px solid var(--border, #56604a); border-radius: var(--theme-radius, 5px);
      }
      .library-video-options > .library-buttons { margin-block: 8px 0; }
      .library-export-job { width: fit-content; max-width: 100%; padding-block-start: 7px; border-block-start: 1px solid var(--border, #56604a); }
      .reading-library details { margin-top: 10px; }
      .reading-library summary { cursor: pointer; }
      .reading-library ul { margin: 7px 0; padding: 0; list-style: none; }
      .reading-library li { display: flex; align-items: center; gap: 4px; margin: 5px 0; }
      .reading-library li > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .reading-library textarea, .reading-library input[type="url"] {
        box-sizing: border-box; width: 100%; min-width: 0; padding: 6px; border: 1px solid var(--border, #56604a);
        font: inherit; color: inherit; background: var(--panel, #242a24); border-radius: var(--theme-radius, 3px);
        user-select: text; -webkit-user-select: text;
      }
      .reading-library textarea { display: block; margin: 5px 0; resize: vertical; }
      .library-url input { flex: 1; }
      .playback-controls { box-sizing: border-box; width: 100%; max-width: 1120px; margin: 0 auto; padding-inline: 12px; }
      .playback-strip { display: flex; align-items: center; gap: 8px; padding: 5px 0 8px; font-size: 11px; }
      .playback-strip button { display: grid; place-items: center; box-sizing: border-box; width: auto; height: 25px; min-height: 25px; padding: 0 7px; flex: none; font-size: 11px; border-radius: var(--theme-radius, 5px); background: var(--theme-button, #ffffff12); }
      .playback-strip input { flex: 1; min-width: 30px; width: 100%; }
      .playback-strip output { flex: none; font-size: 10px; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .repeat-controls, .reading-sections { padding: 0 12px 6px; font-size: 11px; }
      .repeat-controls button, .reading-sections button { width: auto; height: auto; min-height: 25px; padding: 4px 8px; font: inherit; }
      .backup-file { max-width: 170px; }
      .focus-reader { margin: 0 6px 8px; border: 1px solid var(--border, #56604a); background: var(--panel, #242a24); color: var(--text, #f7f7f5); }
      .focus-reader[hidden], .playback-strip [hidden] { display: none; }
      .reading-sections-list { max-height: 220px; overflow: auto; }
      .reading-sections label { display:flex;align-items:center;gap:6px;flex:1; }
      .focus-heading { display: flex; align-items: center; gap: 12px; padding: 10px 16px; font: inherit; border-bottom: 1px solid var(--border, #56604a); }
      .focus-heading h2 { flex: 1; min-width: 0; font: inherit; font-weight: 700; margin: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      .focus-heading button { width: auto; height: 25px; min-height: 25px; padding: 0 8px; font-size: 11px; }
      .focus-text { position: relative; max-height: 52vh; overflow-y: auto; padding: var(--focus-padding, 20px) max(var(--focus-padding, 18px), calc((100% - var(--focus-width, 760px)) / 2)); font-family: var(--focus-font, Georgia, serif); font-size: var(--focus-font-size, 22px); line-height: var(--focus-line-height, 1.8); }
      .focus-text p { margin: 0 0 18px; padding: 8px 12px; border-left: 3px solid transparent; cursor: pointer; }
      .focus-text p.active { border-left-color: var(--focus-word-bg, #d9f27a); }
      .focus-text mark { background: var(--focus-word-bg, #d9f27a); color: var(--focus-word-text, #111); }
      .focus-reader[data-background="paper"] .focus-text { position: relative; background: #fbfaf4; color: #232720; }
      .focus-reader[data-background="dark"] .focus-text { position: relative; background: #1b1d1f; color: #ecefea; }
      .exclude-preview { position: fixed; inset: auto; margin: 0; padding: 0; pointer-events: none; box-sizing: border-box; border: 2px dashed #ee8c26; background: #ee8c2622; }
      @media (max-width: 460px) { .playback-controls { padding-inline: 4px; } .playback-strip { padding-block: 5px; gap: 4px; } .playback-strip button { padding: 0 4px; } .playback-strip output { font-size: 9px; } }
    }
  `;
  globalThis.SesliOkuLibrary = Object.freeze({ ready, pageKey, queueUrl, mutate, css, action, subscribe, dictionary, pronounce, mapBoundaries, detectLanguage, stripMp3Tags, partialExportFilename, mount,
    clean, tags, siteOrigin, resolveAnchor, current: () => data, isReady: () => loaded });
})();
