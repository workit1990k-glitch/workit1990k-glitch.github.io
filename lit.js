(function () {
  'use strict';
  if (window.__LT_SCRAPER_LOADED__) return;
  window.__LT_SCRAPER_LOADED__ = true;

  // ================== CONFIG ==================
  const CONFIG = {
    DELAY_BETWEEN_PAGES_MS: 5000,   // 5s between pagination pages of a single story
    DELAY_BETWEEN_STORIES_MS: 5000, // 5s between different stories
    MAX_PAGES_PER_STORY: 100,
    MAX_RETRIES: 2,
  };

  // ================== STATE ==================
  const state = {
    stories: [],
    chapters: [],
    failed: [],
    running: false,
    aborted: false,
    author: 'author',
    sourceUrl: location.href,
  };

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ================== UI ==================
  const ui = buildUI();

  function buildUI() {
    const root = document.createElement('div');
    root.id = '__lt_scraper_ui__';
    root.style.cssText = `
      position:fixed; top:10px; right:10px; width:420px; max-height:80vh;
      background:#1e1e1e; color:#d4d4d4; font-family:'Segoe UI',sans-serif;
      border-radius:8px; box-shadow:0 4px 20px rgba(0,0,0,.5);
      z-index:2147483647; display:flex; flex-direction:column;
      font-size:13px; overflow:hidden;
    `;
    root.innerHTML = `
      <div style="background:#2d2d2d; padding:10px 12px; display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #444;">
        <strong style="color:#fff;">LT Scraper</strong>
        <div>
          <button id="__lt_min" style="background:none;border:none;color:#aaa;cursor:pointer;font-size:16px;padding:0 6px;">−</button>
          <button id="__lt_close" style="background:none;border:none;color:#aaa;cursor:pointer;font-size:16px;padding:0 6px;">×</button>
        </div>
      </div>
      <div id="__lt_body" style="padding:10px 12px; display:flex; flex-direction:column; gap:8px; overflow-y:auto;">
        <div id="__lt_status" style="font-weight:bold; color:#4CAF50;">Ready</div>
        <progress id="__lt_progress" value="0" max="100" style="width:100%;"></progress>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          <button id="__lt_start"  style="background:#4CAF50;color:#fff;border:none;padding:6px 10px;border-radius:4px;cursor:pointer;">Start Scrape (All)</button>
          <button id="__lt_retry"  style="background:#ff9800;color:#fff;border:none;padding:6px 10px;border-radius:4px;cursor:pointer;" disabled>Retry Failed</button>
          <button id="__lt_epub"   style="background:#2196F3;color:#fff;border:none;padding:6px 10px;border-radius:4px;cursor:pointer;" disabled>Build EPUB</button>
          <button id="__lt_abort"  style="background:#f44336;color:#fff;border:none;padding:6px 10px;border-radius:4px;cursor:pointer;" disabled>Abort</button>
        </div>
        <div id="__lt_log" style="background:#111; border-radius:4px; padding:8px; height:220px; overflow-y:auto; font-family:'Courier New',monospace; font-size:11px; line-height:1.4; white-space:pre-wrap;"></div>
      </div>
    `;
    document.body.appendChild(root);
    return {
      root,
      body: root.querySelector('#__lt_body'),
      status: root.querySelector('#__lt_status'),
      progress: root.querySelector('#__lt_progress'),
      log: root.querySelector('#__lt_log'),
      startBtn: root.querySelector('#__lt_start'),
      retryBtn: root.querySelector('#__lt_retry'),
      epubBtn: root.querySelector('#__lt_epub'),
      abortBtn: root.querySelector('#__lt_abort'),
      minBtn: root.querySelector('#__lt_min'),
      closeBtn: root.querySelector('#__lt_close'),
    };
  }

  function log(msg, color) {
    const line = document.createElement('div');
    line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
    if (color) line.style.color = color;
    ui.log.appendChild(line);
    ui.log.scrollTop = ui.log.scrollHeight;
    console.log('[LT]', msg);
  }
  function setStatus(txt, color) {
    ui.status.textContent = txt;
    ui.status.style.color = color || '#4CAF50';
  }
  function setProgress(cur, total) {
    const pct = total ? Math.round((cur / total) * 100) : 0;
    ui.progress.value = pct;
    setStatus(`Processing ${cur}/${total} (${pct}%)`);
  }

  let minimized = false;
  ui.minBtn.onclick = () => {
    minimized = !minimized;
    ui.body.style.display = minimized ? 'none' : 'flex';
    ui.minBtn.textContent = minimized ? '+' : '−';
  };
  ui.closeBtn.onclick = () => { ui.root.remove(); window.__LT_SCRAPER_LOADED__ = false; };

  // ================== CHAPTER DISCOVERY (scoped) ==================
  // Only look inside role="list" elements whose class contains "_list_"
  function getStoryListContainers(root = document) {
    return [...root.querySelectorAll('[role="list"]')]
      .filter(el => /(?:^|\s)_list_[^\s]*/.test(el.className || ''));
  }

  function authorStoryLinks(root = document) {
    const containers = getStoryListContainers(root);
    if (!containers.length) {
      console.warn('[LT] No role="list" [class*="_list_"] containers found.');
      return [];
    }
    const links = [];
    for (const container of containers) {
      for (const a of container.querySelectorAll('a[href*="/s/"]')) {
        let rawHref = a.getAttribute('href') || '';
        let href;
        if (rawHref.startsWith('https://www.literotica.com/s/')) href = rawHref.split('?')[0];
        else if (rawHref.startsWith('/s/')) href = 'https://www.literotica.com' + rawHref.split('?')[0];
        else continue;
        if (!/^https:\/\/www\.literotica\.com\/s\//.test(href)) continue;
        const title = a.textContent.trim() || a.getAttribute('title')?.trim() || 'Untitled';
        links.push({ href, title });
      }
    }
    return links;
  }

  function getPaginationUrls(doc, baseUrl) {
    const pagination = doc.querySelector('div.panel.clearfix._pagination_nqq7s_1, .b-pager, [class*="pagination"]');
    if (!pagination) return [baseUrl];
    const pageLinks = [...pagination.querySelectorAll('a[href*="?page="]')]
      .map(a => {
        let rawHref = a.getAttribute('href') || a.href;
        if (rawHref.startsWith('/s/')) return 'https://www.literotica.com' + rawHref;
        if (rawHref.startsWith('https://www.literotica.com/s/')) return rawHref.split('?')[0];
        return rawHref;
      })
      .filter(h => h && h.includes('?page='));
    if (!pageLinks.length) return [baseUrl];
    const pages = pageLinks.map(href => {
      try {
        const url = new URL(href);
        const page = parseInt(url.searchParams.get('page'), 10);
        return { page, href: `https://www.literotica.com${url.pathname}?page=${page}` };
      } catch { return null; }
    }).filter(p => p && !isNaN(p.page)).sort((a, b) => a.page - b.page);
    const urls = [baseUrl];
    for (const p of pages) if (p.page > 1 && !urls.includes(p.href)) urls.push(p.href);
    return urls;
  }

  // ================== FETCH ==================
  async function getDoc(url, retries = CONFIG.MAX_RETRIES) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: { 'Accept': 'text/html,application/xhtml+xml' }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const html = await res.text();
        return new DOMParser().parseFromString(html, 'text/html');
      } catch (e) {
        if (attempt < retries) {
          log(`  ↻ retry ${attempt + 1}/${retries}: ${e.message}`, '#ff9800');
          await sleep(2000 * (attempt + 1));
        } else throw e;
      }
    }
  }

  // ================== XHTML ==================
  function htmlToXhtml(html) {
    if (!html) return '';
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(`<div id="root" xmlns="http://www.w3.org/1999/xhtml">${html}</div>`, 'text/html');
      const root = doc.getElementById('root');
      root.querySelectorAll('p').forEach(p => {
        const hasBlockChild = [...p.children].some(c =>
          ['div','ul','ol','table','blockquote','hr','h1','h2','h3','h4','h5','h6','pre','section','article','aside','header','footer','nav']
            .includes(c.tagName.toLowerCase()));
        if (hasBlockChild) {
          while (p.firstChild) p.parentNode.insertBefore(p.firstChild, p);
          p.remove();
        }
      });
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let node;
      while (node = walker.nextNode()) {
        if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
          const newX = doc.createElementNS('http://www.w3.org/1999/xhtml', node.localName);
          for (const { name, value } of node.attributes) newX.setAttribute(name, value);
          while (node.firstChild) newX.appendChild(node.firstChild);
          node.parentNode.replaceChild(newX, node);
        }
      }
      const textWalker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let t;
      while (t = textWalker.nextNode()) {
        t.textContent = t.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      }
      let out = new XMLSerializer().serializeToString(root);
      out = out.replace(/^<div[^>]*id="root"[^>]*>/i, '').replace(/<\/div>$/i, '');
      return out;
    } catch (e) {
      console.warn('XHTML conversion failed:', e);
      return String(html).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    }
  }
  function escapeXml(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }
  function escapeAttr(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
      .replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');
  }

  // ================== CORE SCRAPE ==================
  async function processCompleteStory(url, chapterTitle) {
    const doc = await getDoc(url);
    const pageUrls = getPaginationUrls(doc, url).slice(0, CONFIG.MAX_PAGES_PER_STORY);

    let fullContent = '';
    let title = chapterTitle || '';
    let authorHtml = '', tags = '', info = '';

    for (let i = 0; i < pageUrls.length; i++) {
      if (state.aborted) throw new Error('Aborted');
      if (i > 0) {
        log(`  ⏳ waiting ${CONFIG.DELAY_BETWEEN_PAGES_MS / 1000}s before page ${i + 1}/${pageUrls.length}`, '#888');
        await sleep(CONFIG.DELAY_BETWEEN_PAGES_MS);
      }
      const pageDoc = i === 0 ? doc : await getDoc(pageUrls[i]);

      if (i === 0) {
        if (!title) title = pageDoc.querySelector('h1.j_bm, h1.story-title, h1')?.textContent.trim() || 'Untitled';
        const authorA = pageDoc.querySelector('.clearfix.panel.y_eP a.y_eU, a[class*="author"], .author-link');
        if (authorA) authorHtml = `<p><strong>Author:</strong> <a href="${escapeAttr(authorA.href)}">${escapeXml(authorA.textContent.trim())}</a></p>\n`;
        const tagLinks = pageDoc.querySelectorAll('.bn_Q a.av_as, .tags a, [class*="tag"] a');
        if (tagLinks.length) tags = `<p><strong>Tags:</strong> ${[...tagLinks].map(a => `<a href="${escapeAttr(a.href)}">${escapeXml(a.textContent.trim())}</a>`).join(', ')}</p>\n`;
        const desc = pageDoc.querySelector('#tabpanel-info .bn_B, .story-description, .description');
        if (desc) info = `<p><em>${escapeXml(desc.textContent.trim())}</em></p>\n`;
      }

      const selectors = ['.panel.article p', '.story-content p', '.article-content p', 'article p', '.content p'];
      let pageContent = '';
      for (const sel of selectors) {
        const els = pageDoc.querySelectorAll(sel);
        if (els.length) {
          const rawHtml = [...els].map(el => el.outerHTML).join('\n');
          pageContent = htmlToXhtml(rawHtml);
          break;
        }
      }
      fullContent += pageContent + '\n';
      if (i < pageUrls.length - 1) fullContent += '<hr class="page-break"/>\n';
    }

    return { title, content: [authorHtml, tags, info, fullContent].filter(Boolean).join('\n'), url, success: true };
  }

  async function scrapeStory(story) {
    try {
      log(`▶ ${story.title}`, '#64b5f6');
      const res = await processCompleteStory(story.href, story.title);
      log(`✓ ${res.title}`, '#4CAF50');
      return res;
    } catch (e) {
      log(`✗ ${story.title}: ${e.message}`, '#f44336');
      return { url: story.href, title: story.title, success: false, error: e.message };
    }
  }

  // ================== RUN ==================
  async function runScrape(indices) {
    if (state.running) return;
    state.running = true;
    state.aborted = false;
    state.chapters = [];
    state.failed = [];
    ui.startBtn.disabled = true;
    ui.abortBtn.disabled = false;
    ui.retryBtn.disabled = true;
    ui.epubBtn.disabled = true;

    let done = 0;
    const total = indices.length;

    for (let k = 0; k < indices.length; k++) {
      if (state.aborted) break;
      const story = state.stories[indices[k]];
      const result = await scrapeStory(story);
      if (result.success) state.chapters.push(result);
      else state.failed.push(result);
      done++;
      setProgress(done, total);

      if (k < indices.length - 1 && !state.aborted) {
        log(`  ⏳ waiting ${CONFIG.DELAY_BETWEEN_STORIES_MS / 1000}s before next story`, '#888');
        await sleep(CONFIG.DELAY_BETWEEN_STORIES_MS);
      }
    }

    state.running = false;
    ui.startBtn.disabled = false;
    ui.abortBtn.disabled = true;

    if (state.aborted) {
      setStatus(`Aborted. ${state.chapters.length} scraped, ${state.failed.length} failed.`, '#ff9800');
    } else {
      setStatus(`Done. ${state.chapters.length} stories scraped, ${state.failed.length} failed.`,
        state.failed.length ? '#ff9800' : '#4CAF50');
    }

    if (state.failed.length) {
      ui.retryBtn.disabled = false;
      ui.retryBtn.textContent = `Retry Failed (${state.failed.length})`;
    }

    if (state.chapters.length && !state.aborted) {
      log('Auto-building EPUB…', '#2196F3');
      await buildAndDownloadEpub();
    }
  }

  // ================== RETRY FAILED ==================
  async function retryFailed() {
    if (state.running || !state.failed.length) return;
    const failedCopy = state.failed.slice();
    state.failed = [];
    state.running = true;
    state.aborted = false;
    ui.retryBtn.disabled = true;
    ui.startBtn.disabled = true;
    ui.abortBtn.disabled = false;

    let done = 0;
    const total = failedCopy.length;
    for (let k = 0; k < failedCopy.length; k++) {
      if (state.aborted) { state.failed.push(failedCopy[k]); continue; }
      const f = failedCopy[k];
      const result = await scrapeStory({ href: f.url, title: f.title });
      if (result.success) state.chapters.push(result);
      else state.failed.push(result);
      done++;
      setProgress(done, total);
      if (k < failedCopy.length - 1 && !state.aborted) {
        log(`  ⏳ waiting ${CONFIG.DELAY_BETWEEN_STORIES_MS / 1000}s`, '#888');
        await sleep(CONFIG.DELAY_BETWEEN_STORIES_MS);
      }
    }

    state.running = false;
    ui.startBtn.disabled = false;
    ui.abortBtn.disabled = true;

    if (state.failed.length) {
      ui.retryBtn.disabled = false;
      ui.retryBtn.textContent = `Retry Failed (${state.failed.length})`;
    } else {
      setStatus(`All retried successfully. Total: ${state.chapters.length}`, '#4CAF50');
    }
    if (state.chapters.length) {
      log('Auto-building EPUB…', '#2196F3');
      await buildAndDownloadEpub();
    }
  }

  // ================== EPUB ==================
  async function buildAndDownloadEpub() {
    try {
      ui.epubBtn.disabled = true;
      setStatus('Building EPUB…', '#2196F3');
      const blob = await generateEpub(state.chapters, state.author, state.sourceUrl);
      const fname = `${state.author.replace(/[^a-z0-9]/gi, '_')}.epub`;
      downloadBlob(blob, fname);
      setStatus('EPUB downloaded ✓', '#4CAF50');
      log(`EPUB saved as ${fname}`, '#4CAF50');
    } catch (e) {
      log(`EPUB build failed: ${e.message}`, '#f44336');
      setStatus('EPUB build failed', '#f44336');
    } finally {
      ui.epubBtn.disabled = state.chapters.length === 0;
    }
  }

  async function generateEpub(chapters, author, sourceUrl) {
    if (typeof JSZip === 'undefined') await loadJSZip();
    const zip = new JSZip();
    const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0, v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });

    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml',
      `<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles>\n    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>\n  </rootfiles>\n</container>`);

    const oebps = zip.folder('OEBPS');
    const chapterFiles = [];

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const safeTitle = (ch.title || `Story ${i + 1}`).replace(/[^a-z0-9]/gi, '_').toLowerCase().slice(0, 50);
      const filename = `chap_${String(i + 1).padStart(3, '0')}_${safeTitle}.xhtml`;
      const escapedTitle = escapeXml(ch.title);
      const content = String(ch.content || '')
        .replace(/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi, '&amp;')
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
      const xhtml = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en">\n<head>\n  <title>${escapedTitle}</title>\n  <meta charset="UTF-8"/>\n</head>\n<body>\n  <h1>${escapedTitle}</h1>\n  <section class="chapter-content">\n${content}\n  </section>\n</body>\n</html>`;
      oebps.file(filename, xhtml);
      chapterFiles.push({ id: `chap${i + 1}`, href: filename, title: ch.title });
    }

    const manifest = chapterFiles.map(c => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml"/>`).join('\n    ');
    const spine = chapterFiles.map(c => `<itemref idref="${c.id}"/>`).join('\n    ');
    const opf = `<?xml version="1.0" encoding="UTF-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">\n  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">\n    <dc:identifier id="BookId">urn:uuid:${uuid}</dc:identifier>\n    <dc:title>${escapeXml(author || 'Novel')}</dc:title>\n    <dc:creator opf:role="aut">${escapeXml(author || 'Unknown')}</dc:creator>\n    <dc:language>en</dc:language>\n    <dc:description>${escapeXml(sourceUrl)}</dc:description>\n  </metadata>\n  <manifest>\n    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>\n    ${manifest}\n  </manifest>\n  <spine toc="ncx">\n    ${spine}\n  </spine>\n</package>`;
    oebps.file('content.opf', opf);

    const navPoints = chapterFiles.map((c, i) =>
      `<navPoint id="${c.id}" playOrder="${i + 1}">\n      <navLabel><text>${escapeXml(c.title)}</text></navLabel>\n      <content src="${c.href}"/>\n    </navPoint>`).join('\n    ');
    const ncx = `<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">\n  <head>\n    <meta name="dtb:uid" content="urn:uuid:${uuid}"/>\n    <meta name="dtb:depth" content="1"/>\n    <meta name="dtb:totalPageCount" content="0"/>\n    <meta name="dtb:maxPageNumber" content="0"/>\n  </head>\n  <docTitle><text>${escapeXml(author || 'Novel')}</text></docTitle>\n  <navMap>\n    ${navPoints}\n  </navMap>\n</ncx>`;
    oebps.file('toc.ncx', ncx);

    return await zip.generateAsync({ type: 'blob', mimeType: 'application/epub+zip' });
  }

  function loadJSZip() {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load JSZip'));
      document.head.appendChild(s);
    });
  }

  function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ================== BUTTONS ==================
  ui.startBtn.onclick = async () => {
    if (state.running) return;
    log('Scanning [role="list"][class*="_list_"] for story links…');
    let stories = authorStoryLinks(document);
    const seen = new Set();
    stories = stories.filter(s => (seen.has(s.href) ? false : (seen.add(s.href), true)));
    if (!stories.length) {
      log('No story links found inside role="list" containers.', '#f44336');
      setStatus('No stories found', '#f44336');
      return;
    }
    state.stories = stories;
    const urlParts = new URL(location.href).pathname.split('/');
    state.author = urlParts[urlParts.indexOf('authors') + 1] || 'author';
    log(`Found ${stories.length} stories inside the list panel. Starting (all)…`);
    await runScrape([...Array(stories.length).keys()]);
  };

  ui.retryBtn.onclick = () => retryFailed();
  ui.abortBtn.onclick = () => { state.aborted = true; log('Abort requested…', '#ff9800'); };
  ui.epubBtn.onclick = () => buildAndDownloadEpub();

  log('LT Scraper ready. Click "Start Scrape (All)".');
  setStatus('Ready', '#4CAF50');
})();
