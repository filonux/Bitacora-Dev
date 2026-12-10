// F84 · Agent bridge (postMessage with the page that opened Dev Log): the assistant (`askAI`) has its own permission, apart from the data one.
// The opener is a local file, as LinuxMint Scripter is. It must never be a Dev Log tab: a second tab makes the bridge refuse writes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launch, openApp, makeDb, sampleProject, stored, APP_URL } from './helpers.mjs';
import { pedir, confirmar } from './helpers-asistente.mjs';

let browser, dir;
before(async () => {
  browser = await launch();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  fs.writeFileSync(path.join(dir, 'opener.html'), '<!doctype html><meta charset="utf-8"><title>opener</title>');
});
after(async () => { await browser.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const OPS = ['state', 'listProjects', 'getProject', 'listVersions', 'getVersion', 'getText', 'listPending', 'selectVersion', 'createProject', 'addVersion', 'setText', 'addPending', 'setPending', 'editPending', 'askAI'];
const TXT = {
  es: { data: 'Permiso para un agente', ai: 'Permiso para preguntar al asistente', aiBody: /hacer preguntas y peticiones al asistente/, aiProvider: /cambia el proveedor o el modelo de IA/, provider: /cambiar el proveedor o el modelo de IA/, generic: /Pide confirmación/ },
  en: { data: 'Agent permission', ai: 'Permission to ask the assistant', aiBody: /put questions and requests to the assistant/, aiProvider: /changes the AI provider or model/, provider: /change the AI provider or model/, generic: /Needs confirmation/ },
};

/** Dev Log opened by a local page, as an agent does it. `call(op, args)` runs in the opener and returns the bridge's answer. */
async function openBridge(opts = {}) {
  const { ctx, page, aiRequests } = await openApp(browser, { open: false, ...opts });
  await page.close();
  const opener = await ctx.newPage();
  await opener.goto(pathToFileURL(path.join(dir, 'opener.html')).href);
  await opener.evaluate(() => {
    window.__id = 0;
    window.__call = (op, args = {}) => new Promise((resolve) => {
      const id = ++window.__id;
      const on = (e) => { if (e.data?.type === 'bitacora-api-result' && e.data.id === id) { removeEventListener('message', on); resolve(e.data.result); } };
      addEventListener('message', on);
      window.__w.postMessage({ type: 'bitacora-api', v: 1, id, op, args }, '*');
    });
  });
  const [app] = await Promise.all([ctx.waitForEvent('page'), opener.evaluate((u) => { window.__w = window.open(u); }, APP_URL + '#agent-bridge')]);
  const errors = [];
  app.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  app.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
  await app.waitForFunction(() => document.readyState === 'complete' && typeof AgentBridge !== 'undefined');
  const call = (op, args) => opener.evaluate(([o, a]) => window.__call(o, a), [op, args]);
  return { ctx, opener, app, errors, aiRequests, call };
}

/** Title of the dialog Dev Log shows, or null when none opens within `ms`. */
const dialog = (app, ms = 3000) => app.waitForSelector('#modalLayer.open .modal-box', { timeout: ms })
  .then(() => app.locator('#modalLayer .modal-head h3').innerText()).catch(() => null);
const dialogBody = (app) => app.locator('#modalLayer .modal-box p').innerText();
const open = (app) => app.locator('#modalLayer.open').count();
const allow = (app) => app.click('#modalLayer.open [data-modal-action="1"]');
const cancel = (app) => app.click('#modalLayer.open [data-modal-action="0"]');
const AI = async () => 'Listo.';
// The popup has no active project (open: false), so askAI needs projectId, as it does for an agent.
const ask = (text) => ({ text, projectId: 'p1' });
/** `p`, or 'sin respuesta' if it does not settle within `ms`: a hung bridge fails its assertion instead of the whole file. */
const within = (p, ms = 3000) => Promise.race([p, new Promise((res) => setTimeout(() => res('sin respuesta'), ms))]);

test('T84.1 hello no pide permiso y anuncia las 15 operaciones, askAI incluida', async () => {
  const { ctx, app, call, errors } = await openBridge();
  const r = await call('hello');
  assert.equal(r.ok, true);
  assert.equal(r.data.bridge, 1);
  assert.deepEqual(r.data.operations, OPS);
  assert.equal(await open(app), 0, 'hello no abre ningún diálogo');
  assert.deepEqual(errors, []);
  await ctx.close();
});

for (const lang of ['es', 'en']) {
  test(`T84.2 el permiso de datos y el del asistente son diálogos distintos y cada uno se pide una vez (${lang})`, async () => {
    const T = TXT[lang];
    const { ctx, app, call, aiRequests, errors } = await openBridge({ lang, ai: AI });
    let p = call('listProjects');
    assert.equal(await dialog(app), T.data);
    await allow(app);
    assert.equal((await p).ok, true);
    assert.equal((await call('state')).ok, true);
    assert.equal(await open(app), 0, 'el permiso de datos no se vuelve a pedir');

    p = call('askAI', ask('hola'));
    assert.equal(await dialog(app), T.ai, 'el asistente tiene su propio diálogo');
    assert.match(await dialogBody(app), T.aiBody);
    assert.equal(aiRequests.length, 0, 'sin permiso no hay petición al modelo');
    await allow(app);
    const r = await p;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.reply, 'Listo.');
    assert.equal(aiRequests.length, 1);

    assert.equal((await call('askAI', ask('otra'))).ok, true);
    assert.equal(aiRequests.length, 2);
    assert.equal(await open(app), 0, 'el permiso del asistente tampoco se vuelve a pedir');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test('T84.3 rechazar el asistente da BRIDGE_AI_DENIED, deja intactos los datos y un nuevo hello vuelve a preguntar', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  let p = call('listProjects');
  await dialog(app); await allow(app); await p;

  p = call('askAI', ask('hola'));
  assert.equal(await dialog(app), TXT.es.ai);
  await cancel(app);
  let r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BRIDGE_AI_DENIED');

  r = await call('askAI', ask('otra'));
  assert.equal(r.error.code, 'BRIDGE_AI_DENIED', 'la negativa dura hasta el siguiente hello');
  assert.equal(await open(app), 0, 'no vuelve a preguntar');
  assert.equal((await call('listProjects')).ok, true, 'los datos siguen permitidos');

  await call('hello');
  p = call('askAI', ask('de nuevo'));
  assert.equal(await dialog(app), TXT.es.ai, 'tras hello vuelve a preguntar');
  await allow(app);
  assert.equal((await p).ok, true);
  assert.equal(aiRequests.length, 1, 'solo la petición permitida llegó al modelo');
  await ctx.close();
});

test('T84.4 rechazar los datos da BRIDGE_DENIED (no BRIDGE_AI_DENIED) y no vuelve a preguntar', async () => {
  const { ctx, app, call } = await openBridge();
  const p = call('listProjects');
  assert.equal(await dialog(app), TXT.es.data);
  await cancel(app);
  assert.equal((await p).error.code, 'BRIDGE_DENIED');
  assert.equal((await call('getProject', { id: 'p1' })).error.code, 'BRIDGE_DENIED');
  assert.equal(await open(app), 0);
  await ctx.close();
});

test('T84.5 datos y asistente pedidos a la vez: el «Permitir» de los datos no concede el asistente', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  const both = Promise.all([call('listProjects'), call('askAI', ask('hola'))]);
  assert.equal(await dialog(app), TXT.es.data);
  await allow(app);
  assert.equal(await dialog(app), TXT.es.ai, 'el asistente debe pedir su propio permiso');
  assert.equal(aiRequests.length, 0, 'el modelo no se usa sin el permiso del asistente');
  await cancel(app);
  const [data, ai] = await both;
  assert.equal(data.ok, true);
  assert.equal(ai.error?.code, 'BRIDGE_AI_DENIED');
  assert.equal(aiRequests.length, 0);
  await ctx.close();
});

test('T84.6 asistente y datos a la vez: rechazar el primer diálogo no arrastra al segundo', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  const both = Promise.all([call('askAI', ask('hola')), call('listProjects')]);
  assert.equal(await dialog(app), TXT.es.ai);
  await cancel(app);
  assert.equal(await dialog(app), TXT.es.data, 'los datos se preguntan aparte');
  await allow(app);
  const [ai, data] = await both;
  assert.equal(ai.error?.code, 'BRIDGE_AI_DENIED');
  assert.equal(data.ok, true);
  assert.equal(aiRequests.length, 0);
  await ctx.close();
});

test('T84.7 datos y asistente a la vez y permitidos los dos: un diálogo tras otro y ambas respuestas llegan', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  const both = Promise.all([call('listProjects'), call('askAI', ask('hola'))]);
  assert.equal(await dialog(app), TXT.es.data);
  await allow(app);
  assert.equal(await dialog(app), TXT.es.ai);
  assert.equal(aiRequests.length, 0, 'el modelo espera al segundo permiso');
  await allow(app);
  const [data, ai] = await both;
  assert.equal(data.ok, true);
  assert.equal(ai.ok, true, JSON.stringify(ai));
  assert.equal(aiRequests.length, 1);
  assert.equal(await open(app), 0);
  await ctx.close();
});

test('T84.8 askAI con otra pestaña de Bitácora Dev abierta da BRIDGE_OTHER_TAB sin llamar al modelo; las lecturas siguen', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  let p = call('listProjects');
  await dialog(app); await allow(app); await p;
  p = call('askAI', ask('hola'));
  await dialog(app); await allow(app);
  assert.equal((await p).ok, true);
  assert.equal(aiRequests.length, 1);

  const other = await ctx.newPage();
  await other.goto(APP_URL);
  await other.waitForFunction(() => document.readyState === 'complete' && typeof AgentBridge !== 'undefined');
  assert.equal((await call('askAI', ask('otra'))).error?.code, 'BRIDGE_OTHER_TAB');
  assert.equal(aiRequests.length, 1, 'el modelo no se usa mientras hay otra pestaña');
  assert.equal((await call('listProjects')).ok, true);

  await other.close();
  assert.equal((await call('askAI', ask('otra'))).ok, true);
  assert.equal(aiRequests.length, 2);
  await ctx.close();
});

test('T84.9 solo responde a la lista cerrada: lo demás da BRIDGE_OP_NOT_ALLOWED sin pedir permiso', async () => {
  const { ctx, app, call } = await openBridge();
  for (const op of ['deleteProject', 'describe', 'sendAI', 'rewriteText', 'constructor', '__proto__', 'toString']) {
    const r = await call(op, {});
    assert.equal(r.error?.code, 'BRIDGE_OP_NOT_ALLOWED', op);
  }
  assert.equal(await open(app), 0);
  await ctx.close();
});

test('T84.10 askAI sin modelo de IA configurado responde ai-not-configured tras el permiso', async () => {
  const { ctx, app, call } = await openBridge();
  const p = call('askAI', ask('hola'));
  assert.equal(await dialog(app), TXT.es.ai);
  await allow(app);
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ai-not-configured');
  await ctx.close();
});

test('T84.11 sin el hash #agent-bridge el puente no responde ni pregunta', async () => {
  const { ctx, opener, app, call } = await openBridge();
  await app.evaluate(() => { location.hash = ''; });
  const r = await Promise.race([call('listProjects'), new Promise((res) => setTimeout(() => res('silencio'), 700))]);
  assert.equal(r, 'silencio');
  assert.equal(await open(app), 0);
  await ctx.close();
});

test('T84.12 askAI por el puente: lo que borra espera a que la persona confirme en la pestaña de Bitácora Dev', async () => {
  const seed = makeDb({ projects: [sampleProject({ id: 'p1', name: 'Alfa', n: 2 }), sampleProject({ id: 'p2', name: 'Gamma', n: 1 })] });
  const { ctx, app, call } = await openBridge({ seed, ai: async () => 'Entendido. [[ACCION: borrar-proyecto proyecto=Gamma]]' });
  let p = call('listProjects');
  await dialog(app); await allow(app); await p;
  p = call('askAI', ask('borra Gamma'));
  await dialog(app); await allow(app);
  assert.equal((await p).ok, true);

  const names = () => app.evaluate(() => db.projects.map((x) => x.name));
  assert.ok((await names()).includes('Gamma'), 'el agente no borra nada por su cuenta');
  const meta = await app.evaluate(() => getProject().chat.filter((m) => m.kind === 'action').at(-1).meta);
  assert.deepEqual([meta.state, meta.perm], ['ask', 'confirm']);

  await app.click('.msg.action .btn[data-act="go"]');
  await app.waitForFunction(() => !db.projects.some((x) => x.name === 'Gamma'));
  assert.deepEqual(await names(), ['Alfa']);
  await ctx.close();
});

test('T84.13 dos peticiones a la vez del mismo permiso comparten un solo diálogo y reciben la misma respuesta', async () => {
  const { ctx, app, call } = await openBridge();
  const first = call('listProjects'), second = call('state');
  assert.equal(await dialog(app), TXT.es.data);
  await allow(app);
  const got = await within(Promise.all([first, second]));
  assert.notEqual(got, 'sin respuesta', 'la segunda petición espera el mismo diálogo en vez de abrir otro');
  assert.deepEqual(got.map((r) => r.ok), [true, true]);
  assert.equal(await open(app), 0, 'no queda un segundo diálogo idéntico');
  await ctx.close();
});

test('T84.14 si un diálogo no llega a abrirse, la petición recibe la negativa y el siguiente permiso se pide con normalidad', async () => {
  const { ctx, app, call, errors } = await openBridge();
  await app.evaluate(() => { const real = window.openModal; window.openModal = () => { window.openModal = real; throw new Error('sin diálogo'); }; });
  const r = await within(call('listProjects'));
  assert.equal(r.error?.code, 'BRIDGE_DENIED', 'sin diálogo no se concede nada');
  const p = call('listProjects');
  assert.equal(await dialog(app), TXT.es.data, 'la cola no queda bloqueada: el siguiente intento vuelve a preguntar');
  await allow(app);
  assert.equal((await within(p)).ok, true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('T84.15 cerrar el diálogo con Escape cuenta como rechazo y la petición no se queda esperando', async () => {
  const { ctx, app, call } = await openBridge({ ai: AI });
  const p = call('askAI', ask('hola'));
  assert.equal(await dialog(app), TXT.es.ai);
  await app.keyboard.press('Escape');
  assert.equal((await within(p)).error?.code, 'BRIDGE_AI_DENIED');
  assert.equal(await open(app), 0);
  await ctx.close();
});

// Changing the AI provider or model decides where the history goes (a cloud provider leaves the browser): asked when an agent requests it, not when the person does.
const SWITCH = 'Hecho. [[ACTION: ai-provider provider=openai model=gpt-prueba]]';
/** The last action card of the open project (the popup selects it through askAI's projectId). */
const lastCard = (app) => app.evaluate(() => getProject().chat.filter((m) => m.kind === 'action').at(-1).meta);

for (const lang of ['es', 'en']) {
  test(`T84.16 askAI por el puente: cambiar de proveedor o de modelo espera a que la persona confirme y «Confirmar» lo aplica (${lang})`, async () => {
    const T = TXT[lang];
    const { ctx, app, call, errors } = await openBridge({ lang, ai: async () => SWITCH });
    let p = call('listProjects');
    await dialog(app); await allow(app); await p;
    p = call('askAI', ask('cambia al modelo de OpenAI'));
    await dialog(app);
    assert.match(await dialogBody(app), T.aiProvider, 'el permiso del asistente avisa de que el cambio de proveedor se pregunta');
    await allow(app);
    assert.equal((await within(p)).ok, true);

    assert.equal(await app.evaluate(() => db.settings.activeProvider), 'ollama', 'el agente no cambia de proveedor por su cuenta');
    const meta = await lastCard(app);
    assert.deepEqual([meta.state, meta.perm], ['ask', 'confirm']);
    assert.match(await app.locator('.msg.action .act-res').last().innerText(), T.provider);
    assert.equal(await app.evaluate(() => fromBridge), 0, 'terminada la petición, lo que escriba la persona ya no se marca como del puente');

    const done = await confirmar(app);
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(await app.evaluate(() => db.settings.activeProvider), 'openai');
    assert.equal(await app.evaluate(() => getActiveProvider().model), 'gpt-prueba');
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test('T84.17 la misma orden escrita por la persona en el chat se aplica sin pedir confirmación: solo la que llega por el puente la pide', async () => {
  const { ctx, page, errors } = await openApp(browser, { ai: async () => SWITCH });
  const m = await pedir(page, 'cambia al modelo de OpenAI');
  assert.deepEqual([m.state, m.perm], ['ok', 'auto']);
  assert.equal(await page.evaluate(() => db.settings.activeProvider), 'openai');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('T84.18 una lectura que termina mientras askAI espera al modelo no le quita la confirmación del cambio de proveedor', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const { ctx, app, call } = await openBridge({ ai: async () => { await gate; return SWITCH; } });
  let p = call('listProjects');
  await dialog(app); await allow(app); await p;
  const slow = call('askAI', ask('cambia a OpenAI'));
  await dialog(app); await allow(app);
  await app.waitForFunction(() => aiBusy);
  assert.equal((await within(call('state'))).ok, true, 'la lectura termina mientras el modelo sigue pensando');
  release();
  assert.equal((await within(slow, 5000)).ok, true);
  const meta = await lastCard(app);
  assert.deepEqual([meta.state, meta.perm], ['ask', 'confirm']);
  assert.equal(await app.evaluate(() => db.settings.activeProvider), 'ollama');
  assert.equal(await app.evaluate(() => fromBridge), 0);
  await ctx.close();
});

for (const lang of ['es', 'en']) {
  test(`T84.19 quitar la IA por el puente sigue pidiendo confirmación, con el texto genérico (${lang})`, async () => {
    const { ctx, app, call, aiRequests } = await openBridge({ lang, ai: async () => 'Hecho. [[ACTION: ai-provider provider=none]]' });
    let p = call('listProjects');
    await dialog(app); await allow(app); await p;
    p = call('askAI', ask('hazlo'));
    await dialog(app); await allow(app);
    assert.equal((await within(p)).ok, true);
    assert.equal(aiRequests.length, 1, 'la orden salió del modelo');
    const meta = await lastCard(app);
    assert.deepEqual([meta.state, meta.perm], ['ask', 'confirm']);
    assert.match(await app.locator('.msg.action .act-res').last().innerText(), TXT[lang].generic);
    assert.equal(await app.evaluate(() => db.settings.activeProvider), 'ollama');
    const done = await confirmar(app);
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(await app.evaluate(() => db.settings.activeProvider), 'none');
    await ctx.close();
  });
}

test('T84.20 askAI con una orden que el programa resuelve en local («quita la IA») no da ai-error: se atiende y la confirmación espera', async () => {
  const { ctx, app, call, aiRequests } = await openBridge({ ai: AI });
  let p = call('listProjects');
  await dialog(app); await allow(app); await p;
  p = call('askAI', ask('quita la IA'));
  await dialog(app); await allow(app);
  const r = await within(p);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.reply, '', 'sin modelo no hay respuesta de texto');
  assert.equal(aiRequests.length, 0, 'la orden se resolvió sin llamar al modelo');
  const meta = await lastCard(app);
  assert.deepEqual([meta.state, meta.perm], ['ask', 'confirm']);
  assert.equal(await app.evaluate(() => db.settings.activeProvider), 'ollama', 'nada cambia hasta que la persona confirme');
  assert.equal((await confirmar(app)).state, 'ok');
  assert.equal(await app.evaluate(() => db.settings.activeProvider), 'none');
  await ctx.close();
});

/** True when `sel` has a box that lies inside the window horizontally: a folded panel is `display:none` on desktop and slid off to the right on a narrow screen (where Playwright still calls it visible). */
const onScreen = (app, sel) => app.evaluate((s) => {
  const r = document.querySelector(s)?.getBoundingClientRect();
  return !!r && r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1;
}, sel);
const GO = '.msg.action .btn[data-act="go"]';
const foldedAiPanel = async (viewport, ai) => {
  const seed = makeDb({ projects: [sampleProject({ id: 'p1', name: 'Alfa', n: 2 }), sampleProject({ id: 'p2', name: 'Gamma', n: 1 })] });
  const b = await openBridge({ seed, viewport, ai });
  const p = b.call('listProjects');
  await dialog(b.app); await allow(b.app); await p;
  await b.app.evaluate(() => closeAiPanel());
  assert.equal(await onScreen(b.app, '#aiPanel'), false, 'el panel del asistente está plegado antes de la petición');
  assert.equal(await b.app.getAttribute('#aiToggle', 'aria-expanded'), 'false');
  return b;
};

for (const [name, viewport] of [['escritorio', { width: 1280, height: 800 }], ['pantalla estrecha', { width: 700, height: 900 }]]) {
  test(`T84.21 askAI por el puente con el panel del asistente plegado: la tarjeta que espera confirmación se muestra (${name})`, async () => {
    const { ctx, app, call, errors } = await foldedAiPanel(viewport, async () => 'Entendido. [[ACCION: borrar-proyecto proyecto=Gamma]]');
    const p = call('askAI', ask('borra Gamma'));
    await dialog(app); await allow(app);
    assert.equal((await within(p)).ok, true);
    assert.deepEqual([(await lastCard(app)).state, (await lastCard(app)).perm], ['ask', 'confirm']);
    await app.waitForFunction((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return !!r && r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1; }, GO, { timeout: 3000 })
      .catch(() => assert.fail('la tarjeta con «Confirmar» sigue oculta en el panel plegado'));
    assert.equal(await app.getAttribute('#aiToggle', 'aria-expanded'), 'true', 'el botón del panel refleja que está abierto');
    assert.ok((await app.evaluate(() => db.projects.map((x) => x.name))).includes('Gamma'), 'abrir el panel no confirma nada por la persona');
    assert.equal((await confirmar(app)).state, 'ok');
    assert.deepEqual(await app.evaluate(() => db.projects.map((x) => x.name)), ['Alfa']);
    assert.deepEqual(errors, []);
    await ctx.close();
  });
}

test('T84.22 askAI por el puente con una acción que no pide confirmación deja el panel del asistente como estaba', async () => {
  const { ctx, app, call, aiRequests } = await foldedAiPanel({ width: 1280, height: 800 }, async () => 'Aquí está. [[ACTION: search-projects query=Alfa]]');
  const p = call('askAI', ask('hazlo'));
  await dialog(app); await allow(app);
  assert.equal((await within(p)).ok, true);
  assert.equal(aiRequests.length, 1, 'la orden salió del modelo');
  const meta = await lastCard(app);
  assert.deepEqual([meta.name, meta.state, meta.perm], ['search-projects', 'ok', 'auto'], 'la acción se ejecutó sin esperar a nadie');
  assert.equal(await onScreen(app, '#aiPanel'), false, 'sin tarjeta que esperar, el panel no se abre');
  assert.equal(await app.getAttribute('#aiToggle', 'aria-expanded'), 'false');
  await ctx.close();
});

// The three reads of the bridge (listVersions, getVersion, getText): data permission only, same answer as BitacoraAPI, nothing touched on screen or in storage.
const READ_SEED = () => makeDb({ projects: [sampleProject({ id: 'p1', n: 3, words: 60 }), sampleProject({ id: 'p2', name: 'Otro proyecto', n: 2, words: 10 })] });
const screen = (app) => app.evaluate(() => JSON.stringify({ project: getProject()?.id ?? null, note: typeof selectedVersionId === 'undefined' ? 'sin-variable' : selectedVersionId, projectSearch: document.querySelector('#projectSearch').value, versionSearch: document.querySelector('#versionSearch')?.value ?? null }));
/** What BitacoraAPI answers inside the Dev Log tab, as plain JSON (the bridge answer goes through the same JSON round trip below). */
const direct = (app, op, args) => app.evaluate(async ([o, a]) => JSON.parse(JSON.stringify(await BitacoraAPI[o](a))), [op, args]);
const json = (x) => JSON.parse(JSON.stringify(x));

test('T84.23 listVersions, getVersion y getText piden solo el permiso de datos, una vez, y devuelven lo mismo que BitacoraAPI', async () => {
  const { ctx, app, call, errors, aiRequests } = await openBridge({ seed: READ_SEED(), ai: AI });
  const r = (op, args) => within(call(op, args));
  const p = call('listVersions', { projectId: 'p1' });
  assert.equal(await dialog(app), TXT.es.data, 'una lectura pide el permiso de datos, no el del asistente');
  await allow(app);
  const list = await p;
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.deepEqual(list.data.map((v) => [v.id, v.index]), [['p1-v1', 1], ['p1-v2', 2], ['p1-v3', 3]]);
  assert.deepEqual(json(list), await direct(app, 'listVersions', { projectId: 'p1' }));

  const full = list.data;
  const brief = (await r('listVersions', { projectId: 'p1', brief: true })).data;
  assert.ok(full[0].instructions.length > 120 && 'marks' in full[0], 'sin brief: texto entero y marcas');
  assert.equal(brief[0].instructions, full[0].instructions.slice(0, 120), 'brief corta el texto a 120 caracteres');
  assert.equal('marks' in brief[0], false, 'brief quita las marcas');

  const g = await r('getVersion', { id: 'p1-v2' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.deepEqual([g.data.id, g.data.index, g.data.version, g.data.instructions, g.data.changeAnalyses], ['p1-v2', 2, '1.1', full[1].instructions, []]);
  assert.deepEqual(json(g), await direct(app, 'getVersion', { id: 'p1-v2' }));

  const t = await r('getText', { id: 'p1-v2' });
  assert.deepEqual(t.data, { id: 'p1-v2', version: '1.1', text: full[1].instructions });
  assert.deepEqual(json(t), await direct(app, 'getText', { id: 'p1-v2' }));

  assert.equal((await r('getText', { id: 'p2-v1' })).ok, true, 'sin projectId busca la nota en todos los proyectos');
  assert.equal((await r('getText', { id: 'p1-v2', projectId: 'p2' })).error?.code, 'version-not-found', 'con projectId solo busca en ese proyecto');
  assert.equal((await r('listVersions', { projectId: 'no-existe' })).error?.code, 'project-not-found');
  assert.equal((await r('getVersion', { id: 'no-existe' })).error?.code, 'version-not-found');
  assert.equal((await r('getText', { id: 'no-existe' })).error?.code, 'version-not-found');

  assert.equal(await open(app), 0, 'el permiso de datos no se vuelve a pedir');
  assert.equal(aiRequests.length, 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('T84.24 las tres lecturas no cambian la pantalla ni lo guardado, ni al leer un proyecto que no es el abierto', async () => {
  const { ctx, app, call, errors } = await openBridge({ seed: READ_SEED() });
  const r = (op, args) => within(call(op, args));
  const p = call('listProjects');
  await dialog(app); await allow(app); await p;
  const antes = { pantalla: await screen(app), guardado: await stored(app) };
  for (const [op, args] of [['listVersions', { projectId: 'p2' }], ['listVersions', { projectId: 'p2', brief: true }], ['getVersion', { id: 'p2-v1' }], ['getText', { id: 'p2-v2' }]]) {
    assert.equal((await r(op, args)).ok, true, op);
  }
  assert.deepEqual(await screen(app), antes.pantalla, 'ni proyecto, ni nota, ni cajas de búsqueda');
  assert.deepEqual(await stored(app), antes.guardado, 'no escriben nada: ni notas ni ajustes ni fechas');
  assert.equal(await open(app), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('T84.25 rechazar el permiso en una de las tres lecturas da BRIDGE_DENIED en todas y no vuelve a preguntar', async () => {
  const { ctx, app, call } = await openBridge({ seed: READ_SEED() });
  const r = (op, args) => within(call(op, args));
  const p = call('getText', { id: 'p1-v1' });
  assert.equal(await dialog(app), TXT.es.data);
  await cancel(app);
  assert.equal((await p).error?.code, 'BRIDGE_DENIED');
  assert.equal((await r('listVersions', { projectId: 'p1' })).error?.code, 'BRIDGE_DENIED');
  assert.equal((await r('getVersion', { id: 'p1-v1' })).error?.code, 'BRIDGE_DENIED');
  assert.equal(await open(app), 0);
  await ctx.close();
});

test('T84.26 con otra pestaña de Bitácora Dev abierta las tres lecturas siguen y una escritura da BRIDGE_OTHER_TAB', async () => {
  const { ctx, app, call } = await openBridge({ seed: READ_SEED() });
  const r = (op, args) => within(call(op, args));
  const p = call('listVersions', { projectId: 'p1' });
  await dialog(app); await allow(app); await p;
  const other = await ctx.newPage();
  await other.goto(APP_URL);
  await other.waitForFunction(() => document.readyState === 'complete' && typeof AgentBridge !== 'undefined');
  const antes = await r('getText', { id: 'p1-v1' });
  assert.equal(antes.ok, true, JSON.stringify(antes));
  assert.equal((await r('listVersions', { projectId: 'p1', brief: true })).ok, true);
  assert.equal((await r('getVersion', { id: 'p1-v1' })).ok, true);
  assert.equal((await r('setText', { id: 'p1-v1', text: 'cambio' })).error?.code, 'BRIDGE_OTHER_TAB');
  assert.deepEqual((await r('getText', { id: 'p1-v1' })).data, antes.data, 'la escritura rechazada no cambió la nota');
  await other.close();
  await ctx.close();
});

// Secrets stay in the app: no bridge answer carries an API key or the backup password, the operations that would carry them (Export APIs, backup...) are not on the list, and the model is not handed them either.
test('T84.27 el puente nunca devuelve claves de API ni la contraseña de la copia: ni en sus 15 operaciones, ni en las que las llevarían (rechazadas), ni en lo que recibe el modelo', async () => {
  const SECRETOS = ['sk-SECRETA-123', 'sk-ant-OTRA-456', 'clave-copia-1'];
  const BLOQUEADAS = ['exportApis', 'backup', 'exportMemory', 'setSettings', 'setAIProvider', 'importApis', 'setApiEncryption', 'setBackupEncryption'];
  const seed = makeDb({
    projects: [sampleProject({ id: 'p1', n: 2 }), sampleProject({ id: 'p2', name: 'Otro proyecto', n: 1 })],
    settings: { activeProvider: 'openai', providers: { openai: { key: SECRETOS[0], model: 'gpt-x' }, anthropic: { key: SECRETOS[1], model: 'claude-x' } }, encryptApiExport: true, encryptBackup: true, backupPassword: SECRETOS[2] },
  });
  const { ctx, app, call, errors, aiRequests } = await openBridge({ seed, ai: AI });
  // The app keeps the secrets: without this, a seed it discards would make the test pass for nothing.
  assert.deepEqual(await app.evaluate(() => [db.settings.providers.openai.key, db.settings.providers.anthropic.key, db.settings.backupPassword]), SECRETOS);
  const answers = [];
  const hear = async (op, args, title) => {
    const p = call(op, args);
    if (title) { assert.equal(await dialog(app), title, op); await allow(app); }
    const x = await within(p);
    answers.push([op, JSON.stringify(x)]);
    return x;
  };
  let pendingId;
  for (const op of OPS) {
    const args = {
      state: {}, listProjects: {}, getProject: { id: 'p1' }, listVersions: { projectId: 'p1' }, getVersion: { id: 'p1-v1' }, getText: { id: 'p1-v1' },
      listPending: { projectId: 'p1' }, selectVersion: { id: 'p1-v2' }, createProject: { name: 'Nuevo' }, addVersion: { projectId: 'p1', instructions: 'nota' },
      setText: { id: 'p1-v1', text: 'texto' }, addPending: { projectId: 'p1', text: 'tarea' }, setPending: { id: pendingId, done: true, projectId: 'p1' },
      editPending: { id: pendingId, text: 'tarea 2', projectId: 'p1' }, askAI: ask('hola'),
    }[op];
    const x = await hear(op, args, op === 'state' ? TXT.es.data : op === 'askAI' ? TXT.es.ai : null);
    assert.equal(x.ok, true, `${op}: ${JSON.stringify(x)}`);
    if (op === 'addPending') pendingId = x.data.id;
  }
  for (const op of BLOQUEADAS) assert.equal((await hear(op, {})).error?.code, 'BRIDGE_OP_NOT_ALLOWED', op);
  await hear('getProject', { id: 'no-existe' });
  await hear('askAI', {});
  assert.equal(answers.length, OPS.length + BLOQUEADAS.length + 2, 'se miraron todas las respuestas');
  assert.equal(aiRequests.length, 1, 'askAI llegó al modelo: lo comprobado sobre su petición no es vacío');
  for (const secreto of SECRETOS) {
    for (const [op, json] of answers) assert.equal(json.includes(secreto), false, `${op} devuelve «${secreto}»`);
    assert.equal(JSON.stringify(aiRequests).includes(secreto), false, `el modelo recibe «${secreto}»`);
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

// A proxy or compatible server may echo the key in its error, and that message goes to the chat, the copies and the bridge.
test('T84.28 si el proveedor repite la clave en su error, no llega al puente, al chat guardado ni a la memoria exportada', async () => {
  const KEY = 'sk-SECRETA-123';
  const seed = makeDb({ settings: { activeProvider: 'openai', providers: { openai: { key: KEY, model: 'gpt-x' } } } });
  const { ctx, app, call } = await openBridge({ seed });
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const sent = [];
  await ctx.route('https://api.openai.com/**', (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    sent.push(route.request().headers().authorization);
    return route.fulfill({ status: 401, headers: cors, contentType: 'application/json', body: JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}.` } }) });
  });
  const p = call('askAI', ask('hola'));
  assert.equal(await dialog(app), TXT.es.ai);
  await allow(app);
  const r = await within(p);
  assert.deepEqual(sent, [`Bearer ${KEY}`], 'la clave sí se usa en la petición');
  assert.deepEqual(r.error, { code: 'ai-error', message: 'Incorrect API key provided: ••••••. (HTTP 401)' });
  const chat = JSON.stringify((await stored(app)).projects);
  assert.ok(chat.includes('Incorrect API key provided: ••••••.'), 'el error queda en el chat, sin la clave');
  assert.equal(chat.includes(KEY), false);
  assert.equal(JSON.stringify(await direct(app, 'exportMemory', { all: true })).includes(KEY), false);
  await ctx.close();
});
