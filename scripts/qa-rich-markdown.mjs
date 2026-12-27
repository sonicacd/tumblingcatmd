import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { chromium } from '../work/qa/node_modules/playwright/index.mjs';

const fixture = String.raw`# Research notes

Inline $x_i + y$, $\frac{A}{B}$, $\{x\}$ and $a*b*c$; \(z^2\).

$$
\int_0^1 x\,dx=\frac 1 2
$$

$$E=mc^2$$

\[u^2+v^2\]

~~~mermaid
flowchart LR
A[Start] --> B[Finish]
~~~

~~~mermaid
not_a_diagram
~~~

Invalid $\notACommand$ stays raw. Price is $10 and $20.

Escaped \$literal and code visible: ` + '`$code$`.' + '\n\nEnd marker.\n';
const server = await createServer({server:{host:'127.0.0.1',port:1442,strictPort:true,hmr:false},clearScreen:false});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({headless:true,...(process.env.ROLLCAT_QA_CHROMIUM ? {executablePath:process.env.ROLLCAT_QA_CHROMIUM} : {channel:'msedge'})});
  const page = await browser.newPage({viewport:{width:1280,height:900},acceptDownloads:true});
  const errors=[]; page.on('pageerror', (error) => errors.push(error.message));
  const alerts=[]; page.on('dialog', async dialog => {alerts.push(dialog.message()); await dialog.dismiss();});
  const external=[]; page.on('request', request => {if (!request.url().startsWith('http://127.0.0.1:1442/') && !request.url().startsWith('data:')) external.push(request.url());});
  await page.addInitScript(({fixture})=>{
    localStorage.setItem('rollcat-md.hide-startup-help','true');
    window.richQA={source:fixture,saves:0};
    const handle={kind:'file',name:'rich.md',async getFile(){return new File([window.richQA.source],'rich.md',{lastModified:1000+window.richQA.saves});},async queryPermission(){return 'granted';},async isSameEntry(other){return other.name==='rich.md';},async createWritable(){let value;return{async write(data){value=await new Blob([data]).text();},async close(){window.richQA.source=value;window.richQA.saves++;},async abort(){}};}};
    window.showOpenFilePicker=async()=>[handle];
  }, {fixture});
  await page.goto('http://127.0.0.1:1442/');
  await page.locator('.toastui-editor-ww-container .ProseMirror').waitFor();
  await page.locator('#openButton').click();
  await page.waitForFunction(()=>document.title.includes('rich.md'));
  assert.equal(await page.locator('#markdownMode').getAttribute('aria-pressed'),'true');
  await page.keyboard.press('Control+1');
  assert.equal(await page.locator('#markdownMode').getAttribute('aria-pressed'),'true');
  await page.locator('#readerMode').click();
  await page.locator('#viewer .rich-diagram.rich-ready img').waitFor({timeout:45000});
  await page.waitForFunction(()=>document.querySelectorAll('#viewer .rich-math.rich-ready,#viewer .rich-math.rich-error').length>=9,{},{timeout:10000}).catch(()=>{});
  assert.equal(await page.locator('#viewer .rich-math.rich-ready').count(),8,JSON.stringify(await page.locator('#viewer .rich-math').evaluateAll(nodes=>nodes.map(n=>({type:n.className,title:n.title,src:n.querySelector('.rich-source')?.textContent})))));
  assert.equal(await page.locator('#viewer .rich-error').count(),2);
  assert.equal(await page.locator('#viewer .rich-diagram.rich-ready').count(),1);
  assert.equal(await page.locator('#viewer .rich-diagram.rich-error pre').isVisible(),true);
  assert.match(await page.locator('#viewer .rich-math.rich-error').innerText(),/notACommand/);
  assert.equal(await page.locator('#viewer .rich-math.rich-ready .katex').count(),8);
  assert.match(await page.locator('#viewer').innerText(),/Price is \$10 and \$20/);
  const img=page.locator('#viewer .rich-diagram.rich-ready img');
  assert.match(await img.getAttribute('src'),/^data:image\/svg\+xml/);
  assert.ok(await img.evaluate(i=>i.complete && i.naturalWidth>0));
  await page.locator('#viewer .rich-diagram.rich-ready .rich-source-toggle').click();
  assert.ok(await page.locator('#viewer .rich-diagram.rich-ready pre').isVisible());
  await page.locator('#viewer .rich-diagram.rich-ready .rich-source-toggle').click();
  assert.equal(await page.locator('#viewer .rich-diagram.rich-ready pre').isVisible(),false);
  console.log('PASS Reader: 8 valid KaTeX formulas and Mermaid SVG image; invalid, price, escaped and code remain raw.');
  await page.locator('#findButton').click();
  assert.ok(await page.locator('#viewer .rich-math.rich-ready .rich-source').first().isVisible());
  await page.locator('#findInput').fill('x_i');
  await page.waitForFunction(()=>document.getElementById('findMatchCount').textContent.trim()==='1 / 1');
  await page.locator('#closeFindButton').click();
  assert.equal(await page.locator('#viewer .rich-math.rich-ready .rich-source').first().isVisible(),false);
  await page.locator('#saveButton').click();
  await page.waitForFunction(()=>window.richQA.saves===1);
  assert.equal(await page.evaluate(()=>window.richQA.source),fixture);
  console.log('PASS Find reveals source exactly once and unchanged save preserves exact Markdown.');
  await page.locator('#moreMenu summary').click();
  await page.locator('#exportImageButton').click();
  const downloadPromise=page.waitForEvent('download',{timeout:65000});
  await page.locator('#startImageExportButton').click();
  const result=await downloadPromise;
  const bytes=await readFile(await result.path());
  assert.match(result.suggestedFilename(),/\.png$/);
  assert.deepEqual([...bytes.subarray(0,8)],[137,80,78,71,13,10,26,10]);
  assert.ok(bytes.length>10000);
  assert.deepEqual(external,[]);
  assert.deepEqual(errors,[]); assert.deepEqual(alerts,[]);
  console.log(`PASS PNG export (${bytes.length} bytes); no external requests, page errors or alerts.`);
} finally {
  await browser?.close();
  await server.close();
}
