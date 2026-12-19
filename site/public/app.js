(() => {
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = c => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const safeUrl = u => (/^https:\/\//i.test(u || '') ? u : '');
const fmtDate = d => (d || '').split('-').reverse().join('/');
const fmtDT = d => d ? new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
const STATUS = { interested: 'Pre-reserva (sem cobranca)', awaiting_deposit: 'Aguardando a entrada', deposit_paid: 'Entrada paga - falta o saldo', paid: 'Tudo pago', checked_in: 'Embarcou', expired: 'Perdeu a vaga', cancelled: 'Cancelada', refund_needed: 'Devolver pagamento' };
const EXC = { open: 'Pre-reservas abertas', deposit: 'Entradas abertas', confirmed: 'Confirmada', completed: 'Concluida', cancelled: 'Cancelada' };
const PAYTXT = { pending: 'Ainda nao cobrada', paid: 'Paga', refund_due: 'A devolver', refunded: 'Devolvida a voce', refund_failed: 'Devolucao em andamento' };
const COSTROWS = [['onibus', 'Onibus / van'], ['combustivel', 'Combustivel / pedagio'], ['alimentacao', 'Alimentacao'], ['guia', 'Guia / motorista'], ['ingressos', 'Ingressos / passeios'], ['outros', 'Outros / taxas']];
const termsHtml = t => `<div class="terms">${t.sections.map(s => `<h4>${esc(s.title)}</h4>` + (s.text ? `<p>${esc(s.text)}</p>` : '') + (s.items ? `<ul>${s.items.map(i => `<li>${esc(i)}</li>`).join('')}</ul>` : '')).join('')}</div>`;
const accountsHtml = a => `<h3>Prestacao de contas</h3><p>Recebido pelo organizador: <b>${brl(a.recebido_cents)}</b> (entradas ${brl(a.entrada_recebida_cents)} + saldos ${brl(a.saldo_recebido_cents)}) | Gasto lancado: <b>${brl(a.gasto_cents)}</b> | Saldo: <b>${brl(a.saldo_cents)}</b></p>` + (a.items.length ? `<ul>${a.items.map(i => `<li>${esc(i.category)}: ${esc(i.description)} - ${brl(i.amount_cents)} (pago a ${esc(i.supplier)}) ${safeUrl(i.proof_url) ? `<a href="${esc(i.proof_url)}" target="_blank" rel="noopener noreferrer">ver comprovante</a>` : '<span class="small">sem comprovante</span>'}</li>`).join('')}</ul>` : '<p class="small">Nenhum gasto lancado ainda.</p>');
let admToken = sessionStorage.getItem('adm') || '', role = '', excursions = [], admData = [], pollTimer = null, scanStream = null, scanning = false;

async function api(path, { method = 'GET', body, admin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Authorization = 'Bearer ' + admToken;
  const r = await fetch('/api' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || ('Erro ' + r.status)); e.status = r.status; e.data = d; throw e; }
  return d;
}
function showTab(t) {
  for (const x of ['procurar', 'robo', 'adm']) $('#tab-' + x).hidden = x !== t;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  if (t === 'adm' && admToken) loadAdmin();
}

// ---------- cliente ----------
async function loadList() {
  try { excursions = await api('/excursions'); } catch (e) { $('#list').innerHTML = `<div class="warn">${esc(e.message)}</div>`; return; }
  renderList(); fillBot();
}
const phaseTxt = e => e.status === 'open' ? 'Pre-reserva SEM cobranca' : e.status === 'deposit' ? 'Entradas abertas' : 'Confirmada - vagas com pagamento';
function renderList() {
  const q = ($('#q').value || '').toLowerCase();
  const items = excursions.filter(e => (e.title + ' ' + e.destination).toLowerCase().includes(q));
  if (!items.length) { $('#list').innerHTML = '<div class="card">Nenhuma excursao disponivel no momento.</div>'; return; }
  $('#list').innerHTML = items.map(e => {
    const img = safeUrl(e.image_url);
    return `<div class="card"><h2>${esc(e.title)}</h2><p><b>${esc(e.destination)}</b> - ${fmtDate(e.date)} as ${esc(e.departure_time)}</p><p>Embarque: ${esc(e.meeting_point)} | Organizador: ${esc(e.organizer_name)}</p>
    <p><span class="badge">${brl(e.price_cents)} por vaga</span> <span class="badge">${e.free} vagas livres</span> <span class="badge">Minimo ${e.min_seats}</span> <span class="badge">${esc(phaseTxt(e))}</span></p>
    <p class="small">Entrada de ${e.upfront_pct}% so e cobrada depois que a excursao tiver ${e.min_seats} vagas reservadas. Saldo ate ${e.balance_days} dias antes da viagem.</p>
    ${img ? `<img class="cover" src="${esc(img)}" alt="">` : ''}
    <button class="big" data-act="detail" data-id="${esc(e.id)}"${e.free ? '' : ' disabled'}>${e.free ? (e.status === 'open' ? 'Pre-reservar (sem pagar agora)' : 'Reservar vaga') : 'Esgotado'}</button>
    <button class="big dark" data-act="flyer" data-id="${esc(e.id)}">Panfleto</button></div>`;
  }).join('');
}
async function openDetail(id) {
  const e = excursions.find(x => x.id === id); if (!e) return;
  $('#detail').innerHTML = `<div class="card" id="bookCard"><h2>${e.status === 'open' ? 'Pre-reserva' : 'Reservar'} - ${esc(e.title)}</h2><p>${esc(e.destination)} - ${fmtDate(e.date)} as ${esc(e.departure_time)} - Embarque ${esc(e.meeting_point)}</p>
  <p>Documentos: ${esc(e.docs_required)}</p><p>${esc(e.description)}</p>
  <form id="bookForm" data-id="${esc(e.id)}"><label for="b_name">Nome completo</label><input id="b_name" required minlength="3" maxlength="80">
  <label for="b_wa">WhatsApp (com DDD)</label><input id="b_wa" required inputmode="tel" placeholder="11999998888">
  <label for="b_mail">E-mail (opcional)</label><input id="b_mail" type="email">
  <label for="b_n">Quantas vagas?</label><input id="b_n" type="number" min="1" max="${Math.min(10, e.free)}" value="1" required>
  <label for="b_obs">Observacao</label><input id="b_obs" maxlength="200">
  <div id="termsBox" class="card"><p class="small">Carregando termo...</p></div>
  <label class="chk"><input type="checkbox" id="b_ok" required> Li e aceito o termo de responsabilidade acima</label>
  <button class="big green" id="bookBtn">${e.status === 'open' ? 'Fazer pre-reserva (nao cobra agora)' : 'Reservar e ver pagamento'}</button><p id="bookMsg" class="small"></p></form></div>`;
  $('#detail').scrollIntoView({ behavior: 'smooth' }); loadTerms(id, 1);
}
let termsTimer = null;
function loadTerms(id, seats) {
  clearTimeout(termsTimer);
  termsTimer = setTimeout(async () => {
    try { const d = await api(`/excursions/${encodeURIComponent(id)}/terms?seats=${seats}`); const box = $('#termsBox'); if (box) box.innerHTML = '<h3>Termo de responsabilidade</h3>' + termsHtml(d.terms); }
    catch (e) { const box = $('#termsBox'); if (box) box.innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  }, 250);
}
async function submitBook(form) {
  const btn = $('#bookBtn'), msg = $('#bookMsg'); btn.disabled = true; msg.textContent = 'Enviando...';
  try {
    const d = await api(`/excursions/${form.dataset.id}/book`, { method: 'POST', body: { name: $('#b_name').value, whatsapp: $('#b_wa').value, email: $('#b_mail').value, seats: Number($('#b_n').value), observation: $('#b_obs').value, accept_terms: $('#b_ok').checked } });
    const e = excursions.find(x => x.id === form.dataset.id);
    const saved = JSON.parse(localStorage.getItem('tickets') || '[]').filter(t => t.id !== d.booking_id);
    saved.unshift({ id: d.booking_id, key: d.access_key, title: e ? e.title : 'Excursao' }); localStorage.setItem('tickets', JSON.stringify(saved.slice(0, 10)));
    location.href = '/app/?ticket=' + d.booking_id + '.' + d.access_key;
  } catch (e) { msg.textContent = e.message; btn.disabled = false; }
}
function myTickets() {
  const t = JSON.parse(localStorage.getItem('tickets') || '[]');
  $('#myTickets').innerHTML = t.length ? `<div class="card"><b>Meus ingressos neste aparelho</b>${t.map(x => `<p><a href="/app/?ticket=${esc(x.id)}.${esc(x.key)}">${esc(x.title)}</a></p>`).join('')}</div>` : '';
}

// ---------- ingresso ----------
let qrLib = null;
function loadQR() {
  if (qrLib) return qrLib;
  qrLib = new Promise((ok, no) => { if (window.qrcode) return ok(); const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js'; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  return qrLib;
}
function steps(t) {
  const dep = t.money[0].status, bal = t.money[1].status, full = t.status === 'paid' || t.status === 'checked_in';
  const mk = (done, txt) => `<li>${done ? '✅' : '⬜'} ${txt}</li>`;
  return `<ul class="steps">${mk(true, 'Pre-reserva feita (sem cobranca)')}${mk(dep === 'paid', `Entrada ${brl(t.deposit_cents)} - ${esc(PAYTXT[dep] || dep)}`)}${mk(bal === 'paid', `Saldo ${brl(t.balance_cents)} - ${esc(PAYTXT[bal] || bal)}`)}${mk(full, 'QR de embarque liberado')}</ul>`;
}
async function showTicket(param) {
  const [id, key] = param.split('.'); const box = $('#ticketBox'); box.dataset.id = id; box.dataset.key = key;
  try {
    const t = await api(`/tickets/${encodeURIComponent(id)}?key=${encodeURIComponent(key)}`);
    const x = t.excursion, full = t.status === 'paid' || t.status === 'checked_in';
    let html = `<div class="card qrbox"><h2>${esc(x.title)}</h2><p>${esc(x.destination)} - ${fmtDate(x.date)} as ${esc(x.departure_time)}<br>Embarque: ${esc(x.meeting_point)}<br>Documentos: ${esc(x.docs_required)}</p><p><b>${esc(t.name)}</b> - ${t.seats} vaga(s) - ${brl(t.total_cents)}</p><p class="badge">${esc(STATUS[t.status] || t.status)}</p>${steps(t)}`;
    if (full) html += `<div class="qr" id="qrImg"></div><p class="code">${esc(t.qr_token)}</p><p class="small">Mostre este QR no embarque. Se nao abrir, fale o codigo acima. Guarde este link: ele e seu ingresso.</p>${t.status === 'checked_in' ? '<p class="ok">Embarque confirmado.</p>' : ''}`;
    else if (t.status === 'interested') html += `<p>Sua vaga esta reservada <b>sem nenhuma cobranca</b>. Quando houver ${x.min_seats} vagas reservadas, o organizador abre as entradas e voce tem ${x.deposit_hours} horas para pagar ${brl(t.deposit_cents)}. Guarde este link e fique de olho no WhatsApp.</p>`;
    else if (t.next) html += `<p>${t.next.kind === 'deposit' ? 'Pague a entrada' : 'Pague o saldo'} de <b>${brl(t.next.cents)}</b> ate <b>${t.next.kind === 'deposit' ? fmtDT(t.next.due) : fmtDate(t.next.due)}</b> para manter sua vaga.</p><button class="big green" data-act="pay" type="button">Pagar ${t.next.kind === 'deposit' ? 'entrada' : 'saldo'} ${brl(t.next.cents)}</button><p class="small" id="payMsg">Se voce acabou de pagar, esta pagina atualiza sozinha em instantes.</p>`;
    else if (t.status === 'deposit_paid') html += `<p>Entrada paga. Estamos aguardando as outras entradas para confirmar a excursao (minimo ${x.min_seats} vagas). Se nao chegar la, devolvemos sua entrada integralmente.</p>`;
    else if (t.status === 'expired') html += '<p class="warn">O prazo terminou e a vaga foi liberada. Fale com o organizador se quiser tentar voltar.</p>';
    else html += '<p class="warn">Esta reserva nao esta ativa. Se voce pagou algo, fale com o organizador para a devolucao.</p>';
    if (['interested', 'awaiting_deposit'].includes(t.status)) html += '<button class="big dark" data-act="giveup" type="button">Desistir (sem custo)</button>';
    html += '</div>';
    const mt = t.money.map(m => `<p><b>${m.kind === 'deposit' ? 'Entrada' : 'Saldo'} - ${brl(m.cents)}</b><br>${esc(PAYTXT[m.status] || m.status)}</p>`).join('');
    html += `<div class="card"><h3>Onde esta seu dinheiro</h3>${mt}<p class="small">Cada pagamento vai pelo Mercado Pago direto para ${esc(t.organizer.name)} (contato ${esc(t.organizer.contact)}). Se a excursao nao tiver ${x.min_seats} entradas pagas ou for cancelada, voce recebe 100% de volta.</p></div>`
      + `<div class="card">${accountsHtml(t.accounts)}</div>`
      + (t.terms ? `<div class="card"><h3>Termo de responsabilidade</h3><p class="small">Aceito em ${new Date(t.accepted_at).toLocaleString('pt-BR')}</p>${termsHtml(t.terms)}<button class="big dark" data-act="printTicket">Salvar / imprimir termo (PDF)</button></div>` : '');
    box.innerHTML = html;
    if (full) loadQR().then(() => { const q = window.qrcode(0, 'M'); q.addData(t.qr_token); q.make(); $('#qrImg').innerHTML = q.createImgTag(6, 8); }).catch(() => { $('#qrImg').textContent = '(QR indisponivel sem internet - use o codigo abaixo)'; });
    clearTimeout(pollTimer); if (t.next || t.status === 'deposit_paid') pollTimer = setTimeout(() => showTicket(param), 8000);
  } catch (e) { box.innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
}
async function payNow(btn) {
  const box = $('#ticketBox'); btn.disabled = true;
  try { const d = await api(`/tickets/${encodeURIComponent(box.dataset.id)}/pay`, { method: 'POST', body: { key: box.dataset.key } }); if (d.checkout_url) location.href = d.checkout_url; else { $('#payMsg').textContent = 'Modo de teste: sem Mercado Pago configurado.'; btn.disabled = false; } }
  catch (e) { $('#payMsg').textContent = e.message; btn.disabled = false; }
}
async function giveUp(btn) {
  if (!confirm('Desistir desta reserva? Nada foi cobrado.')) return; const box = $('#ticketBox');
  try { await api(`/tickets/${encodeURIComponent(box.dataset.id)}/cancel`, { method: 'POST', body: { key: box.dataset.key } }); showTicket(box.dataset.id + '.' + box.dataset.key); loadList(); }
  catch (e) { alert(e.message); }
}

// ---------- robo ----------
function fillBot() { $('#bot_ex').innerHTML = excursions.map(e => `<option value="${esc(e.id)}">${esc(e.title)}</option>`).join(''); botHello(); }
function botHello() { const e = excursions.find(x => x.id === $('#bot_ex').value); $('#chat').innerHTML = e ? `<div class="msg">Robo: Ola! Eu respondo sobre ${esc(e.title)}. Pergunte preco, vaga, embarque, documento ou como funciona o pagamento.</div>` : ''; }
function botSend() {
  const e = excursions.find(x => x.id === $('#bot_ex').value), txt = $('#bot_msg').value.trim(); if (!e || !txt) return;
  const m = txt.toLowerCase(); let r;
  if (/pag|cobr|entrada|saldo|como funciona/.test(m)) r = `Voce faz a pre-reserva sem pagar nada. Quando houver ${e.min_seats} vagas reservadas, abrem as entradas (${e.upfront_pct}% do valor, prazo de ${e.deposit_hours}h). Confirmada a excursao, o saldo vence ate ${e.balance_days} dias antes da viagem. Se nao chegar ao minimo, nada e cobrado ou tudo e devolvido.`;
  else if (/preco|valor|quanto/.test(m)) r = `${brl(e.price_cents)} por vaga: entrada de ${e.upfront_pct}% e o restante como saldo.`;
  else if (/vaga/.test(m)) r = `Tem ${e.free} vagas livres de ${e.total_seats}. Minimo para sair: ${e.min_seats}.`;
  else if (/onde|embarque|sai|hora/.test(m)) r = `Embarque em ${e.meeting_point}, dia ${fmtDate(e.date)} as ${e.departure_time}.`;
  else if (/document|rg|levar/.test(m)) r = `Precisa levar: ${e.docs_required}. ${e.description}`;
  else if (/qr|codigo/.test(m)) r = 'O QR aparece no seu ingresso quando entrada e saldo estiverem pagos. No embarque, mostre ele para o organizador.';
  else if (/devol|cancel|reembolso/.test(m)) r = `Se nao houver ${e.min_seats} entradas pagas, a excursao e cancelada e a entrada devolvida. Antes de pagar, voce pode desistir sem custo.`;
  else r = `Vou pedir ao organizador. Por enquanto: ${e.title}, ${e.destination}, ${fmtDate(e.date)}, ${brl(e.price_cents)}.`;
  $('#chat').insertAdjacentHTML('beforeend', `<div class="msg me">Voce: ${esc(txt)}</div><div class="msg">Robo: ${esc(r)}</div>`);
  $('#bot_msg').value = ''; $('#chat').scrollTop = $('#chat').scrollHeight;
}
function flyer(id) {
  const e = excursions.find(x => x.id === id); if (!e) return; const img = safeUrl(e.image_url); const el = $('#flyer');
  el.innerHTML = `<h1>${esc(e.title)}</h1><h2>${esc(e.destination)}</h2><p>${fmtDate(e.date)} as ${esc(e.departure_time)} - Embarque: ${esc(e.meeting_point)}</p>${img ? `<img class="cover" src="${esc(img)}" alt="">` : ''}<p class="price">${brl(e.price_cents)} por vaga</p><p><b>Pre-reserva sem cobranca.</b> Voce so paga a entrada (${e.upfront_pct}%) depois que a excursao tiver ${e.min_seats} vagas reservadas.</p><p>Documentos: ${esc(e.docs_required)}</p><p>${esc(e.description)}</p><p>Reserve pelo app: ${esc(location.origin)}</p>`;
  el.hidden = false; document.body.classList.add('pf'); window.print(); setTimeout(() => { el.hidden = true; document.body.classList.remove('pf'); }, 500);
}

// ---------- organizador ----------
async function login() {
  admToken = $('#tok').value.trim(); $('#loginMsg').textContent = '';
  try { const r = await api('/admin/me', { admin: true }); role = r.role; sessionStorage.setItem('adm', admToken); loadAdmin(); }
  catch (e) { admToken = ''; $('#loginMsg').textContent = e.status === 401 ? 'Codigo incorreto.' : e.message; }
}
function logout() { admToken = ''; role = ''; sessionStorage.removeItem('adm'); stopScan(); $('#admArea').hidden = true; $('#loginBox').hidden = false; }
function scanPanel(options) {
  return `<div class="card"><h2>Check-in por QR</h2><p class="small">So embarca quem pagou entrada e saldo (so essas reservas tem QR). Cada QR vale uma vez.</p>
  <label for="scan_ex">Excursao</label><select id="scan_ex">${options}</select><label for="scan_code">Codigo do QR</label><input id="scan_code" placeholder="EXC-XXXXX-XXXXX" autocapitalize="characters" autocomplete="off">
  <button class="big blue" data-act="scan">Confirmar QR</button><button class="big dark" data-act="camera">Usar camera</button><video id="cam" hidden playsinline muted></video><p id="scan_msg" class="small" aria-live="polite"></p></div>`;
}
async function loadAdmin() {
  $('#loginBox').hidden = true; const area = $('#admArea'); area.hidden = false;
  try {
    if (!role) role = (await api('/admin/me', { admin: true })).role;
    if (role === 'staff') { const ex = await api('/staff/excursions', { admin: true }); area.innerHTML = `<button class="big dark" data-act="logout">Sair</button>` + scanPanel(ex.map(e => `<option value="${esc(e.id)}">${esc(e.title)} - ${fmtDate(e.date)}</option>`).join('')); return; }
    admData = await api('/admin/excursions', { admin: true }); renderAdmin();
  } catch (e) { if (e.status === 401) { logout(); $('#loginMsg').textContent = 'Sessao invalida.'; } else area.innerHTML = `<div class="warn">${esc(e.message)}</div>`; }
}
function renderAdmin() {
  const sum = k => admData.reduce((s, e) => s + (e[k] || 0), 0), acc = k => admData.reduce((s, e) => s + e.accounts[k], 0);
  const opts = admData.filter(e => e.status === 'confirmed').map(e => `<option value="${esc(e.id)}">${esc(e.title)} - ${fmtDate(e.date)}</option>`).join('') || '<option value="">Nenhuma excursao confirmada</option>';
  const openOpts = admData.filter(e => ['open', 'deposit', 'confirmed'].includes(e.status)).map(e => `<option value="${esc(e.id)}">${esc(e.title)}</option>`).join('');
  $('#admArea').innerHTML = `<button class="big dark" data-act="logout">Sair</button>
  <div class="card"><h2>Dinheiro</h2><div class="stats"><div>Entradas recebidas<b>${brl(acc('entrada_recebida_cents'))}</b></div><div>Saldos recebidos<b>${brl(acc('saldo_recebido_cents'))}</b></div><div>A receber (pendente)<b>${brl(sum('pending_deposit_cents') + sum('pending_balance_cents'))}</b></div></div>
  ${sum('refund_due_cents') ? `<div class="warn">Ha ${brl(sum('refund_due_cents'))} a devolver (pagamentos duplicados ou fora do prazo). Veja os botoes "Devolver" nas excursoes.</div>` : ''}
  <p class="small">O dinheiro vai direto para a sua conta Mercado Pago. O app so registra e mostra ao passageiro.</p></div>
  ${scanPanel(opts)}
  <div class="card"><h2>Nova excursao</h2><form id="newForm"><label for="f_title">Titulo</label><input id="f_title" required minlength="3" maxlength="100">
  <div class="grid"><div><label for="f_dest">Destino</label><input id="f_dest" required maxlength="100"></div><div><label for="f_date">Data (a partir de 7 dias)</label><input id="f_date" type="date" required></div><div><label for="f_time">Hora de saida</label><input id="f_time" type="time" value="06:00" required></div><div><label for="f_point">Local de embarque</label><input id="f_point" required maxlength="150"></div><div><label for="f_price">Preco por vaga (R$)</label><input id="f_price" type="number" min="1" step="0.01" value="120" required></div><div><label for="f_seats">Total de vagas</label><input id="f_seats" type="number" min="1" max="200" value="40" required></div></div>
  <label for="f_min">Minimo para sair (vazio = 60% das vagas)</label><input id="f_min" type="number" min="1">
  <h3>Quem assina o termo</h3><div class="grid"><div><label for="f_org">Seu nome ou empresa</label><input id="f_org" required maxlength="100"></div><div><label for="f_contact">WhatsApp / contato</label><input id="f_contact" required maxlength="100"></div></div><label for="f_doc">CPF/CNPJ (opcional, aparece no termo)</label><input id="f_doc" maxlength="30">
  <h3>Cobranca em duas etapas</h3><div class="grid"><div><label for="f_pct">Entrada (10% a 50%)</label><input id="f_pct" type="number" min="10" max="50" step="5" value="30" required></div><div><label for="f_dh">Prazo para pagar a entrada (horas)</label><input id="f_dh" type="number" min="6" max="168" value="48" required></div><div><label for="f_bd">Saldo vence (dias antes da viagem)</label><input id="f_bd" type="number" min="2" max="30" value="5" required></div></div>
  <p class="small">1) Pre-reserva sem cobranca. 2) Com o minimo de vagas reservadas, voce abre as entradas. 3) Com o minimo de entradas pagas, confirma e o saldo e cobrado. Quem nao paga no prazo perde a vaga.</p>
  <h3>Custos previstos (aparecem no termo)</h3><p class="small">Marque "antes da viagem" nos custos que voce paga antes de embarcar: a entrada precisa cobri-los.</p>
  ${COSTROWS.map(([k, n]) => `<div class="pax"><span><label for="k_${k}">${n} (R$ total)</label><input id="k_${k}" type="number" min="0" step="0.01" value="0"></span><label class="chk"><input type="checkbox" id="p_${k}"> antes da viagem</label></div>`).join('')}
  <div id="covPrev"></div>
  <label for="f_policy">Quem pagou tudo e nao apareceu</label><select id="f_policy"><option value="refund_balance">Devolver o saldo (recomendado)</option><option value="retain">Reter o saldo (precisa estar claro no termo)</option></select>
  <label for="f_docs">Documentos</label><input id="f_docs" value="RG, autorizacao para menor"><label for="f_desc">O que levar / descricao</label><textarea id="f_desc" maxlength="1000"></textarea><label for="f_img">Foto (link https)</label><input id="f_img" placeholder="https://...">
  <button class="big green">Criar excursao</button><p id="newMsg" class="small"></p></form></div>
  <div class="card"><h2>Vendi por fora</h2><label for="off_ex">Excursao</label><select id="off_ex">${openOpts}</select><label for="off_n">Quantas vagas?</label><input id="off_n" type="number" min="1" value="1"><label for="off_name">Comprador</label><input id="off_name"><button class="big" data-act="offline">Anotar venda por fora</button><p id="off_msg" class="small"></p></div>
  <div id="admList">${admData.map(admCard).join('')}</div>`;
  covPreview();
}
function waLink(e, b) {
  let msg = '';
  if (b.status === 'awaiting_deposit') msg = `a excursao ${e.title} esta com entradas abertas! Pague a entrada ate ${fmtDT(b.due_at)} para garantir sua vaga.`;
  else if (b.status === 'deposit_paid' && e.status === 'confirmed') msg = `a excursao ${e.title} esta confirmada! Falta o saldo, que vence em ${fmtDate(e.balance_due_date)}.`;
  else if (b.status === 'interested' && e.status === 'open') msg = `sua pre-reserva na excursao ${e.title} esta registrada. Aviso aqui quando abrirem as entradas.`;
  if (!msg || !b.ticket_url) return '';
  return ` <a href="https://wa.me/${esc(b.whatsapp)}?text=${encodeURIComponent('Ola ' + b.name + ', ' + msg + ' Seu ingresso: ' + b.ticket_url)}" target="_blank" rel="noopener noreferrer">avisar no WhatsApp</a>`;
}
function admCard(e) {
  const act = (a, cls, txt) => `<button class="big ${cls}" data-act="${a}" data-id="${esc(e.id)}">${txt}</button>`;
  let status = '';
  if (e.status === 'open') status = e.occupied >= e.min_seats ? `<div class="ok"><b>${e.occupied} vagas reservadas</b> (minimo ${e.min_seats}). Ja pode abrir as entradas.</div>` : `<div class="warn">Reservadas ${e.occupied} de ${e.min_seats} necessarias para abrir as entradas.</div>`;
  else if (e.status === 'deposit') status = e.committed >= e.min_seats ? `<div class="ok"><b>${e.committed} vagas com entrada paga</b> (minimo ${e.min_seats}). Pode confirmar a excursao.</div>` : `<div class="warn">Entradas pagas: ${e.committed} de ${e.min_seats}. Prazo: ${fmtDT(e.deposit_deadline)}. Se nao chegar ao minimo, estenda o prazo ou cancele (a entrada e devolvida).</div>`;
  else if (e.status === 'confirmed') status = `<div class="ok">Confirmada. Saldo vence em <b>${fmtDate(e.balance_due_date)}</b>. A receber: ${brl(e.pending_balance_cents)}.</div>`;
  const cov = e.coverage.warnings.length ? e.coverage.warnings.map(x => `<div class="warn">${esc(x)}</div>`).join('') : `<div class="ok">Entrada de ${e.upfront_pct}% cobre os custos antes da viagem (${brl(e.coverage.prepay_cents)} de ${brl(e.coverage.upfront_at_min_cents)} no minimo).</div>`;
  const costs = e.costs.map(c => `<li>${c.kind === 'paid' ? '<b>Gasto</b>' : 'Previsto'} - ${esc(c.category)}: ${esc(c.description)} - ${brl(c.amount_cents)}${c.prepay ? ' (antes da viagem)' : ''}${c.supplier ? ' - ' + esc(c.supplier) : ''}</li>`).join('');
  const cat = COSTROWS.map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join('');
  const costForm = `<details><summary><b>Custos e prestacao de contas</b></summary>${cov}<p>Recebido: <b>${brl(e.accounts.recebido_cents)}</b> | Gasto lancado: <b>${brl(e.accounts.gasto_cents)}</b> | Saldo: <b>${brl(e.accounts.saldo_cents)}</b></p><ul>${costs}</ul>
  <form class="costForm" data-id="${esc(e.id)}"><label>Tipo</label><select name="kind"><option value="paid">Gasto realizado (aparece para os passageiros)</option><option value="planned">Custo previsto</option></select><label>Categoria</label><select name="category">${cat}</select><label>O que foi pago</label><input name="description" required maxlength="120"><label>Fornecedor (quem recebeu)</label><input name="supplier" maxlength="100"><label>Valor (R$)</label><input name="amount" type="number" min="0.01" step="0.01" required><label>Link do comprovante (https)</label><input name="proof" placeholder="https://..."><label class="chk"><input type="checkbox" name="prepay"> custo antes da viagem</label><button class="big blue">Lancar</button></form></details>`;
  const pax = e.bookings.length ? e.bookings.map(b => `<div class="pax"><span><b>${esc(b.name)}</b> - ${b.seats} vaga(s) - ${esc(b.whatsapp)}<br><span class="small">${esc(STATUS[b.status] || b.status)}${b.status === 'awaiting_deposit' ? ' ate ' + fmtDT(b.due_at) : ''} - codigo ${esc(b.code_hint)}</span>${waLink(e, b)}</span>${b.refund_due > 0 || b.status === 'refund_needed' ? `<button class="big dark fit" data-act="refundb" data-id="${esc(b.id)}">Devolver ${brl(b.refund_due)}</button>` : ''}</div>`).join('') : '<p class="small">Sem reservas.</p>';
  return `<div class="card"><h3>${esc(e.title)} - ${esc(e.destination)} (${fmtDate(e.date)})</h3><p>Fase: <b>${esc(EXC[e.status] || e.status)}</b> | Vagas ocupadas: ${e.occupied}/${e.total_seats} | Entrada paga: ${e.committed} | Por fora: ${e.offline_seats} | Embarcaram: ${e.checked_seats} | Minimo: ${e.min_seats}</p>${status}${costForm}<div>${pax}</div>
  ${e.status === 'open' ? act('opendep', 'orange', 'Abrir entradas (cobrar a entrada)') : ''}${e.status === 'deposit' ? act('confirm', 'orange', 'Confirmar excursao (minimo de entradas pagas)') + act('extend', 'blue', 'Estender prazo da entrada em 24h') : ''}${e.status === 'confirmed' ? act('complete', 'green', 'Viagem aconteceu (concluir)') : ''}${['open', 'deposit', 'confirmed'].includes(e.status) ? act('cancel', 'dark', 'Cancelar e devolver tudo') : ''}<p class="small" id="msg_${esc(e.id)}"></p></div>`;
}
async function adminAction(kind, id, btn) {
  const msg = $('#msg_' + id); if (kind === 'cancel' && !confirm('Cancelar e devolver todos os pagamentos?')) return;
  const path = { opendep: 'open-deposits', confirm: 'confirm-minimum', extend: 'extend', complete: 'complete', cancel: 'cancel' }[kind];
  btn.disabled = true;
  try { const r = await api(`/admin/excursions/${id}/${path}`, { method: 'POST', admin: true, body: kind === 'extend' ? { hours: 24 } : undefined }); await loadAdmin(); const m2 = $('#msg_' + id); if (m2) m2.textContent = r.message || 'Feito.'; }
  catch (e) { btn.disabled = false; if (msg) msg.textContent = e.message; }
}
async function refundBooking(id, btn) {
  if (!confirm('Devolver este pagamento ao passageiro pelo Mercado Pago?')) return; btn.disabled = true;
  try { await api(`/admin/bookings/${id}/refund`, { method: 'POST', admin: true, body: {} }); await loadAdmin(); } catch (e) { btn.disabled = false; alert(e.message); }
}
async function scan(code) {
  const msg = $('#scan_msg'), ex = $('#scan_ex').value; code = (code || $('#scan_code').value).trim();
  if (!ex || !code) { msg.textContent = 'Escolha a excursao e informe o codigo.'; return; }
  try { const r = await api('/staff/checkin', { method: 'POST', admin: true, body: { excursion_id: ex, qr_token: code } }); msg.className = 'ok'; msg.textContent = `Confirmado: ${r.name} (${r.seats} vaga(s)).`; $('#scan_code').value = ''; if (role === 'admin') { admData = await api('/admin/excursions', { admin: true }); $('#admList').innerHTML = admData.map(admCard).join(''); } }
  catch (e) { msg.className = 'warn'; msg.textContent = e.message; }
}
async function camera() {
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices) { $('#scan_msg').textContent = 'Camera/QR nao suportado neste aparelho. Digite o codigo.'; return; }
  try {
    const video = $('#cam'); scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = scanStream; video.hidden = false; await video.play(); scanning = true;
    const det = new BarcodeDetector({ formats: ['qr_code'] });
    const loop = async () => { if (!scanning) return; try { const f = await det.detect(video); if (f.length) { stopScan(); await scan(f[0].rawValue); return; } } catch {} setTimeout(loop, 300); };
    loop();
  } catch { $('#scan_msg').textContent = 'Nao consegui abrir a camera. Digite o codigo.'; }
}
function stopScan() { scanning = false; if (scanStream) scanStream.getTracks().forEach(t => t.stop()); scanStream = null; const v = $('#cam'); if (v) v.hidden = true; }
function formCosts() { return COSTROWS.map(([k, n]) => ({ category: k, description: n, amount_cents: Math.round((parseFloat($('#k_' + k).value) || 0) * 100), prepay: $('#p_' + k).checked })).filter(c => c.amount_cents > 0); }
function covPreview() {
  const price = Math.round((parseFloat($('#f_price').value) || 0) * 100), total = Number($('#f_seats').value) || 0, pct = Number($('#f_pct').value) || 0;
  const min = Number($('#f_min').value) || Math.ceil(total * 0.6), costs = formCosts();
  const all = costs.reduce((s, c) => s + c.amount_cents, 0), pre = costs.filter(c => c.prepay).reduce((s, c) => s + c.amount_cents, 0);
  const revMin = min * price, upMin = Math.round(revMin * pct / 100), w = [];
  if (!costs.length) w.push('Informe os custos previstos.');
  if (pre > upMin) { const s = Math.max(10, Math.ceil(pre * 100 / (revMin || 1) / 5) * 5); w.push(`A entrada de ${pct}% com ${min} vagas arrecada ${brl(upMin)}, mas os custos antes da viagem somam ${brl(pre)}. Entrada sugerida: ${s}%${s > 50 ? ' (acima do maximo: suba o preco, reduza custos ou aumente o minimo)' : ''}.`); }
  if (price && all > total * price) w.push(`Mesmo lotando, voce arrecada ${brl(total * price)} e os custos somam ${brl(all)}: prejuizo.`);
  else if (price && all > revMin) w.push(`No minimo de ${min} vagas voce arrecada ${brl(revMin)} e os custos somam ${brl(all)}. Aumente o minimo para ${Math.ceil(all / price)} vagas.`);
  $('#covPrev').innerHTML = w.length ? w.map(x => `<div class="warn">${esc(x)}</div>`).join('') : `<div class="ok">Com ${min} vagas a entrada arrecada ${brl(upMin)}, o que cobre os custos antes da viagem (${brl(pre)}).</div>`;
}
async function createExc() {
  const msg = $('#newMsg'); msg.textContent = 'Criando...'; const total = Number($('#f_seats').value), min = $('#f_min').value;
  try {
    const r = await api('/admin/excursions', { method: 'POST', admin: true, body: { title: $('#f_title').value, destination: $('#f_dest').value, date: $('#f_date').value, departure_time: $('#f_time').value, meeting_point: $('#f_point').value, price_cents: Math.round(Number($('#f_price').value) * 100), total_seats: total, min_seats: min ? Number(min) : undefined, upfront_pct: Number($('#f_pct').value), deposit_hours: Number($('#f_dh').value), balance_days: Number($('#f_bd').value), organizer_name: $('#f_org').value, organizer_contact: $('#f_contact').value, organizer_doc: $('#f_doc').value, planned_costs: formCosts(), noshow_policy: $('#f_policy').value, docs_required: $('#f_docs').value, description: $('#f_desc').value, image_url: $('#f_img').value } });
    await loadAdmin(); loadList(); if (r.coverage.warnings.length) alert('Excursao criada, mas atencao:\n\n' + r.coverage.warnings.join('\n\n'));
  } catch (e) { msg.textContent = e.message; }
}
async function costSubmit(f) {
  const msg = $('#msg_' + f.dataset.id), v = n => f.elements[n].value;
  try { await api(`/admin/excursions/${f.dataset.id}/costs`, { method: 'POST', admin: true, body: { kind: v('kind'), category: v('category'), description: v('description'), supplier: v('supplier'), amount_cents: Math.round((parseFloat(v('amount')) || 0) * 100), proof_url: v('proof'), prepay: f.elements.prepay.checked } }); await loadAdmin(); }
  catch (e) { if (msg) msg.textContent = e.message; }
}
async function offline(btn) {
  const msg = $('#off_msg'); btn.disabled = true;
  try { await api(`/admin/excursions/${$('#off_ex').value}/offline`, { method: 'POST', admin: true, body: { seats: Number($('#off_n').value), buyer_name: $('#off_name').value } }); await loadAdmin(); loadList(); }
  catch (e) { btn.disabled = false; msg.textContent = e.message; }
}

// ---------- eventos ----------
document.addEventListener('click', ev => {
  const b = ev.target.closest('[data-act]'); if (!b) return; const a = b.dataset.act;
  if (a === 'tab') showTab(b.dataset.tab); else if (a === 'detail') openDetail(b.dataset.id); else if (a === 'flyer') flyer(b.dataset.id);
  else if (a === 'login') login(); else if (a === 'logout') logout(); else if (a === 'scan') scan(); else if (a === 'camera') camera();
  else if (a === 'offline') offline(b); else if (a === 'printTicket') window.print(); else if (a === 'pay') payNow(b); else if (a === 'giveup') giveUp(b);
  else if (a === 'refundb') refundBooking(b.dataset.id, b); else if (['opendep', 'confirm', 'extend', 'complete', 'cancel'].includes(a)) adminAction(a, b.dataset.id, b);
});
document.addEventListener('submit', ev => {
  ev.preventDefault(); const f = ev.target;
  if (f.id === 'bookForm') submitBook(f); else if (f.id === 'newForm') createExc(); else if (f.classList.contains('costForm')) costSubmit(f); else if (f.id === 'botForm') botSend();
});
document.addEventListener('input', ev => {
  if (ev.target.id === 'q') renderList(); else if (ev.target.closest('#newForm')) covPreview();
  else if (ev.target.id === 'b_n') { const f = $('#bookForm'); if (f) loadTerms(f.dataset.id, Math.max(1, Math.min(10, Number(ev.target.value) || 1))); }
});
document.addEventListener('change', ev => { if (ev.target.id === 'bot_ex') botHello(); });
document.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.id === 'tok') login(); if (ev.key === 'Enter' && ev.target.id === 'scan_code') scan(); });

const tkp = new URLSearchParams(location.search).get('ticket'); if (tkp) showTicket(tkp);
myTickets(); loadList();
})();
