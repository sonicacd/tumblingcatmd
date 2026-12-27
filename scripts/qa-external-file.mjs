import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from '../work/qa/node_modules/playwright/index.mjs';
const server = await createServer({ server: {host:'127.0.0.1',port:1438,strictPort:true,hmr:false},clearScreen:false });
await server.listen();
const browser = await chromium.launch({ ...(process.env.ROLLCAT_QA_CHROMIUM ? { executablePath:process.env.ROLLCAT_QA_CHROMIUM } : {channel:'msedge'}), headless:true });
try {
 const page = await browser.newPage({ viewport:{width:1280,height:900} });
 const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',d=>d.accept());
 await page.addInitScript(() => {
  localStorage.setItem('rollcat-md.hide-startup-help', 'true');
  const files = { 'shared.md': { text:'# First\n\nOriginal text.', version:100 }, 'copy.md':{text:'',version:200} };
  window.externalQA = { files, change(name,text){files[name]={text,version:files[name].version+1};}, writes:[] };
  const handle = name => ({ kind:'file', name, async getFile(){ const f=files[name]; if(!f)throw new Error('missing'); return new File([f.text],name,{lastModified:f.version}); },
    async isSameEntry(other){return other.name===name;}, async queryPermission(){return 'granted';},
    async createWritable(){ let value; return { async write(data){value=await new Blob([data]).text();},async abort(){},async close(){ window.externalQA.change(name,value); window.externalQA.writes.push(name); } }; } });
  window.showOpenFilePicker = async()=>[handle('shared.md')]; window.showSaveFilePicker = async()=>handle('copy.md');
 });
 await page.goto('http://127.0.0.1:1438/');
 await page.locator('.toastui-editor-ww-container .ProseMirror').waitFor();
 await page.locator('#openButton').click(); await page.waitForFunction(()=>document.title.includes('shared.md'));
 await page.locator('#readerMode').click(); await page.locator('#viewer').getByText('Original text.').waitFor();
 await page.evaluate(()=>window.externalQA.change('shared.md','# First\n\nExternal clean refresh.'));
 await page.locator('#viewer').getByText('External clean refresh.').waitFor({timeout:9000});
 assert.equal(await page.locator('#readerMode').getAttribute('aria-pressed'),'true');
 assert.equal(await page.locator('#externalFileNotice').isVisible(),false);
 console.log('PASS clean reload retains reader mode');
 await page.locator('#wysiwygMode').click(); const edit=page.locator('.toastui-editor-ww-container .ProseMirror');
 await edit.click(); await page.keyboard.press('End'); await page.keyboard.type(' OWN DRAFT');
 await page.waitForFunction(()=>document.title.includes('*'));
 await page.evaluate(()=>window.externalQA.change('shared.md','# First\n\nNew external text.'));
 await page.locator('#externalFileNotice').waitFor({timeout:9000});
 assert.ok((await edit.innerText()).includes('OWN DRAFT'));
 await page.locator('#externalFileCompare').click(); await page.locator('#externalCompareDialog[open]').waitFor();
 assert.ok((await page.locator('#externalCompareLocal').innerText()).includes('OWN DRAFT'));
 assert.ok((await page.locator('#externalCompareDisk').innerText()).includes('New external text'));
 await page.locator('#externalCompareDone').click();
 await page.keyboard.press('Control+s'); await page.waitForTimeout(350);
 assert.equal(await page.evaluate(()=>window.externalQA.writes.length),0);
 assert.ok((await page.evaluate(()=>window.externalQA.files['shared.md'].text)).includes('New external text'));
 console.log('PASS dirty conflict shows comparison and refuses overwrite');
 await page.locator('#externalFileSaveCopy').click(); await page.waitForFunction(()=>document.title.includes('copy.md'));
 assert.ok((await page.evaluate(()=>window.externalQA.files['copy.md'].text)).includes('OWN DRAFT'));
 assert.equal(await page.locator('#externalFileNotice').isVisible(),false);
 console.log('PASS save copy preserves both versions');
 await page.evaluate(()=>window.externalQA.change('copy.md','# Next\n\nLater change.'));
 await edit.getByText('Later change.').waitFor({timeout:9000});
 assert.equal(await page.locator('#externalFileNotice').isVisible(),false);
 assert.deepEqual(errors,[]); console.log('PASS no page errors and saved-copy watcher works');
} finally { await browser.close(); await server.close(); }
