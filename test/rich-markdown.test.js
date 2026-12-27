import test from 'node:test';
import assert from 'node:assert/strict';
import katex from 'katex';
import { createMermaid } from 'mermaid';
import { scanMath, MAX_DIAGRAM_LENGTH, MAX_FORMULA_LENGTH, validDiagramSource, renderMathFormula } from '../src/rich-markdown.js';

test('recognizes Markdown inline and display math while preserving exact TeX', () => {
  const source = String.raw`$x_i + y$ and \(\frac{a}{b}\), $$E=mc^2$$

\[
\int_0^1 x\,dx
\]`;
  const matches = scanMath(source);
  assert.deepEqual(matches.map(({ formula, display }) => [formula, display]), [
    ['x_i + y', false], [String.raw`\frac{a}{b}`, false], ['E=mc^2', true], [String.raw`\int_0^1 x\,dx`, true]
  ]);
  for (const { from, to, raw } of matches) assert.equal(source.slice(from, to), raw);
});

test('leaves escaped dollars, prices, code spans, incomplete expressions and oversized math alone', () => {
  const source = '\\$escaped; $10 and $20; `x=$y$`; `` ` $z$ ``; $a\nb$; ';
  assert.deepEqual(scanMath(source), []);
  assert.deepEqual(scanMath(`$${'x'.repeat(MAX_FORMULA_LENGTH + 1)}$`), []);
  assert.equal(scanMath('$x$ $y$ $z$', 2).length, 2);
});

test('keeps KaTeX rendering untrusted and isolated across formulas', () => {
  let passed;
  const match = { formula: String.raw`\frac{x}{2}`, display: true };
  renderMathFormula({ render(formula, element, options) { passed = { formula, element, options }; } }, match, {});
  assert.equal(passed.formula, match.formula);
  assert.equal(passed.options.trust, false);
  assert.equal(passed.options.throwOnError, true);
  assert.equal(passed.options.globalGroup, false);
  assert.ok(passed.options.maxExpand <= 500);
  assert.match(katex.renderToString(match.formula, passed.options), /katex-display/);
  const unsafe = String.raw`\href{https://evil.example}{x}`;
  const output = katex.renderToString(unsafe, passed.options);
  assert.doesNotMatch(output, /<a\b|href\s*=|https:\/\/evil\.example.*src=/i);
});

test('limits diagram inputs and rejects configuration overrides', async () => {
  const source = 'flowchart LR\nA-->B';
  assert.equal(validDiagramSource(source), true);
  assert.equal(validDiagramSource('%%{init: {"securityLevel":"loose"}}%%\n' + source), false);
  assert.equal(validDiagramSource('---\nconfig:\n  securityLevel: loose\n---\n' + source), false);
  assert.equal(validDiagramSource('x'.repeat(MAX_DIAGRAM_LENGTH + 1)), false);
  const mermaid = createMermaid();
  mermaid.initialize({ startOnLoad: false, securityLevel: 'stricter', imageLabels: false, htmlLabels: false, maxTextSize: MAX_DIAGRAM_LENGTH, maxEdges: 200 });
  const { svg } = await mermaid.render('qa-diagram', source);
  assert.match(svg, /^<svg/);
  assert.match(svg, />A</);
  assert.match(svg, />B</);
});
