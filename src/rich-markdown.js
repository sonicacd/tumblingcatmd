// Read-only enhancement of rendered Markdown. Never writes to Toast UI's model.
// Every original text/element stays in the reader; generated visuals are hidden
// from its source mapping and can be revealed again for Find and copy operations.
export const MAX_FORMULA_LENGTH = 4096;
export const MAX_DIAGRAM_LENGTH = 20000;
const MAX_FORMULAS_PER_RENDER = 150;
const MAX_DIAGRAMS_PER_RENDER = 24;
const sourceBlocks = new Set(['paragraph', 'heading', 'tableCell']);
const excludedInline = new Set(['code', 'link', 'image', 'htmlInline', 'htmlBlock']);
const renderedRoots = new WeakMap();
let katexModule;
let mermaidModule;
let diagramId = 0;

function escaped(source, offset) {
  let slashCount = 0;
  for (let i = offset - 1; i >= 0 && source[i] === '\\'; i--) slashCount++;
  return slashCount % 2 === 1;
}

/** Deliberately conservative inline rules avoid dollar-denominated prices. */
export function scanMath(source, limit = MAX_FORMULAS_PER_RENDER) {
  const matches = [];
  for (let offset = 0; offset < source.length && matches.length < limit;) {
    if (source[offset] === '`' && !escaped(source, offset)) {
      const length = /^`+/.exec(source.slice(offset))[0].length;
      // Skip Markdown code spans (an unmatched delimiter remains ordinary text).
      let cursor = offset + length;
      while ((cursor = source.indexOf('`', cursor)) !== -1) {
        const run = /^`+/.exec(source.slice(cursor))[0].length;
        if (run === length) break;
        cursor += run;
      }
      offset = cursor >= 0 ? cursor + length : offset + length;
      continue;
    }
    let delimiter = null;
    let close;
    let display = false;
    if (!escaped(source, offset)) {
      if (source.startsWith('$$', offset) && source[offset - 1] !== '$' && source[offset + 2] !== '$') {
        delimiter = close = '$$'; display = true;
      } else if (source[offset] === '$' && source[offset - 1] !== '$' && source[offset + 1] !== '$' && source[offset + 1] && !/\s/.test(source[offset + 1])) {
        delimiter = close = '$';
      } else if (source.startsWith('\\[', offset)) {
        delimiter = '\\['; close = '\\]'; display = true;
      } else if (source.startsWith('\\(', offset)) {
        delimiter = '\\('; close = '\\)';
      }
    }
    if (!delimiter) { offset++; continue; }
    const from = offset + delimiter.length;
    const scanLimit = Math.min(source.length - close.length, from + MAX_FORMULA_LENGTH);
    let end = -1;
    for (let cursor = from; cursor <= scanLimit; cursor++) {
      if (!display && /[\r\n`]/.test(source[cursor])) break;
      if (!source.startsWith(close, cursor) || escaped(source, cursor)) continue;
      if (close === '$' && (source[cursor - 1] === '$' || source[cursor + 1] === '$')) continue;
      if (close === '$$' && (source[cursor - 1] === '$' || source[cursor + 2] === '$')) continue;
      // A dollar directly before a number is more likely to start another price.
      if (close === '$' && (cursor === from || /\s/.test(source[cursor - 1]) || /[0-9]/.test(source[cursor + 1] || ''))) break;
      end = cursor;
      break;
    }
    if (end < 0) { offset += delimiter.length; continue; }
    const formula = source.slice(from, end).trim();
    const to = end + close.length;
    if (formula) matches.push({ from: offset, to, raw: source.slice(offset, to), formula, display });
    offset = to;
  }
  return matches;
}

function lineOffsets(source) {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') offsets.push(i + 1);
  return offsets;
}

function sourceRange(node, offsets, length) {
  const [first, last] = node?.sourcepos || [];
  if (!first || !last || offsets[first[0] - 1] === undefined || offsets[last[0] - 1] === undefined) return null;
  const from = offsets[first[0] - 1] + first[1] - 1;
  const to = offsets[last[0] - 1] + last[1];
  if (from < 0 || to <= from || to > length + 1) return null;
  return { from, to: Math.min(length, to) };
}

function* descendants(node) {
  for (let child = node?.firstChild; child; child = child.next) {
    yield child;
    yield* descendants(child);
  }
}

function collectMathBlocks(markdown, ast) {
  const offsets = lineOffsets(markdown);
  const blocks = new Map();
  for (const node of descendants(ast)) {
    if (!sourceBlocks.has(node.type)) continue;
    const range = sourceRange(node, offsets, markdown.length);
    if (!range) continue;
    const source = markdown.slice(range.from, range.to);
    if (!/\$|\\[[(]/.test(source)) continue;
    const exclusions = [...descendants(node)]
      .filter((child) => excludedInline.has(child.type))
      .map((child) => sourceRange(child, offsets, markdown.length)).filter(Boolean);
    const matches = scanMath(source).filter((match) => !exclusions.some((exclusion) => (
      match.from + range.from < exclusion.to && match.to + range.from > exclusion.from
    )));
    if (matches.length) blocks.set(String(node.id), { source, matches });
  }
  return blocks;
}

function unescapeMarkdown(value) {
  return value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1');
}

function inlineCandidateForms(raw) {
  const decoded = unescapeMarkdown(raw);
  // The Reader parser may have interpreted paired asterisks/underscores as
  // inline emphasis before enhancement. Only use this variant if unambiguous.
  const plain = decoded.replace(/(\*{1,2}|_{1,2})([^\r\n]+?)\1/g, '$2');
  return [...new Set([raw, decoded, plain])];
}

function inlineTextIndex(block) {
  const doc = block.ownerDocument;
  const walker = doc.createTreeWalker(block, 1 | 4 /* element and text */);
  const segments = [];
  const parts = [];
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 1) {
      if (node.tagName === 'BR') { parts.push('\n'); offset++; }
      continue;
    }
    const hidden = node.parentElement?.closest('button,[aria-hidden="true"]');
    if (hidden && block.contains(hidden)) continue;
    const value = node.nodeValue || '';
    if (!value.length) continue;
    segments.push({ node, from: offset, to: offset + value.length, blocked: Boolean(node.parentElement?.closest('code,pre,a')) });
    parts.push(value); offset += value.length;
  }
  return { text: parts.join(''), segments };
}

function numberOfOccurrences(text, needle) {
  let count = 0;
  for (let start = 0; (start = text.indexOf(needle, start)) !== -1; start += needle.length) count++;
  return count;
}

function findInlineTargets(block, matches) {
  const { text, segments } = inlineTextIndex(block);
  const targets = [];
  let offset = 0;
  const variantCounts = new Map();
  for (const match of matches) for (const variant of inlineCandidateForms(match.raw)) variantCounts.set(variant, (variantCounts.get(variant) || 0) + 1);
  const occurrences = new Map();
  for (const match of matches) {
    // Avoid incorrectly rendering an escaped dollar expression identical to a
    // real expression elsewhere in the same block; leave ambiguous source raw.
    const variants = inlineCandidateForms(match.raw);
    let selected = null;
    for (const variant of variants) {
      if (!variant) continue;
      if (!occurrences.has(variant)) occurrences.set(variant, numberOfOccurrences(text, variant));
      if (occurrences.get(variant) !== variantCounts.get(variant)) continue;
      const from = text.indexOf(variant, offset);
      if (from < 0) continue;
      const to = from + variant.length;
      const first = segments.find((segment) => segment.from <= from && from < segment.to);
      const last = segments.find((segment) => segment.from < to && to <= segment.to);
      if (!first || !last || first.node.parentElement !== last.node.parentElement || segments.some((segment) => segment.blocked && segment.from < to && segment.to > from)) continue;
      selected = { match, from, to, first, last };
      break;
    }
    if (selected) { targets.push(selected); offset = selected.to; }
  }
  return targets;
}

function createMathTarget(doc, match) {
  const host = doc.createElement('span');
  host.className = `rich-math${match.display ? ' rich-math-display' : ''}`;
  host.setAttribute('role', 'math');
  host.setAttribute('aria-label', match.formula);
  const source = doc.createElement('span'); source.className = 'rich-source';
  const visual = doc.createElement('span'); visual.className = 'rich-visual'; visual.setAttribute('aria-hidden', 'true');
  host.append(source, visual);
  return { host, source, visual, match };
}

function prepareMathTargets(contents, markdown, ast) {
  if (typeof markdown !== 'string' || !ast || !/\$|\\[[(]/.test(markdown)) return [];
  const blocks = collectMathBlocks(markdown, ast);
  const targets = [];
  for (const block of contents.querySelectorAll('p[data-nodeid],h1[data-nodeid],h2[data-nodeid],h3[data-nodeid],h4[data-nodeid],h5[data-nodeid],h6[data-nodeid],th[data-nodeid],td[data-nodeid]')) {
    if (targets.length >= MAX_FORMULAS_PER_RENDER) break;
    const entry = blocks.get(block.dataset.nodeid);
    if (!entry || block.closest('pre,.rich-math,.rich-diagram')) continue;
    const standalone = entry.matches.length === 1 && entry.source.trim() === entry.matches[0].raw.trim();
    if (standalone && entry.matches[0].display) {
      const target = createMathTarget(block.ownerDocument, entry.matches[0]);
      target.source.append(...block.childNodes);
      block.append(target.host);
      targets.push(target);
      continue;
    }
    const remaining = MAX_FORMULAS_PER_RENDER - targets.length;
    const ranges = findInlineTargets(block, entry.matches).slice(0, remaining);
    // Split in reverse document order so earlier offsets remain valid.
    for (const selected of ranges.reverse()) {
      const { match, first, last, from, to } = selected;
      const range = block.ownerDocument.createRange();
      range.setStart(first.node, from - first.from);
      range.setEnd(last.node, to - last.from);
      const target = createMathTarget(block.ownerDocument, match);
      target.source.append(range.extractContents());
      range.insertNode(target.host);
      targets.push(target);
    }
  }
  return targets;
}

function prepareDiagramTargets(contents) {
  const targets = [];
  const blocks = new Set([...contents.querySelectorAll('pre.lang-mermaid,pre > code[data-language="mermaid" i]')]
    .map((element) => element.tagName === 'PRE' ? element : element.parentElement));
  for (const pre of blocks) {
    if (targets.length >= MAX_DIAGRAMS_PER_RENDER || pre.closest('.rich-diagram')) continue;
    const code = pre.querySelector('code');
    const source = code?.textContent || '';
    if (!source.trim()) continue;
    const doc = pre.ownerDocument;
    const host = doc.createElement('div'); host.className = 'rich-diagram';
    const visual = doc.createElement('div'); visual.className = 'rich-visual'; visual.setAttribute('aria-hidden', 'true');
    const button = doc.createElement('button'); button.type = 'button'; button.className = 'rich-source-toggle';
    button.textContent = '查看图表源码'; button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      const show = host.classList.toggle('rich-show-source');
      button.textContent = show ? '隐藏图表源码' : '查看图表源码';
      button.setAttribute('aria-expanded', String(show));
    });
    pre.replaceWith(host); pre.classList.add('rich-source'); host.append(pre, visual, button);
    targets.push({ host, visual, source });
  }
  return targets;
}

async function loadKatex() {
  if (!katexModule) katexModule = Promise.all([import('katex'), import('katex/dist/katex.min.css')])
    .then(([module]) => module.default).catch((error) => { katexModule = null; throw error; });
  return katexModule;
}

async function loadMermaid() {
  if (!mermaidModule) mermaidModule = import('mermaid').then(({ createMermaid }) => {
    const instance = createMermaid();
    instance.initialize({
      startOnLoad: false, securityLevel: 'stricter', imageLabels: false,
      htmlLabels: false, maxTextSize: MAX_DIAGRAM_LENGTH, maxEdges: 200,
      logLevel: 'error', suppressErrorRendering: true, deterministic: true,
      linkSchemes: [], theme: 'default',
      secure: ['securityLevel', 'imageLabels', 'htmlLabels', 'startOnLoad', 'maxTextSize', 'maxEdges', 'themeCSS', 'theme', 'fontFamily']
    });
    return instance;
  }).catch((error) => { mermaidModule = null; throw error; });
  return mermaidModule;
}

export function renderMathFormula(katex, match, visual) {
  katex.render(match.formula, visual, {
    displayMode: match.display,
    throwOnError: true, trust: false, strict: 'error', maxExpand: 500, maxSize: 10,
    globalGroup: false, macros: {}
  });
}

export function validDiagramSource(source) {
  // Site-level directives/frontmatter are not necessary for a Markdown reader
  // and may override resource and display settings in third-party adapters.
  return source.length <= MAX_DIAGRAM_LENGTH && !/^\s*---(?:\r?\n|$)/.test(source) && !/%%\s*\{/.test(source);
}

async function renderDiagram(mermaid, target) {
  if (!validDiagramSource(target.source)) throw new Error('图表过大或包含自定义配置');
  const { svg, width, height } = await mermaid.render(`rollcat-diagram-${++diagramId}`, target.source);
  if (typeof svg !== 'string' || !/^\s*<svg\b/i.test(svg) || svg.length > 2_000_000) throw new Error('无效或过大的 SVG');
  // An SVG loaded as an image has no active links, scripts or external resource
  // loads. Never insert Mermaid output as executable HTML or call bindFunctions.
  const img = target.visual.ownerDocument.createElement('img');
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  img.alt = 'Mermaid 图表';
  img.decoding = 'async';
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) { img.width = Math.ceil(width); img.height = Math.ceil(height); }
  target.visual.replaceChildren(img);
  if (typeof img.decode === 'function') await img.decode();
}

function failTarget(target, label, error) {
  target.visual.replaceChildren();
  target.host.classList.add('rich-error');
  target.host.title = `${label}渲染失败，保留源码：${String(error?.message || error).slice(0, 160)}`;
}

export function setRichMarkdownFindMode(root, open) {
  root?.classList.toggle('rich-find-open', Boolean(open));
}

/**
 * Start with the original reader markup already created. Wrappers are created
 * synchronously before the async dependency imports, so Find can snapshot safe
 * source text immediately. The returned promise settles once all rich content
 * is ready or has fallen back to source, useful for image export.
 */
export function enhanceRichMarkdown(root, { markdown = '', ast = null, mathLoader = loadKatex, diagramLoader = loadMermaid } = {}) {
  const contents = root?.matches?.('.toastui-editor-contents') ? root : root?.querySelector?.('.toastui-editor-contents');
  if (!contents) return Promise.resolve();
  const previous = renderedRoots.get(contents);
  if (previous) return previous;
  const math = prepareMathTargets(contents, markdown, ast);
  const diagrams = prepareDiagramTargets(contents);
  const stillCurrent = (target) => root.contains(target.host) && contents.contains(target.host);
  const run = async () => {
    const mathPromise = math.length ? mathLoader() : null;
    const diagramPromise = diagrams.length ? diagramLoader() : null;
    // Promise.allSettled prevents an optional renderer import error from
    // aborting the whole Reader or its ordinary Markdown export.
    await Promise.allSettled([
      (async () => {
        if (!mathPromise) return;
        try {
          const katex = await mathPromise;
          for (const [index, target] of math.entries()) {
            if (index > 0 && index % 12 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
            if (!stillCurrent(target)) continue;
            try { renderMathFormula(katex, target.match, target.visual); target.host.classList.add('rich-ready'); }
            catch (error) { failTarget(target, '公式', error); }
          }
        } catch (error) { math.forEach((target) => { if (stillCurrent(target)) failTarget(target, '公式', error); }); }
      })(),
      (async () => {
        if (!diagramPromise) return;
        try {
          const mermaid = await diagramPromise;
          for (const target of diagrams) {
            if (!stillCurrent(target)) continue;
            try {
              await renderDiagram(mermaid, target);
              if (stillCurrent(target)) target.host.classList.add('rich-ready');
            } catch (error) { if (stillCurrent(target)) failTarget(target, '图表', error); }
          }
        } catch (error) { diagrams.forEach((target) => { if (stillCurrent(target)) failTarget(target, '图表', error); }); }
      })()
    ]);
  };
  const promise = run();
  renderedRoots.set(contents, promise);
  return promise;
}
