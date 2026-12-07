// F83 · A paste lands exactly at the caret, also right after a line break (edPos counted one position too few after a "\n").
// The paste is a real ClipboardEvent (it goes through the app's `paste` handler); keyboard.insertText goes through `input` instead and serves as the oracle.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openApp, makeDb, sampleProject, noteModel, noteDom } from './helpers.mjs';

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser.close(); });

const BASE = 'linea1\nlinea2\nlinea3';
const seed = (text) => { const p = sampleProject({ n: 1 }); p.versions[0].instructions = text; return makeDb({ projects: [p] }); };
const paste = (page, text) => page.evaluate((t) => {
  const dt = new DataTransfer(); dt.setData('text/plain', t);
  document.querySelector('.instruction').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, text);
const enters = async (page, n) => { for (let i = 0; i < n; i++) await page.keyboard.press('Enter'); };
const end = (n) => async (page) => { await page.keyboard.press('Control+End'); await enters(page, n); };
const line2 = (keys) => async (page) => { await page.keyboard.press('Control+Home'); await page.keyboard.press('ArrowDown'); for (const k of keys) await page.keyboard.press(k); };

// pre: moves the caret; pastes: texts pasted one after another; expected: note after pasting
const CASES = [
  ['al final tras 1 Intro', BASE, end(1), ['PEGADO'], 'linea1\nlinea2\nlinea3\nPEGADO'],
  ['al final tras 2 Intros', BASE, end(2), ['PEGADO'], 'linea1\nlinea2\nlinea3\n\nPEGADO'],
  ['al final tras 3 Intros', BASE, end(3), ['PEGADO'], 'linea1\nlinea2\nlinea3\n\n\nPEGADO'],
  ['al final sin Intro', BASE, end(0), ['PEGADO'], 'linea1\nlinea2\nlinea3PEGADO'],
  ['al inicio', BASE, async (p) => p.keyboard.press('Control+Home'), ['PEGADO'], 'PEGADOlinea1\nlinea2\nlinea3'],
  ['en mitad de una línea', BASE, line2(['ArrowRight', 'ArrowRight', 'ArrowRight']), ['PEGADO'], 'linea1\nlinPEGADOea2\nlinea3'],
  ['tras Intro en mitad de una línea', BASE, line2(['ArrowRight', 'ArrowRight', 'ArrowRight', 'Enter']), ['PEGADO'], 'linea1\nlin\nPEGADOea2\nlinea3'],
  ['en una línea vacía intermedia', 'a\n\nb', line2([]), ['PEGADO'], 'a\nPEGADO\nb'],
  ['reemplazando una selección', BASE, line2(['Home', 'Shift+End']), ['PEGADO'], 'linea1\nPEGADO\nlinea3'],
  ['reemplazando todo con Ctrl+A', BASE, async (p) => p.keyboard.press('Control+A'), ['PEGADO'], 'PEGADO'],
  ['texto multilínea con \\n final', BASE, end(1), ['x\ny\n'], 'linea1\nlinea2\nlinea3\nx\ny\n'],
  ['dos pegados seguidos', BASE, end(1), ['A', 'B'], 'linea1\nlinea2\nlinea3\nAB'],
];

for (const [name, text, pre, pastes, expected] of CASES) {
  test(`T83.1 pegar ${name}`, async () => {
    const { page, ctx } = await openApp(browser, { seed: seed(text) });
    await page.locator('.instruction').first().click();
    await pre(page);
    for (const t of pastes) await paste(page, t);
    assert.equal((await noteModel(page)).text, expected);
    assert.equal(await noteDom(page), expected, 'el DOM no coincide con el modelo');
    const caret = await page.evaluate(() => edGetSel(document.querySelector('.instruction')));
    const at = expected.lastIndexOf(pastes.at(-1)) + pastes.at(-1).length;
    assert.deepEqual(caret, { a: at, b: at }, 'el cursor debe quedar tras lo pegado');
    await ctx.close();
  });
}

test('T83.2 el pegado coincide con insertar texto escrito en la misma posición', async () => {
  for (const [name, text, pre, pastes] of CASES) {
    const out = [];
    for (const mode of ['paste', 'type']) {
      const { page, ctx } = await openApp(browser, { seed: seed(text) });
      await page.locator('.instruction').first().click();
      await pre(page);
      for (const t of pastes) await (mode === 'paste' ? paste(page, t) : page.keyboard.insertText(t));
      out.push((await noteModel(page)).text);
      await ctx.close();
    }
    assert.equal(out[0], out[1], `${name}: pegar ≠ insertText`);
  }
});

test('T83.3 la posición del cursor tras un salto de línea es exacta (barra de formato)', async () => {
  const { page, ctx } = await openApp(browser, { seed: seed(BASE) });
  await page.locator('.instruction').first().click();
  await end(1)(page);
  assert.deepEqual(await page.evaluate(() => edGetSel(document.querySelector('.instruction'))), { a: 21, b: 21 });
  await page.keyboard.press('Control+B');
  await page.keyboard.type('negrita');
  const m = await noteModel(page);
  assert.equal(m.text, 'linea1\nlinea2\nlinea3\nnegrita');
  assert.ok(m.marks.some((k) => k.b && k.from === 21 && k.to === 28), `negrita mal situada: ${JSON.stringify(m.marks)}`);
  await ctx.close();
});
