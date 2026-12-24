/* Runtime UI translator: dictionary + rules + MutationObserver.
 * Config comes from the injector as two globals:
 *   window.__APP_ZH_DICT  = { "English text": "中文" }
 *   window.__APP_ZH_RULES = [["regex source", "替换模板（$1 = 捕获组，可用词典再译）"], ...]
 * Text that is not an exact dictionary hit is left untouched, so chat content,
 * code, user data and anything unknown stay in the original language.
 */
(function () {
  "use strict";
  if (window.__appZhInjected) { if (window.__appZh) window.__appZh.refresh(); return; }
  window.__appZhInjected = true;

  var DICT = window.__APP_ZH_DICT || {};
  var RAW_RULES = window.__APP_ZH_RULES || [];
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, KBD: 1, SAMP: 1, SVG: 1, CANVAS: 1, TEXTAREA: 1 };
  var SKIP_CLASS = ["cm-editor", "monaco-editor", "xterm", "prose", "markdown", "hljs", "shiki", "katex", "mermaid"];
  var ATTRS = ["placeholder", "title", "aria-label", "aria-description", "aria-placeholder", "alt"];
  var norm = function (s) { return String(s).replace(/\s+/g, " ").trim(); };
  /* Rules are regexes, so long strings are capped before they run. Exact
   * dictionary hits are a hash lookup and are allowed at any length. */
  var MAX_RULE_LEN = 160;

  function buildMap(d) {
    var m = Object.create(null);
    for (var k in d) {
      if (!d[k]) continue;
      var key = norm(k);
      if (key) m[key] = d[k];
    }
    return m;
  }

  function buildRules(raw) {
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      try { out.push({ re: new RegExp(raw[i][0]), zh: raw[i][1] }); } catch (e) {}
    }
    return out;
  }

  var map = buildMap(DICT);
  var rules = buildRules(RAW_RULES);

  var suffixRe = /^(.*?)([:：?？!！.。…]+)$/;

  function translateGroup(g) {
    return map[g] || g;
  }

  function applyRules(t) {
    for (var i = 0; i < rules.length; i++) {
      var m = rules[i].re.exec(t);
      if (!m) continue;
      var out = rules[i].zh;
      for (var g = 1; g < m.length; g++) out = out.split("$" + g).join(translateGroup(m[g]));
      return out;
    }
    return null;
  }

  function lookup(raw) {
    var t = norm(raw);
    if (!t) return null;
    var hit = map[t];
    if (hit) return hit;
    if (t.length > MAX_RULE_LEN) return null;
    var r = applyRules(t);
    if (r) return r;
    var m = suffixRe.exec(t);
    if (m) {
      var base = map[m[1].trim()];
      if (base) return base + (m[2] === ":" ? "：" : m[2] === "?" ? "？" : m[2] === "!" ? "！" : m[2]);
    }
    return null;
  }

  function skipped(el) {
    while (el && el.nodeType === 1) {
      if (SKIP_TAGS[el.tagName]) return true;
      if (el.isContentEditable) return true;
      if (el.hasAttribute && el.hasAttribute("data-zh-skip")) return true;
      var cn = el.getAttribute && el.getAttribute("class");
      if (cn) {
        for (var i = 0; i < SKIP_CLASS.length; i++) if (cn.indexOf(SKIP_CLASS[i]) >= 0) return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  var stats = { text: 0, attr: 0 };

  /* What this engine wrote, so a dictionary reload can undo it. Only the exact
   * value we produced is reverted; if the app has since rewritten the node we
   * leave it alone instead of restoring a stale original. */
  var wroteText = new WeakMap();
  var wroteAttrs = new WeakMap();

  function translateTextNode(node) {
    var raw = node.nodeValue;
    if (!raw || !raw.trim()) return;
    if (node.parentElement && skipped(node.parentElement)) return;
    var v = lookup(raw);
    if (!v) return;
    var lead = /^\s*/.exec(raw)[0];
    var tail = /\s*$/.exec(raw)[0];
    var next = lead + v + tail;
    if (next === raw) return;
    wroteText.set(node, { from: raw, to: next });
    node.nodeValue = next;
    stats.text++;
  }

  function translateAttrs(el) {
    if (!el || el.nodeType !== 1 || skipped(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var val = el.getAttribute(ATTRS[i]);
      if (!val) continue;
      var v = lookup(val);
      if (v && v !== val) {
        var rec = wroteAttrs.get(el);
        if (!rec) { rec = {}; wroteAttrs.set(el, rec); }
        if (!(ATTRS[i] in rec)) rec[ATTRS[i]] = { from: val, to: v };
        el.setAttribute(ATTRS[i], v);
        stats.attr++;
      }
    }
    if (el.tagName === "INPUT") {
      var type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "submit" || type === "button") {
        var rawValue = el.value;
        var v2 = lookup(rawValue);
        if (v2 && v2 !== rawValue) {
          var rec2 = wroteAttrs.get(el);
          if (!rec2) { rec2 = {}; wroteAttrs.set(el, rec2); }
          if (!("value" in rec2)) rec2["value"] = { from: rawValue, to: v2 };
          el.value = v2;
          stats.attr++;
        }
      }
    }
  }

  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { translateTextNode(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.nodeType === 1) translateAttrs(root);
    var doc = root.ownerDocument || root;
    var walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    var n = walker.nextNode();
    while (n) {
      if (n.nodeType === 3) translateTextNode(n);
      else translateAttrs(n);
      n = walker.nextNode();
    }
  }

  function translateTitle() {
    var v = lookup(document.title);
    if (v && document.title !== v) document.title = v;
  }

  /* Undo everything this engine wrote, so a dictionary reload starts from the
   * app's own text. Nodes the app has rewritten since are left untouched. */
  function revertAll() {
    var root = document.body || document.documentElement;
    if (!root) return 0;
    var n = 0;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    var node = walker.nextNode();
    while (node) {
      if (node.nodeType === 3) {
        var rec = wroteText.get(node);
        if (rec && node.nodeValue === rec.to) { node.nodeValue = rec.from; n++; }
      } else {
        var arec = wroteAttrs.get(node);
        if (arec) {
          for (var a in arec) {
            var cur = a === "value" ? node.value : node.getAttribute(a);
            if (cur === arec[a].to) {
              if (a === "value") node.value = arec[a].from;
              else node.setAttribute(a, arec[a].from);
              n++;
            }
          }
        }
      }
      node = walker.nextNode();
    }
    wroteText = new WeakMap();
    wroteAttrs = new WeakMap();
    return n;
  }

  var queued = null;
  function noteError(e) {
    try {
      var errs = window.__appZhErrors || (window.__appZhErrors = []);
      if (errs.length < 50) errs.push(String((e && e.message) || e));
    } catch (e2) {}
  }
  function schedule(root) {
    if (queued) { queued.push(root); return; }
    queued = [root];
    setTimeout(function () {
      var roots = queued;
      queued = null;
      for (var i = 0; i < roots.length; i++) {
        try { walk(roots[i]); } catch (e) { noteError(e); }
      }
      try { translateTitle(); } catch (e) { noteError(e); }
    }, 0);
  }

  var observer = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type === "characterData") {
        var val = r.target && r.target.nodeValue;
        if (!val || !/[A-Za-z]/.test(val) || /[\u4e00-\u9fff]/.test(val)) continue;
        if (r.target.parentElement && !skipped(r.target.parentElement)) schedule(r.target);
      } else if (r.type === "attributes") {
        if (r.target) schedule(r.target);
      } else {
        for (var j = 0; j < r.addedNodes.length; j++) {
          var node = r.addedNodes[j];
          if (node.nodeType === 1 || node.nodeType === 3) schedule(node);
        }
      }
    }
  });

  function start() {
    try { walk(document.body || document.documentElement); } catch (e) {}
    try { translateTitle(); } catch (e) {}
    setTimeout(function () { schedule(document.body || document.documentElement); }, 800);
    setTimeout(function () { schedule(document.body || document.documentElement); }, 2500);
    document.addEventListener("visibilitychange", function () { schedule(document.body || document.documentElement); });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS.concat(["value"])
    });
  }

  window.__appZh = {
    size: Object.keys(map).length,
    rules: rules.length,
    stats: stats,
    lookup: lookup,
    errors: function () { return window.__appZhErrors || []; },
    refresh: function () { schedule(document.body || document.documentElement); },
    /* Full reload: swap dictionary and rules, undo the previous pass, re-translate.
     * Called by the injector when dict.json / rules.json change on disk. */
    reload: function (d, r) {
      if (d) map = buildMap(d);
      if (r) rules = buildRules(r);
      window.__appZh.size = Object.keys(map).length;
      window.__appZh.rules = rules.length;
      stats.text = 0;
      stats.attr = 0;
      try { revertAll(); } catch (e) {}
      schedule(document.body || document.documentElement);
      return { size: window.__appZh.size, rules: window.__appZh.rules, reverted: true };
    },
    /* Incremental merge, kept for callers that only add entries. */
    setDict: function (d) {
      for (var key2 in d) { if (d[key2]) map[norm(key2)] = d[key2]; }
      window.__appZh.size = Object.keys(map).length;
      schedule(document.body || document.documentElement);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
