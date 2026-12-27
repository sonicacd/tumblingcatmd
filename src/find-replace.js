function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function decodeFindReplaceEscapes(value) {
  return value.replace(/\\([nrt\\])/g, (_, escape) => {
    switch (escape) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return '\\';
    }
  });
}

// Text offsets are UTF-16 code-unit offsets, like String and ProseMirror.
// Retain one run per contiguous literal / DOM text node instead of a JS object
// per character. Non-linear tokens (entities, escaped characters, and block
// separators) retain their exact source extent. Indexed reads keep the existing
// span consumer contract without eagerly materializing the character spans.
function spanAt(run, index) {
  if (!run.linear) return run.span;
  const delta = index - run.start;
  const from = run.span.from + delta;
  const to = run.span.to + delta;
  return {
    ...run.span,
    from,
    to,
    ...(run.tokenMode ? { tokenId: `${from}:${to}` } : {})
  };
}

function normalizeSliceIndex(index, length, fallback) {
  if (index === undefined) return fallback;
  const integer = Math.trunc(Number(index) || 0);
  return integer < 0 ? Math.max(length + integer, 0) : Math.min(integer, length);
}

class FindSpanMap {
  constructor() {
    this.runs = [];
    this.length = 0;
  }

  get runCount() { return this.runs.length; }

  appendRun(span, length = 1, { linear = false, tokenMode = false } = {}) {
    if (!length) return;
    this.runs.push({ start: this.length, end: this.length + length, span, linear, tokenMode });
    this.length += length;
  }

  appendLinear(span, length, { tokenMode = false } = {}) {
    this.appendRun(span, length, { linear: true, tokenMode });
  }

  push(...spans) {
    for (const span of spans) this.appendRun(span);
    return this.length;
  }

  #firstRun(index) {
    let low = 0;
    let high = this.runs.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.runs[middle].end <= index) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  get(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return undefined;
    const run = this.runs[this.#firstRun(index)];
    return spanAt(run, index);
  }

  *rangeRuns(from = 0, to = this.length) {
    const first = normalizeSliceIndex(from, this.length, 0);
    const last = normalizeSliceIndex(to, this.length, this.length);
    if (last <= first) return;
    for (let index = this.#firstRun(first); index < this.runs.length; index += 1) {
      const run = this.runs[index];
      if (run.start >= last) break;
      const start = Math.max(first, run.start);
      yield {
        ...run,
        start,
        end: Math.min(last, run.end),
        span: spanAt(run, start)
      };
    }
  }

  slice(from = 0, to = this.length) {
    const result = createFindSpanMap();
    for (const run of this.rangeRuns(from, to)) {
      result.appendRun(run.span, run.end - run.start, run);
    }
    return result;
  }

  every(predicate) {
    for (const run of this.runs) {
      for (let index = run.start; index < run.end; index += 1) {
        if (!predicate(spanAt(run, index), index, this)) return false;
      }
    }
    return true;
  }
}

export function createFindSpanMap() {
  const map = new FindSpanMap();
  return new Proxy(map, {
    get(target, property) {
      if (typeof property === 'string' && /^(?:0|[1-9]\d*)$/.test(property)) {
        return target.get(Number(property));
      }
      // Bind internal methods to the target so private methods work through
      // the proxy. All ordinary consumers use the class API or indexed reads.
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function* spanRuns(spans, from = 0, to = spans.length) {
  if (typeof spans.rangeRuns === 'function') {
    yield* spans.rangeRuns(from, to);
    return;
  }
  const first = normalizeSliceIndex(from, spans.length, 0);
  const last = normalizeSliceIndex(to, spans.length, spans.length);
  for (let index = first; index < last; index += 1) {
    yield { start: index, end: index + 1, span: spans[index], linear: false, tokenMode: false };
  }
}

function copySpanRuns(result, spans, from = 0, to = spans.length, overrides = {}) {
  for (const run of spanRuns(spans, from, to)) {
    result.appendRun({ ...run.span, ...overrides }, run.end - run.start, run);
  }
}

// These checks only inspect invariant per-run metadata, not individual offsets.
export function mappedTextAllReplaceable(spans, from, to) {
  for (const run of spanRuns(spans, from, to)) {
    if (run.span.replaceable === false) return false;
  }
  return true;
}

export function mappedTextHasSeparator(spans, from, to) {
  for (const run of spanRuns(spans, from, to)) {
    if (run.span.separator) return true;
  }
  return false;
}

export function buildMappedTextBlocks(blocks) {
  const spans = createFindSpanMap();
  const textParts = [];
  let previousBlock = null;

  blocks.forEach((block) => {
    if (previousBlock !== null) {
      textParts.push('\n');
      spans.push({
        from: previousBlock.to,
        to: block.from,
        separator: true,
        replaceable: previousBlock.parent === block.parent
      });
    }

    block.segments.forEach((segment) => {
      if (!segment.text.length) return;
      textParts.push(segment.text);
      spans.appendLinear({
        from: segment.from,
        to: segment.from + 1,
        separator: false,
        replaceable: segment.replaceable !== false
      }, segment.text.length);
    });

    previousBlock = block;
  });

  return { text: textParts.join(''), spans };
}

export function mappedTextRange(spans, from, to) {
  let first;
  let previous;
  let last;

  for (const run of spanRuns(spans, from, to)) {
    const current = run.span;
    if (current.replaceable === false) return null;
    first ??= current;

    // Reader-mode spans carry leaf/token metadata. A replacement must stay
    // inside one AST literal, without crossing raw Markdown syntax or slicing
    // one half of a decoded entity. A linear run is internally contiguous; a
    // repeated non-linear run belongs to one indivisible source token.
    if (first.leafId !== undefined) {
      if (current.leafId !== first.leafId) return null;
      if (previous && previous.tokenId !== current.tokenId && previous.to !== current.from) return null;
    }
    last = spanAt(run, run.end - 1);
    previous = last;
  }

  if (!first || !last) return null;
  if (first.leafId !== undefined && (
    (spans[from - 1]?.tokenId && spans[from - 1].tokenId === first.tokenId) ||
    (spans[to]?.tokenId && spans[to].tokenId === last.tokenId)
  )) return null;

  return [first.from, last.to];
}

export function mappedTextOffsetAtPosition(spans, position) {
  const target = Math.max(0, Number(position) || 0);
  for (const run of spanRuns(spans)) {
    if (!(run.span.to <= target)) return run.start;
    if (run.linear) {
      const passed = Math.floor(target - run.span.to) + 1;
      if (passed < run.end - run.start) return run.start + passed;
    }
  }
  return spans.length;
}

export function mappedTextNodeId(spans, from, to) {
  let result = null;
  for (const run of spanRuns(spans, from, to)) {
    const id = run.span.nodeId;
    if (id !== null && id !== undefined) {
      if (result !== null && result !== id) return null;
      result = id;
    }
  }
  return result;
}

function markdownLineStarts(markdown) {
  const starts = [0];

  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }

  return starts;
}

function markdownSourceOffset(lineStarts, position, markdownLength) {
  const line = Math.max(1, Number(position?.[0]) || 1);
  const column = Math.max(1, Number(position?.[1]) || 1);
  const lineStart = lineStarts[Math.min(line - 1, lineStarts.length - 1)] ?? 0;

  return Math.min(markdownLength, lineStart + column - 1);
}

function decodeSourceEntity(entity) {
  const numeric = entity.match(/^&#(x[\da-f]+|\d+);$/i);

  if (numeric) {
    const value = numeric[1].toLowerCase().startsWith('x')
      ? Number.parseInt(numeric[1].slice(1), 16)
      : Number.parseInt(numeric[1], 10);

    if (Number.isFinite(value) && value >= 0 && value <= 0x10FFFF) {
      return String.fromCodePoint(value);
    }
  }

  const commonEntities = {
    '&amp;': '&',
    '&apos;': "'",
    '&gt;': '>',
    '&lt;': '<',
    '&nbsp;': '\u00A0',
    '&quot;': '"'
  };

  if (commonEntities[entity]) {
    return commonEntities[entity];
  }

  if (typeof document !== 'undefined') {
    const decoder = document.createElement('textarea');
    decoder.innerHTML = entity;
    return decoder.value;
  }

  return entity;
}

function decodeMarkdownSourceSpans(source, sourceStart) {
  const text = [];
  const spans = createFindSpanMap();
  const specialPattern = /[\\&]/g;
  const entityPattern = /&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/iy;
  let plainStart = 0;

  const appendPlain = (end) => {
    if (end <= plainStart) return;
    const from = sourceStart + plainStart;
    text.push(source.slice(plainStart, end));
    spans.appendLinear({ from, to: from + 1 }, end - plainStart, { tokenMode: true });
  };

  for (let special; (special = specialPattern.exec(source));) {
    const index = special.index;
    let decoded;
    let rawLength;
    if (special[0] === '\\' && index + 1 < source.length) {
      decoded = source[index + 1];
      rawLength = 2;
    } else if (special[0] === '&') {
      entityPattern.lastIndex = index;
      const entity = entityPattern.exec(source)?.[0];
      if (entity) {
        const value = decodeSourceEntity(entity);
        if (value !== entity) {
          decoded = value;
          rawLength = entity.length;
        }
      }
    }
    if (rawLength === undefined) continue;

    appendPlain(index);
    const from = sourceStart + index;
    const to = from + rawLength;
    text.push(decoded);
    spans.appendRun({ from, to, tokenId: `${from}:${to}` }, decoded.length);
    plainStart = index + rawLength;
    specialPattern.lastIndex = plainStart;
  }
  appendPlain(source.length);
  return { text: text.join(''), spans };
}

function mapMarkdownLiteral(markdown, lineStarts, node) {
  const literal = node.literal;
  const sourcepos = node.sourcepos;

  if (!literal || !Array.isArray(sourcepos?.[0]) || !Array.isArray(sourcepos?.[1])) {
    return null;
  }

  let sourceStart = markdownSourceOffset(lineStarts, sourcepos[0], markdown.length);
  let sourceEnd = Math.min(
    markdown.length,
    markdownSourceOffset(lineStarts, sourcepos[1], markdown.length) + 1
  );
  let source = markdown.slice(sourceStart, sourceEnd);
  let decoded = decodeMarkdownSourceSpans(source, sourceStart);

  if (decoded.text === literal) {
    return { text: literal, spans: decoded.spans };
  }

  const literalIndex = source.indexOf(literal);
  if (literalIndex >= 0 && source.lastIndexOf(literal) === literalIndex) {
    sourceStart += literalIndex;
    const spans = createFindSpanMap();
    spans.appendLinear({ from: sourceStart, to: sourceStart + 1 }, literal.length, { tokenMode: true });
    return { text: literal, spans };
  }

  // ToastMark can end an escaped text node at the backslash instead of the
  // escaped character. Scan a small, same-line suffix until the decoded raw
  // text exactly equals the AST literal.
  const lineEnd = markdown.indexOf('\n', sourceEnd);
  const expansionLimit = Math.min(
    lineEnd === -1 ? markdown.length : lineEnd,
    sourceEnd + Math.max(2, literal.length * 2)
  );

  while (sourceEnd < expansionLimit) {
    sourceEnd += 1;
    source = markdown.slice(sourceStart, sourceEnd);
    decoded = decodeMarkdownSourceSpans(source, sourceStart);

    if (decoded.text === literal) {
      return { text: literal, spans: decoded.spans };
    }

    if (decoded.text.length > literal.length) {
      break;
    }
  }

  return null;
}

export function buildMarkdownAstFindSnapshot(markdown, root) {
  const lineStarts = markdownLineStarts(markdown);
  const textParts = [];
  const spans = createFindSpanMap();
  const excludedContainers = new Set([
    'customBlock',
    'customInline',
    'frontMatter',
    'htmlBlock',
    'htmlInline',
    'image',
    'refDef'
  ]);
  const calloutPattern = /^\s*\[!([a-z][a-z0-9_-]*)\][+-]?\s*([^\n\r]*)/i;
  const anchorTypes = new Set([
    'blockQuote',
    'code',
    'codeBlock',
    'emph',
    'heading',
    'item',
    'link',
    'paragraph',
    'strike',
    'strong',
    'tableCell'
  ]);
  const displayBlockTypes = new Set([
    'codeBlock',
    'heading',
    'paragraph',
    'tableCell'
  ]);
  const processedBlockQuotes = new WeakSet();
  const skipNextCalloutBreak = new WeakSet();
  let previousSpan = null;
  let previousBlock = null;
  let leafSequence = 0;

  const findAncestor = (node, ancestors, types) => (
    types.has(node.type)
      ? node
      : [...ancestors].reverse().find((ancestor) => types.has(ancestor.type))
  );

  const appendBlockSeparator = (block, nextSpan) => {
    if (textParts.length && block !== previousBlock) {
      textParts.push('\n');
      spans.push({
        from: previousSpan?.to ?? nextSpan.from,
        to: nextSpan.from,
        separator: true,
        replaceable: false
      });
    }

    previousBlock = block;
  };

  const appendMappedNode = (node, ancestors) => {
    const mapped = mapMarkdownLiteral(markdown, lineStarts, node);

    if (!mapped?.text || mapped.spans.length !== mapped.text.length) {
      return;
    }

    let visibleText = mapped.text;
    let visibleSpans = mapped.spans;
    const blockQuote = [...ancestors].reverse().find((ancestor) => (
      ancestor.type === 'blockQuote'
    ));

    // Obsidian callouts hide only a marker at the very start of a blockquote.
    // Never apply this to later text leaves: an ordinary quote may contain a
    // literal "[!note]" on its second line.
    if (blockQuote && !processedBlockQuotes.has(blockQuote)) {
      processedBlockQuotes.add(blockQuote);
      const calloutMatch = visibleText.match(calloutPattern);
      const withoutCallout = calloutMatch
        ? visibleText.slice(calloutMatch[0].length).replace(/^\s+/, '')
        : visibleText;
      const removedLength = visibleText.length - withoutCallout.length;

      if (removedLength) {
        visibleText = withoutCallout;
        visibleSpans = visibleSpans.slice(removedLength);

        if (!visibleText) {
          skipNextCalloutBreak.add(blockQuote);
        }
      }
    }

    if (!visibleText) {
      return;
    }

    const block = findAncestor(node, ancestors, displayBlockTypes) || blockQuote || node;
    appendBlockSeparator(block, visibleSpans[0]);

    const anchorNode = node.type === 'code' || node.type === 'codeBlock'
      ? node
      : [...ancestors].reverse().find((ancestor) => anchorTypes.has(ancestor.type));
    const nodeId = anchorNode && Number.isFinite(Number(anchorNode.id))
      ? Number(anchorNode.id)
      : null;
    const leafId = `leaf-${leafSequence}`;
    leafSequence += 1;

    textParts.push(visibleText);
    copySpanRuns(spans, visibleSpans, 0, visibleSpans.length, {
      leafId,
      nodeId,
      separator: false,
      replaceable: true
    });
    previousSpan = visibleSpans[visibleSpans.length - 1];
  };

  const appendBreak = (node, ancestors) => {
    const blockQuote = [...ancestors].reverse().find((ancestor) => (
      ancestor.type === 'blockQuote'
    ));

    if (blockQuote && skipNextCalloutBreak.has(blockQuote)) {
      skipNextCalloutBreak.delete(blockQuote);
      return;
    }

    const sourcepos = node.sourcepos;
    let from = Array.isArray(sourcepos?.[0])
      ? markdownSourceOffset(lineStarts, sourcepos[0], markdown.length)
      : (previousSpan?.to ?? 0);
    let newline = markdown.indexOf('\n', Math.max(0, from - 1));

    if (newline < 0 || newline > from + 3) {
      newline = markdown.indexOf('\n', from);
    }

    if (newline < 0) {
      from = previousSpan?.to ?? from;
    } else {
      from = newline > 0 && markdown[newline - 1] === '\r' ? newline - 1 : newline;
    }

    const to = newline < 0 ? from : newline + 1;
    const block = findAncestor(node, ancestors, displayBlockTypes) || blockQuote || node;
    appendBlockSeparator(block, { from });
    textParts.push('\n');
    spans.push({
      from,
      to,
      leafId: `break-${leafSequence}`,
      nodeId: null,
      separator: false,
      replaceable: newline >= 0,
      tokenId: `${from}:${to}`
    });
    leafSequence += 1;
    previousSpan = spans[spans.length - 1];
  };

  const visit = (node, ancestors = []) => {
    if (!node || excludedContainers.has(node.type)) {
      return;
    }

    if (node.type === 'text' || node.type === 'code' || node.type === 'codeBlock') {
      appendMappedNode(node, ancestors);

      if (node.type === 'codeBlock') {
        return;
      }
    }

    if (node.type === 'softbreak' || node.type === 'linebreak') {
      appendBreak(node, ancestors);
      return;
    }

    let child = node.firstChild;
    const nextAncestors = [...ancestors, node];

    while (child) {
      visit(child, nextAncestors);
      child = child.next;
    }
  };

  visit(root);
  return { text: textParts.join(''), spans };
}

function groupSnapshotRuns(snapshot, invalidIds, requireReplaceable = false) {
  const groups = new Map();
  for (const run of spanRuns(snapshot.spans)) {
    const { span } = run;
    if (span.nodeId === null || span.nodeId === undefined || span.separator ||
      (requireReplaceable && span.replaceable === false)) continue;
    const nodeId = Number(span.nodeId);
    if (!Number.isFinite(nodeId) || invalidIds.has(nodeId)) continue;
    let group = groups.get(nodeId);
    if (!group) {
      group = { runs: [], textParts: [], leafIds: new Set(), length: 0 };
      groups.set(nodeId, group);
    }
    group.runs.push(run);
    group.textParts.push(snapshot.text.slice(run.start, run.end));
    group.leafIds.add(span.leafId);
    group.length += run.end - run.start;
  }
  return groups;
}

export function mapVisibleFindSnapshotToSource(
  visibleSnapshot,
  sourceSnapshot,
  { invalidNodeIds = [] } = {}
) {
  const invalidIds = new Set(invalidNodeIds.map((nodeId) => Number(nodeId)));
  const visibleGroups = groupSnapshotRuns(visibleSnapshot, invalidIds);
  const sourceGroups = groupSnapshotRuns(sourceSnapshot, invalidIds, true);
  const patches = [];

  sourceGroups.forEach((sourceGroup, nodeId) => {
    const visibleGroup = visibleGroups.get(nodeId);
    if (!visibleGroup?.length) return;

    const visibleText = visibleGroup.textParts.join('');
    const sourceText = sourceGroup.textParts.join('');
    let visibleOffset = visibleText === sourceText ? 0 : -1;

    // A transformed block (notably an Obsidian callout) can leave one safe
    // source leaf as a unique substring of its DOM owner. Anything more
    // ambiguous stays find-only.
    if (visibleOffset < 0 && sourceGroup.leafIds.size === 1 && sourceText) {
      const first = visibleText.indexOf(sourceText);
      if (first >= 0 && visibleText.indexOf(sourceText, first + 1) < 0) visibleOffset = first;
    }
    if (visibleOffset < 0 || visibleOffset + sourceGroup.length > visibleGroup.length) return;

    // Align the two run lists by logical character counts rather than building
    // per-character index arrays. Boundaries in one list may split the other;
    // indivisible entities retain the same token ID across any such split.
    let visibleRunIndex = 0;
    while (visibleOffset >= visibleGroup.runs[visibleRunIndex].end - visibleGroup.runs[visibleRunIndex].start) {
      const run = visibleGroup.runs[visibleRunIndex++];
      visibleOffset -= run.end - run.start;
    }
    for (const sourceRun of sourceGroup.runs) {
      let sourceIndex = sourceRun.start;
      while (sourceIndex < sourceRun.end) {
        const visibleRun = visibleGroup.runs[visibleRunIndex];
        const visibleIndex = visibleRun.start + visibleOffset;
        const length = Math.min(sourceRun.end - sourceIndex, visibleRun.end - visibleIndex);
        const sourceSpan = spanAt(sourceRun, sourceIndex);
        const visibleSpan = spanAt(visibleRun, visibleIndex);
        patches.push({
          start: visibleIndex,
          end: visibleIndex + length,
          linear: sourceRun.linear,
          tokenMode: sourceRun.tokenMode,
          span: {
            ...visibleSpan,
            from: sourceSpan.from,
            to: sourceSpan.to,
            leafId: sourceSpan.leafId,
            tokenId: sourceSpan.tokenId,
            replaceable: true
          }
        });
        sourceIndex += length;
        visibleOffset += length;
        if (visibleIndex + length === visibleRun.end) {
          visibleRunIndex += 1;
          visibleOffset = 0;
        }
      }
    }
  });

  // Every group maps at most one source to the same DOM run. Sort once so
  // untouched regions and mapped patches can be copied in a single forward pass.
  patches.sort((left, right) => left.start - right.start);
  const mappedSpans = createFindSpanMap();
  let offset = 0;
  for (const patch of patches) {
    copySpanRuns(mappedSpans, visibleSnapshot.spans, offset, patch.start, { replaceable: false });
    mappedSpans.appendRun(patch.span, patch.end - patch.start, patch);
    offset = patch.end;
  }
  copySpanRuns(mappedSpans, visibleSnapshot.spans, offset, visibleSnapshot.spans.length, { replaceable: false });
  return { text: visibleSnapshot.text, spans: mappedSpans };
}

export function findTextMatches(text, query, { caseSensitive = false } = {}) {
  const decodedQuery = decodeFindReplaceEscapes(query);

  if (!decodedQuery) {
    return [];
  }

  const flags = caseSensitive ? 'gu' : 'giu';
  const pattern = new RegExp(escapeRegExp(decodedQuery), flags);

  return Array.from(text.matchAll(pattern), (match) => ({
    from: match.index,
    to: match.index + match[0].length
  }));
}

export function findMatchIndex(matches, offset = 0, direction = 1) {
  if (!matches.length) return -1;
  const anchor = Math.max(0, Number(offset) || 0);
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const preceding = direction < 0 ? matches[middle].to <= anchor : matches[middle].from < anchor;
    if (preceding) low = middle + 1;
    else high = middle;
  }
  if (direction < 0) return low === 0 ? matches.length - 1 : low - 1;
  return low === matches.length ? 0 : low;
}

export function replaceAllText(text, matches, replacement) {
  if (!matches.length) {
    return text;
  }

  const decodedReplacement = decodeFindReplaceEscapes(replacement);
  const parts = [];
  let offset = 0;

  matches.forEach((match) => {
    parts.push(text.slice(offset, match.from), decodedReplacement);
    offset = match.to;
  });
  parts.push(text.slice(offset));

  return parts.join('');
}

export function offsetToMarkdownPosition(text, offset) {
  const target = Math.max(0, Math.min(Number(offset) || 0, text.length));
  let line = 1;
  let lineStart = 0;

  for (let index = 0; index < target; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }

  return [line, target - lineStart + 1];
}
