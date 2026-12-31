// Browser preload script for holding back only Paseo's own first frame message
// (`{ __paseoHtmlFrame: { type: "ready" } }`) and counting our page's frame loads,
// view readings, and give-up sentence readability without looking for Paseo's empty document.

/**
 * Returns a Firefox BiDi preload function string.
 * - In the top window, wraps `window.addEventListener`/`removeEventListener` for `message`
 *   to delay only `{ __paseoHtmlFrame: { type: "ready" } }` messages according to policy
 *   (`mode: 'every' | 'first' | 'none'`, `delayMs`), counts each newly added non-inert
 *   `<iframe>` as a load of our page, and exposes `window.__lateReady`.
 * - In child iframes, notifies the top window each time a `view` message with `index === 0`
 *   arrives so the caller can observe the next 30-second reading of the list on the same frame.
 */
export function makeLateReadyPreload({ delayMs = 200, mode = 'none' } = {}) {
  return `function () {
    let isTop = false;
    try { isTop = window === window.top; } catch { isTop = false; }

    if (!isTop) {
      if (window.__lateReadyChildInstalled) return;
      window.__lateReadyChildInstalled = true;
      let viewCount = 0;
      window.addEventListener('message', event => {
        const data = event?.data;
        if (data && typeof data === 'object' && data.type === 'view' && data.index === 0) {
          viewCount += 1;
          try { window.parent.postMessage({ __lateReadyEvent: { kind: 'view', count: viewCount } }, '*'); } catch {}
        }
      });
      return;
    }

    if (window.__lateReadyTopInstalled) return;
    window.__lateReadyTopInstalled = true;

    const policy = { delayMs: ${Number(delayMs)}, mode: ${JSON.stringify(mode)} };
    const origAdd = window.addEventListener;
    const origRemove = window.removeEventListener;
    const wrappedMap = new WeakMap();
    const activeEntries = new Set();

    let openingStartedAt = Date.now();
    let nextLoadIndex = 0;
    let loads = [];
    let heldMessages = [];
    let elToLoad = new WeakMap();
    let winToLoad = new WeakMap();
    let activeIframes = new Map();
    let seenReadyEvents = new WeakMap();
    let currentLoad = null;

    const rel = (ts = Date.now()) => Math.max(0, Math.round(ts - openingStartedAt));
    const isIgnoredIframe = el => el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true';
    const isChildEvent = data => Boolean(data && typeof data === 'object' && !Array.isArray(data) && '__lateReadyEvent' in data);
    const isPaseoReady = data => Boolean(
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      data.__paseoHtmlFrame &&
      typeof data.__paseoHtmlFrame === 'object' &&
      data.__paseoHtmlFrame.type === 'ready'
    );

    const bindWindow = (el, load) => {
      try {
        const win = el.contentWindow;
        if (win) winToLoad.set(win, load);
      } catch {}
    };

    const onIframeAdded = el => {
      if (!(el instanceof HTMLIFrameElement) || isIgnoredIframe(el)) return;
      if (activeIframes.has(el)) return;
      const load = {
        loadIndex: ++nextLoadIndex,
        cameAtMs: rel(Date.now()),
        wentAtMs: null,
        viewCount: 0,
      };
      loads.push(load);
      elToLoad.set(el, load);
      activeIframes.set(el, load);
      currentLoad = load;
      bindWindow(el, load);
    };

    const onIframeRemoved = el => {
      if (!(el instanceof HTMLIFrameElement)) return;
      const load = activeIframes.get(el);
      if (!load) return;
      if (load.wentAtMs === null) load.wentAtMs = rel(Date.now());
      activeIframes.delete(el);
      if (currentLoad === load) {
        const remaining = [...activeIframes.values()];
        currentLoad = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      }
    };

    const walkIframes = (node, fn) => {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName === 'IFRAME') fn(node);
      if (node.querySelectorAll) {
        for (const frame of node.querySelectorAll('iframe')) fn(frame);
      }
    };

    const scanCurrentDom = () => {
      if (!document.documentElement) return;
      for (const el of document.querySelectorAll('iframe')) onIframeAdded(el);
    };

    const resolveLoadBySource = source => {
      if (!source) return null;
      const mapped = winToLoad.get(source);
      if (mapped) return mapped;
      scanCurrentDom();
      for (const [el, load] of activeIframes.entries()) {
        try {
          if (el.contentWindow === source) {
            winToLoad.set(source, load);
            return load;
          }
        } catch {}
      }
      return null;
    };

    origAdd.call(window, 'message', event => {
      if (!isChildEvent(event?.data)) return;
      const msg = event.data.__lateReadyEvent;
      const load = resolveLoadBySource(event.source);
      if (!load || !msg) return;
      if (msg.kind === 'view') {
        load.viewCount = Math.max(load.viewCount, Number(msg.count) || 0);
      }
    }, true);

    window.addEventListener = function (type, listener, options) {
      if (type !== 'message' || !listener || (typeof listener !== 'function' && typeof listener.handleEvent !== 'function')) {
        return origAdd.call(this, type, listener, options);
      }
      const listenerSrc = typeof listener === 'function' ? String(listener) : '';
      const entry = {
        capture: typeof options === 'boolean' ? options : Boolean(options && options.capture),
        removed: false,
        forLoad: currentLoad,
        looksLikeHtmlFrame: listenerSrc.includes('routePageMessage'),
        pendingTimers: [],
        wrapped: null,
      };
      entry.wrapped = function (event) {
        if (event && isChildEvent(event.data)) return;
        if (event && isPaseoReady(event.data)) {
          const load = resolveLoadBySource(event.source);
          const holdMs = !load
            ? 0
            : policy.mode === 'every'
              ? policy.delayMs
              : (policy.mode === 'first' && load.loadIndex === 1 ? policy.delayMs : 0);
          if (holdMs > 0) {
            const tracksThisLoad = Boolean(entry.forLoad === load || entry.looksLikeHtmlFrame);
            let record = seenReadyEvents.get(event);
            if (!record) {
              record = {
                loadIndex: load.loadIndex,
                configuredDelayMs: holdMs,
                heldAtEpoch: Date.now(),
                heldAtMs: rel(Date.now()),
                heldForMs: null,
                outcome: 'pending',
              };
              seenReadyEvents.set(event, record);
              heldMessages.push(record);
            }
            void event.data;
            void event.source;
            const ctx = this;
            const pending = { timerId: null, record, tracksThisLoad };
            pending.timerId = setTimeout(() => {
              const idx = entry.pendingTimers.indexOf(pending);
              if (idx !== -1) entry.pendingTimers.splice(idx, 1);
              if (entry.removed) {
                if ((tracksThisLoad || record.heldForMs === null) && record.outcome === 'pending') {
                  record.heldForMs = Date.now() - record.heldAtEpoch;
                  record.outcome = 'cancelled_on_unmount';
                }
                return;
              }
              if (tracksThisLoad || record.heldForMs === null) {
                record.heldForMs = Date.now() - record.heldAtEpoch;
                record.outcome = 'delivered_after_delay';
              }
              if (typeof listener === 'function') listener.call(ctx, event);
              else listener.handleEvent(event);
            }, holdMs);
            entry.pendingTimers.push(pending);
            return;
          }
        }
        if (typeof listener === 'function') listener.call(this, event);
        else listener.handleEvent(event);
      };
      let list = wrappedMap.get(listener);
      if (!list) { list = []; wrappedMap.set(listener, list); }
      list.push(entry);
      activeEntries.add(entry);
      return origAdd.call(this, type, entry.wrapped, options);
    };

    window.removeEventListener = function (type, listener, options) {
      if (type === 'message' && listener) {
        const list = wrappedMap.get(listener);
        if (list) {
          const capture = typeof options === 'boolean' ? options : Boolean(options && options.capture);
          const idx = list.findIndex(item => item.capture === capture);
          if (idx !== -1) {
            const [entry] = list.splice(idx, 1);
            entry.removed = true;
            activeEntries.delete(entry);
            for (const pending of entry.pendingTimers.splice(0)) {
              clearTimeout(pending.timerId);
              if ((pending.tracksThisLoad || pending.record.heldForMs === null) && pending.record.outcome === 'pending') {
                pending.record.heldForMs = Date.now() - pending.record.heldAtEpoch;
                pending.record.outcome = 'cancelled_on_unmount';
              }
            }
            return origRemove.call(this, type, entry.wrapped, options);
          }
        }
      }
      return origRemove.call(this, type, listener, options);
    };

    const observer = new MutationObserver(mutations => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.removedNodes) walkIframes(node, onIframeRemoved);
          for (const node of m.addedNodes) walkIframes(node, onIframeAdded);
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });

    const isVisibleElement = el => {
      if (!el || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
    };

    const findGiveUpElement = sentence => {
      const byTestId = document.querySelector('[data-testid="rooms-frame-give-up"]');
      if (byTestId && isVisibleElement(byTestId) && byTestId.textContent.trim() === sentence) return byTestId;
      for (const el of document.querySelectorAll('[data-testid="plugin-surface-body"] *')) {
        if (el.childElementCount === 0 && el.textContent.trim() === sentence && isVisibleElement(el)) return el;
      }
      return null;
    };

    const measureGiveUp = sentence => {
      const el = findGiveUpElement(sentence);
      if (!el) return { found: false };
      const parse = c => {
        const m = String(c ?? '').match(/[\\d.]+/g);
        if (!m || m.length < 3) return [0, 0, 0, 0];
        return [Number(m[0]), Number(m[1]), Number(m[2]), m.length >= 4 ? Number(m[3]) : 1];
      };
      const over = ([r, g, b, a], [r2, g2, b2]) => [r * a + r2 * (1 - a), g * a + g2 * (1 - a), b * a + b2 * (1 - a), 1];
      const lum = c => {
        const [r, g, b] = c.slice(0, 3).map(v => {
          const p = v / 255;
          return p <= 0.04045 ? p / 12.92 : ((p + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const chain = [];
      let fade = 1;
      for (let item = el; item; item = item.parentElement) {
        const st = getComputedStyle(item);
        if (st.display === 'none' || st.visibility === 'hidden') fade = 0;
        chain.unshift(parse(st.backgroundColor));
        fade *= Number(st.opacity);
      }
      const behind = chain.reduce((below, c) => over(c, below), [255, 255, 255, 1]);
      const fg = parse(getComputedStyle(el).color);
      const fgOver = over([fg[0], fg[1], fg[2], fg[3] * fade], behind);
      const [hi, lo] = [lum(fgOver), lum(behind)].sort((a, b) => b - a);
      const ratio = (hi + 0.05) / (lo + 0.05);
      const rect = el.getBoundingClientRect();
      const insideWindow =
        rect.left >= 0 &&
        rect.top >= 0 &&
        rect.right <= window.innerWidth &&
        rect.bottom <= window.innerHeight;
      const cx = Math.min(window.innerWidth - 1, Math.max(0, Math.round(rect.left + rect.width / 2)));
      const cy = Math.min(window.innerHeight - 1, Math.max(0, Math.round(rect.top + rect.height / 2)));
      const top = document.elementFromPoint(cx, cy);
      const notCovered = Boolean(top && (top === el || el.contains(top) || top.contains(el)));
      return {
        found: true,
        text: el.textContent.trim(),
        visible: rect.width > 0 && rect.height > 0 && fade > 0 && notCovered,
        insideWindow,
        notCovered,
        contrast: Number(ratio.toFixed(2)),
        color: getComputedStyle(el).color,
        behindRgb: behind.slice(0, 3).map(Math.round),
        rect: { left: Math.round(rect.left), top: Math.round(rect.top), right: Math.round(rect.right), bottom: Math.round(rect.bottom), width: Math.round(rect.width), height: Math.round(rect.height) },
        windowSize: { width: window.innerWidth, height: window.innerHeight },
      };
    };

    const countVisibleFrames = () =>
      [...document.querySelectorAll('iframe')].filter(el => {
        if (isIgnoredIframe(el)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).length;

    const clearPendingTimers = () => {
      for (const entry of activeEntries) {
        for (const pending of entry.pendingTimers.splice(0)) {
          clearTimeout(pending.timerId);
        }
      }
    };

    window.__lateReady = {
      beginOpening(next = {}) {
        clearPendingTimers();
        if (typeof next.delayMs === 'number') policy.delayMs = next.delayMs;
        if (typeof next.mode === 'string') policy.mode = next.mode;
        openingStartedAt = Date.now();
        nextLoadIndex = 0;
        loads = [];
        heldMessages = [];
        elToLoad = new WeakMap();
        winToLoad = new WeakMap();
        activeIframes = new Map();
        seenReadyEvents = new WeakMap();
        currentLoad = null;
        scanCurrentDom();
      },
      disable() {
        policy.delayMs = 0;
        policy.mode = 'none';
        clearPendingTimers();
      },
      findGiveUp(sentence) {
        return Boolean(findGiveUpElement(sentence));
      },
      measureGiveUp,
      snapshot() {
        const serializedHeld = heldMessages.map(item => ({
          loadIndex: item.loadIndex,
          configuredDelayMs: item.configuredDelayMs,
          heldAtMs: item.heldAtMs,
          heldForMs: item.heldForMs ?? Math.max(0, Date.now() - item.heldAtEpoch),
          outcome: item.outcome,
        }));
        return {
          policy: { ...policy },
          loads: loads.map(l => ({
            loadIndex: l.loadIndex,
            cameAtMs: l.cameAtMs,
            wentAtMs: l.wentAtMs,
            viewCount: l.viewCount,
          })),
          reloads: Math.max(0, loads.length - 1),
          activeFrames: activeIframes.size,
          visibleFrames: countVisibleFrames(),
          heldCount: serializedHeld.length,
          heldDurationsMs: serializedHeld.map(item => item.heldForMs),
          heldMessages: serializedHeld,
        };
      },
    };
  }`;
}
