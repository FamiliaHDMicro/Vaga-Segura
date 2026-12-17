// VAGA SEGURA - Cloudflare Worker + D1
// Fluxo "confirma primeiro, cobra depois":
//  1) Pre-reserva SEM cobranca (open). O passageiro aceita o termo.
//  2) Com vagas suficientes, o organizador abre as entradas (deposit). Cada pre-reserva ganha um prazo para pagar a entrada.
//  3) Com o minimo de vagas COM ENTRADA PAGA, o organizador confirma (confirmed) e abre o saldo (vence X dias antes da viagem).
//  4) So quem pagou tudo recebe o QR e embarca. Quem nao paga no prazo perde a vaga.
// Rotas /api/admin/* exigem ADMIN_TOKEN; /api/staff/* aceitam ADMIN_TOKEN ou STAFF_TOKEN.

class HttpError extends Error { constructor(status, message){ super(message); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
const nowISO = () => new Date().toISOString();
const todayBR = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const uid = () => crypto.randomUUID();
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const brl = c => 'R$ ' + (c / 100).toFixed(2).replace('.', ',');
const fmtD = d => d.split('-').reverse().join('/');
const CATS = ['onibus', 'combustivel', 'alimentacao', 'guia', 'ingressos', 'hospedagem', 'seguro', 'outros'];

function makeToken(){
  const a = new Uint8Array(10); crypto.getRandomValues(a);
  const s = [...a].map(b => ALPHA[b % ALPHA.length]).join('');
  return 'EXC-' + s.slice(0, 5) + '-' + s.slice(5);
}
function makeKey(){ const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function safeEq(a, b){
  const e = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', e.encode(String(a))), crypto.subtle.digest('SHA-256', e.encode(String(b)))]);
  const u = new Uint8Array(x), v = new Uint8Array(y); let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
async function roleOf(req, env){
  const h = req.headers.get('Authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!t) return null;
  if (env.ADMIN_TOKEN && await safeEq(t, env.ADMIN_TOKEN)) return 'admin';
  if (env.STAFF_TOKEN && await safeEq(t, env.STAFF_TOKEN)) return 'staff';
  return null;
}
async function readBody(req){
  const len = parseInt(req.headers.get('content-length') || '0', 10);
  if (len > 20000) fail(413, 'Corpo grande demais');
  try { return await req.json(); } catch { return fail(400, 'JSON invalido'); }
}
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const toInt = v => (typeof v === 'number' ? v : parseInt(v, 10));
const httpsOrEmpty = v => { v = clean(v, 500); if (!v) return ''; if (!/^https:\/\/[^\s]+$/i.test(v)) fail(400, 'Link deve comecar com https://'); return v; };

// vagas ocupadas = pre-reservas + entradas + pagas + vendas por fora (expiradas/canceladas liberam a vaga)
const ACTIVE = "('interested','awaiting_deposit','deposit_paid','paid','checked_in')";
const OCC = id => `((SELECT COALESCE(SUM(seats),0) FROM bookings WHERE excursion_id=${id} AND status IN ${ACTIVE}) + (SELECT COALESCE(SUM(seats),0) FROM offline_sales WHERE excursion_id=${id}))`;
// vagas com entrada paga (compromisso real)
const COMMITTED = id => `((SELECT COALESCE(SUM(seats),0) FROM bookings WHERE excursion_id=${id} AND status IN ('deposit_paid','paid','checked_in')) + (SELECT COALESCE(SUM(seats),0) FROM offline_sales WHERE excursion_id=${id}))`;

// ---------- custos, avisos, prestacao de contas ----------
async function getCosts(env, excId){
  const { results } = await env.DB.prepare('SELECT * FROM cost_items WHERE excursion_id=? ORDER BY created_at, id').bind(excId).all();
  return results.map(c => ({ ...c, prepay: !!c.prepay }));
}
async function accountsOf(env, excId){
  const paid = await env.DB.prepare("SELECT category,description,supplier,amount_cents,proof_url,created_at FROM cost_items WHERE excursion_id=? AND kind='paid' ORDER BY created_at, id").bind(excId).all();
  const rec = await env.DB.prepare("SELECT p.kind, COALESCE(SUM(p.amount_cents),0) AS c FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.excursion_id=? AND p.status='paid' GROUP BY p.kind").bind(excId).all();
  const dep = (rec.results.find(r => r.kind === 'deposit') || { c: 0 }).c, bal = (rec.results.find(r => r.kind === 'balance') || { c: 0 }).c;
  const spent = paid.results.reduce((s, x) => s + x.amount_cents, 0);
  return { entrada_recebida_cents: dep, saldo_recebido_cents: bal, recebido_cents: dep + bal, gasto_cents: spent, saldo_cents: dep + bal - spent, items: paid.results };
}
function coverage(e, costs){
  const planned = costs.filter(c => c.kind === 'planned');
  const sum = a => a.reduce((s, c) => s + c.amount_cents, 0);
  const total = sum(planned), prepay = sum(planned.filter(c => c.prepay));
  const revMin = e.min_seats * e.price_cents, revFull = e.total_seats * e.price_cents;
  const upfrontMin = Math.round(revMin * e.upfront_pct / 100);
  const breakEven = Math.ceil(total / e.price_cents);
  const suggested = revMin ? Math.max(10, Math.ceil(prepay * 100 / revMin / 5) * 5) : 0;
  const warnings = [];
  if (!planned.length) warnings.push('Informe os custos previstos: sem eles o passageiro nao ve para onde vai a entrada.');
  if (prepay > upfrontMin) warnings.push(`A entrada de ${e.upfront_pct}% com ${e.min_seats} vagas arrecada ${brl(upfrontMin)}, mas os custos antes da viagem somam ${brl(prepay)} (faltam ${brl(prepay - upfrontMin)}). Entrada sugerida: ${suggested}%${suggested > 50 ? ' (acima do maximo de 50%: suba o preco, reduza custos ou aumente o minimo)' : ''}.`);
  if (total > revFull) warnings.push(`Mesmo lotando as ${e.total_seats} vagas voce arrecada ${brl(revFull)} e os custos somam ${brl(total)}: prejuizo certo.`);
  else if (total > revMin) warnings.push(`No minimo de ${e.min_seats} vagas voce arrecada ${brl(revMin)} e os custos somam ${brl(total)}. Ponto de equilibrio: ${breakEven} vagas. Aumente o minimo para pelo menos ${breakEven}.`);
  return { planned_total_cents: total, prepay_cents: prepay, upfront_at_min_cents: upfrontMin, break_even_seats: breakEven, suggested_pct: suggested, warnings };
}

// termo de responsabilidade (gravado na pre-reserva, com data/hora do aceite)
function buildTerms(e, costs, seats){
  const pct = e.upfront_pct, total = e.price_cents * seats, up = Math.round(total * pct / 100), bal = total - up;
  const prepay = costs.filter(c => c.kind === 'planned' && c.prepay);
  const others = costs.filter(c => c.kind === 'planned' && !c.prepay);
  const noshow = e.noshow_policy === 'retain'
    ? `Se voce pagar tudo e nao embarcar, o saldo (${brl(bal)}) NAO e devolvido.`
    : `Se voce pagar tudo e nao embarcar, o saldo (${brl(bal)}) e devolvido a voce. A entrada (${brl(up)}) cobre custos ja assumidos e nao e devolvida, salvo acordo com o organizador.`;
  return { version: 2, pct, seats, total_cents: total, upfront_cents: up, held_cents: bal, deposit_cents: up, balance_cents: bal, sections: [
    { title: 'Quem e o responsavel', items: [`Organizador: ${e.organizer_name}`, `Contato: ${e.organizer_contact}`, e.organizer_doc ? `Documento: ${e.organizer_doc}` : null].filter(Boolean) },
    { title: 'Sua pre-reserva', items: [`Excursao: ${e.title} - ${e.destination}`, `Data: ${fmtD(e.date)} as ${e.departure_time}, embarque em ${e.meeting_point}`, `${seats} vaga(s) por ${brl(total)}: entrada de ${brl(up)} (${pct}%) e saldo de ${brl(bal)}`] },
    { title: 'Como funciona (voce so paga quando a viagem estiver certa)', items: [
      'Agora: pre-reserva SEM cobranca. Voce pode desistir a qualquer momento antes de pagar.',
      `Quando houver pelo menos ${e.min_seats} vagas reservadas, o organizador abre as entradas. Voce tera ${e.deposit_hours} horas para pagar a entrada de ${brl(up)}. Quem nao pagar no prazo perde a vaga, sem custo.`,
      `A excursao so e confirmada se ${e.min_seats} vagas tiverem a entrada paga. Se nao chegar la, ela e cancelada e a entrada devolvida integralmente.`,
      `Depois de confirmada, o saldo de ${brl(bal)} vence ate ${e.balance_days} dias antes da viagem (a data exata aparece no seu ingresso). Quem nao pagar o saldo perde a vaga e a entrada nao e devolvida, porque cobre custos ja assumidos.`,
      'Com tudo pago, o QR aparece no seu ingresso e vale para embarcar.'] },
    { title: 'Onde esta seu dinheiro', text: 'Cada pagamento e processado pelo Mercado Pago e recebido direto na conta Mercado Pago do organizador. O comprovante do Mercado Pago traz o numero do pagamento. Neste link o app mostra o status de cada parte (entrada e saldo). O app nao guarda nem bloqueia o dinheiro: por isso voce so paga depois que a viagem esta confirmada.' },
    { title: 'Para que a entrada sera usada', ...(prepay.length ? { items: prepay.map(c => `${c.category}: ${c.description} - ${brl(c.amount_cents)} (total previsto)`) } : { text: 'Nenhum custo antecipado informado.' }) },
    ...(others.length ? [{ title: 'Outros custos previstos (pagos perto da viagem)', items: others.map(c => `${c.category}: ${c.description} - ${brl(c.amount_cents)}`) }] : []),
    { title: 'Prestacao de contas', text: 'Cada gasto feito com o dinheiro recebido e lancado pelo organizador (fornecedor, valor e comprovante) e aparece no seu ingresso, neste mesmo link. O organizador nao consegue lancar gastos acima do total ja recebido.' },
    { title: 'Cancelamento e devolucao', items: [`Se nao forem pagas ${e.min_seats} entradas, a excursao e cancelada e voce recebe 100% de volta.`, 'Se o organizador cancelar, voce recebe 100% de volta, inclusive a parte ja usada.', 'Desistencia depois de pagar: fale com o organizador pelo contato acima. Seus direitos como consumidor (Codigo de Defesa do Consumidor) continuam valendo.'] },
    { title: 'Se voce nao comparecer', text: noshow },
    { title: 'Aviso', text: 'Este termo e gerado pelo Vaga Segura a partir das informacoes do organizador e fica gravado com a data do seu aceite. Ele nao substitui contrato.' }
  ] };
}

// ---------- Mercado Pago ----------
const MP = 'https://api.mercadopago.com';
async function mpCreatePreference(env, origin, booking, exc, kind, cents, ticketUrl){
  const label = kind === 'deposit' ? 'Entrada' : 'Saldo';
  const r = await fetch(MP + '/checkout/preferences', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: [{ id: exc.id, title: `${label} - ${exc.title} (${booking.seats} vaga(s))`.slice(0, 120), quantity: 1, currency_id: 'BRL', unit_price: cents / 100 }],
      external_reference: `${booking.id}:${kind}`,
      notification_url: origin + '/api/mp/webhook',
      back_urls: { success: ticketUrl, pending: ticketUrl, failure: ticketUrl },
      auto_return: 'approved'
    })
  });
  if (!r.ok) throw new Error('MP preference ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return (await r.json()).init_point;
}
async function mpGetPayment(env, id){
  const r = await fetch(`${MP}/v1/payments/${encodeURIComponent(id)}`, { headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN } });
  if (!r.ok) throw new Error('MP payment ' + r.status);
  return r.json();
}
async function mpRefund(env, mpPaymentId, cents, idemKey){
  if (!env.MP_ACCESS_TOKEN) return env.DEV_MODE === '1';
  const r = await fetch(`${MP}/v1/payments/${encodeURIComponent(mpPaymentId)}/refunds`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, 'Content-Type': 'application/json', 'X-Idempotency-Key': idemKey },
    body: JSON.stringify({ amount: cents / 100 })
  });
  return r.ok;
}
async function verifyWebhookSignature(req, env, dataId){
  if (!env.MP_WEBHOOK_SECRET) return true; // sem segredo: a confirmacao continua sendo feita consultando a API do MP
  const sig = req.headers.get('x-signature') || ''; const reqId = req.headers.get('x-request-id') || '';
  const parts = Object.fromEntries(sig.split(',').map(p => p.trim().split('=').map(s => s.trim())));
  if (!parts.ts || !parts.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifest = `id:${id};request-id:${reqId};ts:${parts.ts};`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.MP_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifest)));
  return safeEq([...mac].map(b => b.toString(16).padStart(2, '0')).join(''), parts.v1);
}

// ---------- pagamento confirmado ----------
async function markPaid(env, bookingId, kind, mpPaymentId){
  if ((await env.DB.prepare('SELECT 1 AS x FROM payments WHERE mp_payment_id=?').bind(mpPaymentId).first())) return 'already';
  const b = await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(bookingId).first();
  if (!b) return 'not_found';
  const e = await env.DB.prepare('SELECT * FROM excursions WHERE id=?').bind(b.excursion_id).first();
  const now = nowISO(); let ok = false;
  const hasDeposit = !!(await env.DB.prepare("SELECT 1 AS x FROM payments WHERE booking_id=? AND kind='deposit' AND status='paid'").bind(bookingId).first());
  const revive = to => env.DB.prepare(`UPDATE bookings SET status='${to}' WHERE id=?1 AND status='expired' AND ?3 - ${OCC('?2')} >= seats`).bind(bookingId, b.excursion_id, e.total_seats).run();
  if (kind === 'deposit') {
    if (b.status === 'awaiting_deposit' && ['deposit', 'confirmed'].includes(e.status)) ok = (await env.DB.prepare("UPDATE bookings SET status='deposit_paid' WHERE id=? AND status='awaiting_deposit'").bind(bookingId).run()).meta.changes === 1;
    else if (b.status === 'expired' && ['deposit', 'confirmed'].includes(e.status)) ok = (await revive('deposit_paid')).meta.changes === 1;
  } else if (hasDeposit && e.status === 'confirmed') {
    if (b.status === 'deposit_paid') ok = (await env.DB.prepare("UPDATE bookings SET status='paid' WHERE id=? AND status='deposit_paid'").bind(bookingId).run()).meta.changes === 1;
    else if (b.status === 'expired') ok = (await revive('paid')).meta.changes === 1;
  }
  // pagamento fora das regras (duplicado, sem vaga...) entra como "refund_due": nao conta como recebido e aparece para devolver
  await env.DB.prepare('INSERT INTO payments (id,booking_id,kind,amount_cents,status,mp_payment_id,created_at) VALUES (?,?,?,?,?,?,?)').bind(uid(), bookingId, kind, kind === 'deposit' ? b.deposit_cents : b.balance_cents, ok ? 'paid' : 'refund_due', mpPaymentId, now).run();
  if (!ok) { await env.DB.prepare("UPDATE bookings SET status='refund_needed' WHERE id=? AND status IN ('expired','cancelled','awaiting_deposit','interested')").bind(bookingId).run(); return 'refund_needed'; }
  return 'paid';
}
// devolve ate "limit" pagamentos por chamada (limite de subrequests do Worker)
async function refundBatch(env, rows, limit = 35){
  let done = 0;
  for (const p of rows.slice(0, limit)) {
    const ok = p.mp_payment_id ? await mpRefund(env, p.mp_payment_id, p.amount_cents, 'refund-' + p.id) : env.DEV_MODE === '1';
    await env.DB.prepare('UPDATE payments SET status=?1, refunded_at=?2 WHERE id=?3').bind(ok ? 'refunded' : 'refund_failed', nowISO(), p.id).run();
    if (ok) done++;
  }
  return { done, remaining: Math.max(0, rows.length - limit) };
}
const PAID_ROWS = "p.status IN ('paid','refund_due','refund_failed')";

// ---------- visao do ingresso ----------
async function ticketView(env, b){
  const e = await env.DB.prepare('SELECT * FROM excursions WHERE id=?').bind(b.excursion_id).first();
  const p = await env.DB.prepare('SELECT name FROM passengers WHERE id=?').bind(b.passenger_id).first();
  const pays = (await env.DB.prepare('SELECT kind,amount_cents,status FROM payments WHERE booking_id=?').bind(b.id).all()).results;
  const terms = JSON.parse(b.terms_json || 'null');
  const money = ['deposit', 'balance'].map(k => { const x = pays.find(r => r.kind === k); return { kind: k, cents: k === 'deposit' ? b.deposit_cents : b.balance_cents, status: x ? x.status : 'pending' }; });
  let next = null;
  if (b.status === 'awaiting_deposit' && ['deposit', 'confirmed'].includes(e.status)) next = { kind: 'deposit', cents: b.deposit_cents, due: b.due_at };
  else if (b.status === 'deposit_paid' && e.status === 'confirmed') next = { kind: 'balance', cents: b.balance_cents, due: e.balance_due_date };
  const full = b.status === 'paid' || b.status === 'checked_in';
  return { id: b.id, name: p.name, status: b.status, seats: b.seats, total_cents: b.total_cents, deposit_cents: b.deposit_cents, balance_cents: b.balance_cents, due_at: b.due_at, next, money,
    excursion: { title: e.title, destination: e.destination, date: e.date, departure_time: e.departure_time, meeting_point: e.meeting_point, docs_required: e.docs_required, status: e.status, min_seats: e.min_seats, deposit_deadline: e.deposit_deadline, balance_due_date: e.balance_due_date, balance_days: e.balance_days, deposit_hours: e.deposit_hours },
    organizer: { name: e.organizer_name, contact: e.organizer_contact }, terms, accepted_at: b.accepted_at, accounts: await accountsOf(env, e.id), qr_token: full ? b.qr_token : null };
}
async function loadTicket(env, id, key){
  const b = await env.DB.prepare('SELECT * FROM bookings WHERE id=?').bind(id).first();
  if (!b || !(await safeEq(key || '', b.access_key))) fail(404, 'Ingresso nao encontrado');
  return b;
}

// ---------- handler ----------
async function handle(request, env, url){
  const path = url.pathname, method = request.method; let m;
  const origin = url.origin;

  // ===== publico =====
  if (path === '/api/excursions' && method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT e.id,e.title,e.destination,e.date,e.departure_time,e.meeting_point,e.price_cents,e.total_seats,e.min_seats,e.description,e.image_url,e.docs_required,e.status,e.upfront_pct,e.deposit_hours,e.balance_days,e.organizer_name,e.balance_due_date, ${OCC('e.id')} AS occupied, ${COMMITTED('e.id')} AS committed FROM excursions e WHERE e.status IN ('open','deposit','confirmed') AND e.date >= ?1 AND EXISTS (SELECT 1 FROM cost_items c WHERE c.excursion_id=e.id AND c.kind='planned') ORDER BY e.date ASC`).bind(todayBR()).all();
    const today = todayBR();
    return json(results.map(e => ({ ...e, free: (e.status === 'confirmed' && e.balance_due_date <= today) ? 0 : Math.max(0, e.total_seats - e.occupied) })));
  }

  if ((m = path.match(/^\/api\/excursions\/([\w-]+)\/terms$/)) && method === 'GET') {
    const e = await env.DB.prepare("SELECT * FROM excursions WHERE id=? AND status IN ('open','deposit','confirmed')").bind(m[1]).first();
    if (!e) fail(404, 'Excursao nao encontrada');
    const seats = Math.max(1, Math.min(10, parseInt(url.searchParams.get('seats') || '1', 10) || 1));
    return json({ terms: buildTerms(e, await getCosts(env, e.id), seats), accounts: await accountsOf(env, e.id) });
  }

  // pre-reserva (sem cobranca)
  if ((m = path.match(/^\/api\/excursions\/([\w-]+)\/book$/)) && method === 'POST') {
    const b = await readBody(request); const excId = m[1];
    const name = clean(b.name, 80); let wa = String(b.whatsapp || '').replace(/\D/g, ''); const seats = toInt(b.seats);
    const email = clean(b.email, 120);
    if (name.length < 3) fail(400, 'Informe o nome completo');
    if (wa.length === 10 || wa.length === 11) wa = '55' + wa;
    if (!/^55\d{10,11}$/.test(wa)) fail(400, 'WhatsApp invalido (DDD + numero)');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'E-mail invalido');
    if (!Number.isInteger(seats) || seats < 1 || seats > 10) fail(400, 'Vagas: de 1 a 10');
    if (b.accept_terms !== true) fail(400, 'Leia e aceite o termo de responsabilidade');
    const exc = await env.DB.prepare("SELECT * FROM excursions WHERE id=? AND status IN ('open','deposit','confirmed')").bind(excId).first();
    if (!exc) fail(404, 'Excursao nao encontrada ou encerrada');
    if (exc.status === 'confirmed' && exc.balance_due_date <= todayBR()) fail(409, 'Inscricoes encerradas');
    const costs = await getCosts(env, excId);
    if (!costs.some(c => c.kind === 'planned')) fail(409, 'O organizador ainda nao informou os custos desta excursao');
    const terms = buildTerms(exc, costs, seats);
    const pax = await env.DB.prepare("INSERT INTO passengers (id,name,whatsapp,email,created_at) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(whatsapp) DO UPDATE SET name=excluded.name, email=CASE WHEN excluded.email<>'' THEN excluded.email ELSE passengers.email END RETURNING id")
      .bind(uid(), name, wa, email, nowISO()).first();
    const bookingId = uid(), key = makeKey(), qr = makeToken(), now = nowISO();
    const hold = Math.max(5, Math.min(120, parseInt(env.HOLD_MINUTES || '30', 10)));
    const status = exc.status === 'open' ? 'interested' : 'awaiting_deposit';
    const due = exc.status === 'open' ? null : (exc.status === 'deposit' ? exc.deposit_deadline : new Date(Date.now() + hold * 60e3).toISOString());
    const ins = await env.DB.prepare(`INSERT INTO bookings (id,excursion_id,passenger_id,seats,total_cents,deposit_cents,balance_cents,status,qr_token,access_key,payment_method,observation,due_at,created_at,upfront_pct,terms_json,accepted_at) SELECT ?1,e.id,?3,?4,?12,?13,?14,?15,?5,?6,?7,?8,?9,?10,e.upfront_pct,?11,?10 FROM excursions e WHERE e.id=?2 AND e.status IN ('open','deposit','confirmed') AND e.total_seats - ${OCC('e.id')} >= ?4`)
      .bind(bookingId, excId, pax.id, seats, qr, key, 'pix', clean(b.observation, 200), due, now, JSON.stringify(terms), terms.total_cents, terms.deposit_cents, terms.balance_cents, status).run();
    if (ins.meta.changes !== 1) fail(409, 'Nao ha vagas suficientes');
    return json({ booking_id: bookingId, access_key: key, status, ticket_url: `${origin}/?ticket=${bookingId}.${key}`, total_cents: terms.total_cents, deposit_cents: terms.deposit_cents, balance_cents: terms.balance_cents, due_at: due }, 201);
  }

  if ((m = path.match(/^\/api\/tickets\/([\w-]+)$/)) && method === 'GET') {
    return json(await ticketView(env, await loadTicket(env, m[1], url.searchParams.get('key'))));
  }

  // gerar cobranca (entrada ou saldo) para o passageiro
  if ((m = path.match(/^\/api\/tickets\/([\w-]+)\/pay$/)) && method === 'POST') {
    const body = await readBody(request); const b = await loadTicket(env, m[1], body.key);
    const v = await ticketView(env, b);
    if (!v.next) fail(409, 'Nenhum pagamento disponivel agora');
    if (v.next.kind === 'balance' && v.excursion.balance_due_date < todayBR()) fail(409, 'O prazo do saldo terminou');
    if (!env.MP_ACCESS_TOKEN) { if (env.DEV_MODE === '1') return json({ checkout_url: '', dev: true, kind: v.next.kind, cents: v.next.cents }); fail(503, 'Pagamento ainda nao configurado'); }
    const exc = await env.DB.prepare('SELECT id,title FROM excursions WHERE id=?').bind(b.excursion_id).first();
    try { const link = await mpCreatePreference(env, origin, { id: b.id, seats: b.seats }, exc, v.next.kind, v.next.cents, `${origin}/?ticket=${b.id}.${body.key}`); return json({ checkout_url: link, kind: v.next.kind, cents: v.next.cents }); }
    catch (e) { console.error(e); fail(502, 'Nao foi possivel gerar o pagamento. Tente de novo.'); }
  }

  // desistir sem custo (antes de pagar qualquer coisa)
  if ((m = path.match(/^\/api\/tickets\/([\w-]+)\/cancel$/)) && method === 'POST') {
    const body = await readBody(request); const b = await loadTicket(env, m[1], body.key);
    const r = await env.DB.prepare("UPDATE bookings SET status='cancelled' WHERE id=? AND status IN ('interested','awaiting_deposit')").bind(b.id).run();
    if (r.meta.changes !== 1) fail(409, 'Esta reserva ja tem pagamento. Fale com o organizador.');
    return json({ ok: true });
  }

  if (path === '/api/mp/webhook' && method === 'POST') {
    let body = {}; try { body = await request.json(); } catch {}
    const type = url.searchParams.get('type') || url.searchParams.get('topic') || body.type || body.topic;
    const dataId = String(url.searchParams.get('data.id') || (body.data && body.data.id) || body.id || '');
    if (type !== 'payment' || !dataId) return json({ ok: true });
    if (!(await verifyWebhookSignature(request, env, dataId))) fail(401, 'Assinatura invalida');
    if (!env.MP_ACCESS_TOKEN) return json({ ok: true });
    const pay = await mpGetPayment(env, dataId); // erro => 500 => o Mercado Pago tenta de novo
    const [bid, kind] = String(pay.external_reference || '').split(':');
    if (pay.status === 'approved' && bid && (kind === 'deposit' || kind === 'balance')) {
      const b = await env.DB.prepare('SELECT deposit_cents,balance_cents FROM bookings WHERE id=?').bind(bid).first();
      const expected = b ? (kind === 'deposit' ? b.deposit_cents : b.balance_cents) : -1;
      if (b && pay.currency_id === 'BRL' && Math.round(pay.transaction_amount * 100) === expected) await markPaid(env, bid, kind, String(pay.id));
      else console.error('webhook valor/booking divergente', dataId);
    }
    return json({ ok: true });
  }

  // ===== equipe =====
  if (path.startsWith('/api/staff/') || path.startsWith('/api/admin/')) {
    const role = await roleOf(request, env);
    if (!role) fail(401, 'Acesso negado');
    if (path === '/api/admin/me') return json({ role });

    if (path === '/api/staff/excursions' && method === 'GET') {
      const { results } = await env.DB.prepare("SELECT id,title,destination,date FROM excursions WHERE status='confirmed' ORDER BY date").all();
      return json(results);
    }
    if (path === '/api/staff/checkin' && method === 'POST') {
      const b = await readBody(request); const code = clean(b.qr_token, 30).toUpperCase(); const excId = clean(b.excursion_id, 60);
      const exc = await env.DB.prepare('SELECT status FROM excursions WHERE id=?').bind(excId).first();
      if (!exc) fail(404, 'Excursao nao encontrada');
      if (exc.status !== 'confirmed') fail(409, 'Excursao nao esta confirmada');
      const r = await env.DB.prepare("UPDATE bookings SET status='checked_in', checkin_at=?1, checkin_by=?2 WHERE excursion_id=?3 AND qr_token=?4 AND status='paid'").bind(nowISO(), role, excId, code).run();
      if (r.meta.changes !== 1) {
        const x = await env.DB.prepare('SELECT status FROM bookings WHERE excursion_id=? AND qr_token=?').bind(excId, code).first();
        if (!x) return json({ ok: false, error: 'QR nao encontrado nesta excursao' }, 404);
        if (x.status === 'checked_in') return json({ ok: false, error: 'Este QR ja foi usado' }, 409);
        return json({ ok: false, error: 'Pagamento incompleto (' + x.status + ')' }, 409);
      }
      const bk = await env.DB.prepare('SELECT b.seats,p.name FROM bookings b JOIN passengers p ON p.id=b.passenger_id WHERE b.excursion_id=? AND b.qr_token=?').bind(excId, code).first();
      return json({ ok: true, name: bk.name, seats: bk.seats });
    }

    if (role !== 'admin') fail(403, 'Somente o organizador');

    if (path === '/api/admin/excursions' && method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT e.*, ${OCC('e.id')} AS occupied, ${COMMITTED('e.id')} AS committed, (SELECT COALESCE(SUM(seats),0) FROM offline_sales WHERE excursion_id=e.id) AS offline_seats, (SELECT COALESCE(SUM(seats),0) FROM bookings WHERE excursion_id=e.id AND status='checked_in') AS checked_seats, (SELECT COALESCE(SUM(deposit_cents),0) FROM bookings WHERE excursion_id=e.id AND status='awaiting_deposit') AS pending_deposit_cents, (SELECT COALESCE(SUM(balance_cents),0) FROM bookings WHERE excursion_id=e.id AND status='deposit_paid') AS pending_balance_cents, (SELECT COALESCE(SUM(p.amount_cents),0) FROM payments p JOIN bookings b2 ON b2.id=p.booking_id WHERE b2.excursion_id=e.id AND p.status IN ('refund_due','refund_failed')) AS refund_due_cents FROM excursions e ORDER BY e.date DESC LIMIT 100`).all();
      for (const e of results) {
        const bs = await env.DB.prepare("SELECT b.id,b.seats,b.status,b.checkin_at,b.qr_token,b.access_key,b.due_at,p.name,p.whatsapp, (SELECT COALESCE(SUM(amount_cents),0) FROM payments WHERE booking_id=b.id AND status IN ('refund_due','refund_failed')) AS refund_due FROM bookings b JOIN passengers p ON p.id=b.passenger_id WHERE b.excursion_id=? AND b.status<>'cancelled' ORDER BY b.created_at DESC LIMIT 300").bind(e.id).all();
        e.bookings = bs.results.map(r => ({ id: r.id, name: r.name, whatsapp: r.whatsapp, seats: r.seats, status: r.status, due_at: r.due_at, refund_due: r.refund_due, checkin_at: r.checkin_at, code_hint: r.qr_token.slice(0, 7) + '•••••',
          ticket_url: ['interested', 'awaiting_deposit', 'deposit_paid'].includes(r.status) ? `${origin}/?ticket=${r.id}.${r.access_key}` : null }));
        e.free = Math.max(0, e.total_seats - e.occupied);
        e.costs = await getCosts(env, e.id); e.coverage = coverage(e, e.costs); e.accounts = await accountsOf(env, e.id);
      }
      return json(results);
    }

    if (path === '/api/admin/excursions' && method === 'POST') {
      const b = await readBody(request);
      const title = clean(b.title, 100), dest = clean(b.destination, 100), date = clean(b.date, 10), time = clean(b.departure_time, 5), point = clean(b.meeting_point, 150);
      const price = toInt(b.price_cents), total = toInt(b.total_seats); const min = b.min_seats ? toInt(b.min_seats) : Math.ceil(total * 0.6);
      if (title.length < 3 || !dest || !point) fail(400, 'Preencha titulo, destino e local de embarque');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < addDays(todayBR(), 7)) fail(400, 'A data precisa ser daqui a pelo menos 7 dias (tempo para entrada e saldo)');
      if (!/^\d{2}:\d{2}$/.test(time)) fail(400, 'Hora invalida');
      if (!Number.isInteger(price) || price < 100 || price > 1000000) fail(400, 'Preco invalido');
      if (!Number.isInteger(total) || total < 1 || total > 200) fail(400, 'Vagas: de 1 a 200');
      if (!Number.isInteger(min) || min < 1 || min > total) fail(400, 'Minimo invalido');
      const pct = b.upfront_pct === undefined ? 30 : toInt(b.upfront_pct);
      if (!Number.isInteger(pct) || pct < 10 || pct > 50) fail(400, 'Entrada: de 10% a 50%');
      const depH = b.deposit_hours === undefined ? 48 : toInt(b.deposit_hours), balD = b.balance_days === undefined ? 5 : toInt(b.balance_days);
      if (!Number.isInteger(depH) || depH < 6 || depH > 168) fail(400, 'Prazo da entrada: de 6 a 168 horas');
      if (!Number.isInteger(balD) || balD < 2 || balD > 30) fail(400, 'Saldo: vence de 2 a 30 dias antes da viagem');
      const orgName = clean(b.organizer_name, 100), orgContact = clean(b.organizer_contact, 100), orgDoc = clean(b.organizer_doc, 30);
      if (orgName.length < 3 || orgContact.length < 8) fail(400, 'Informe seu nome (ou empresa) e um contato (WhatsApp) para constar no termo');
      const costsIn = Array.isArray(b.planned_costs) ? b.planned_costs.slice(0, 20) : [];
      const planned = costsIn.map(c => ({ category: CATS.includes(c.category) ? c.category : 'outros', description: clean(c.description, 120) || 'Custo previsto', amount_cents: toInt(c.amount_cents), prepay: c.prepay ? 1 : 0 })).filter(c => Number.isInteger(c.amount_cents) && c.amount_cents > 0 && c.amount_cents <= 100000000);
      if (!planned.length) fail(400, 'Informe ao menos um custo previsto (onibus, combustivel, guia...)');
      const policy = b.noshow_policy === 'retain' ? 'retain' : 'refund_balance';
      const id = uid(), now = nowISO();
      const stmts = [env.DB.prepare('INSERT INTO excursions (id,title,destination,date,departure_time,meeting_point,price_cents,total_seats,min_seats,description,image_url,docs_required,noshow_policy,upfront_pct,deposit_hours,balance_days,organizer_name,organizer_contact,organizer_doc,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .bind(id, title, dest, date, time, point, price, total, min, clean(b.description, 1000), httpsOrEmpty(b.image_url), clean(b.docs_required, 200) || 'RG', policy, pct, depH, balD, orgName, orgContact, orgDoc, 'open', now)];
      for (const c of planned) stmts.push(env.DB.prepare('INSERT INTO cost_items (id,excursion_id,kind,category,description,supplier,amount_cents,prepay,proof_url,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(uid(), id, 'planned', c.category, c.description, '', c.amount_cents, c.prepay, '', now));
      await env.DB.batch(stmts);
      const e = await env.DB.prepare('SELECT * FROM excursions WHERE id=?').bind(id).first();
      return json({ id, min_seats: min, coverage: coverage(e, await getCosts(env, id)) }, 201);
    }

    if ((m = path.match(/^\/api\/admin\/excursions\/([\w-]+)\/(open-deposits|extend|confirm-minimum|cancel|complete|offline)$/)) && method === 'POST') {
      const id = m[1], action = m[2];
      const e = await env.DB.prepare('SELECT * FROM excursions WHERE id=?').bind(id).first();
      if (!e) fail(404, 'Excursao nao encontrada');
      const now = nowISO(), today = todayBR();

      if (action === 'open-deposits') {
        if (e.status !== 'open') fail(409, 'As pre-reservas ja foram encerradas');
        const s = await env.DB.prepare(`SELECT ${OCC('?1')} AS occ`).bind(id).first();
        if (s.occ < e.min_seats) return json({ ok: false, error: `Ainda nao ha vagas reservadas suficientes: ${s.occ} de ${e.min_seats}.` }, 409);
        if (e.date < addDays(today, 6)) fail(409, 'Faltam menos de 6 dias para a viagem: nao ha tempo para entrada e saldo. Cancele ou reagende.');
        const deadline = new Date(Date.now() + e.deposit_hours * 3600e3).toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE excursions SET status='deposit', deposit_deadline=?1 WHERE id=?2").bind(deadline, id),
          env.DB.prepare("UPDATE bookings SET status='awaiting_deposit', due_at=?1 WHERE excursion_id=?2 AND status='interested'").bind(deadline, id)
        ]);
        return json({ ok: true, deadline, message: `Entradas abertas ate ${deadline}. Avise os passageiros pelo WhatsApp.` });
      }

      if (action === 'extend') {
        if (e.status !== 'deposit') fail(409, 'So e possivel estender com as entradas abertas');
        const b = await readBody(request); const h = toInt(b.hours);
        if (!Number.isInteger(h) || h < 1 || h > 168) fail(400, 'Horas: de 1 a 168');
        const base = Math.max(Date.now(), new Date(e.deposit_deadline).getTime());
        const deadline = new Date(base + h * 3600e3).toISOString();
        await env.DB.batch([
          env.DB.prepare('UPDATE excursions SET deposit_deadline=?1 WHERE id=?2').bind(deadline, id),
          env.DB.prepare("UPDATE bookings SET due_at=?1 WHERE excursion_id=?2 AND status='awaiting_deposit'").bind(deadline, id)
        ]);
        return json({ ok: true, deadline });
      }

      if (action === 'confirm-minimum') {
        if (e.status !== 'deposit') fail(409, 'Abra as entradas antes de confirmar');
        const c = await env.DB.prepare(`SELECT ${COMMITTED('?1')} AS c`).bind(id).first();
        if (c.c < e.min_seats) return json({ ok: false, error: `Entradas pagas: ${c.c} de ${e.min_seats}. Estenda o prazo ou cancele (a entrada e devolvida).` }, 409);
        let bd = addDays(e.date, -e.balance_days); const earliest = addDays(today, 3); if (bd < earliest) bd = earliest;
        if (bd >= e.date) fail(409, 'Faltam poucos dias para a viagem: nao ha tempo para cobrar o saldo.');
        await env.DB.batch([
          env.DB.prepare("UPDATE excursions SET status='confirmed', balance_due_date=?1 WHERE id=?2").bind(bd, id),
          env.DB.prepare("UPDATE bookings SET status='expired' WHERE excursion_id=?1 AND status='awaiting_deposit'").bind(id)
        ]);
        return json({ ok: true, balance_due_date: bd, message: `Confirmada com ${c.c} entradas pagas. Saldo vence em ${fmtD(bd)}. Quem nao pagou a entrada perdeu a vaga.` });
      }

      if (action === 'offline') {
        if (!['open', 'deposit', 'confirmed'].includes(e.status)) fail(409, 'Excursao encerrada');
        const b = await readBody(request); const seats = toInt(b.seats); const buyer = clean(b.buyer_name, 80);
        if (!Number.isInteger(seats) || seats < 1 || seats > 50 || !buyer) fail(400, 'Informe comprador e vagas (1 a 50)');
        const r = await env.DB.prepare(`INSERT INTO offline_sales (id,excursion_id,seats,buyer_name,created_at) SELECT ?1,e.id,?3,?4,?5 FROM excursions e WHERE e.id=?2 AND e.total_seats - ${OCC('e.id')} >= ?3`).bind(uid(), id, seats, buyer, now).run();
        if (r.meta.changes !== 1) fail(409, 'Nao ha vagas suficientes');
        return json({ ok: true });
      }

      if (action === 'cancel') {
        if (e.status === 'completed') fail(409, 'Excursao ja concluida');
        await env.DB.batch([
          env.DB.prepare("UPDATE excursions SET status='cancelled' WHERE id=?").bind(id),
          env.DB.prepare("UPDATE bookings SET status='cancelled' WHERE excursion_id=? AND status IN ('interested','awaiting_deposit','expired') AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=bookings.id AND p.status IN ('paid','refund_due','refund_failed'))").bind(id)
        ]);
        const { results } = await env.DB.prepare(`SELECT p.* FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.excursion_id=? AND ${PAID_ROWS}`).bind(id).all();
        const r = await refundBatch(env, results);
        await env.DB.prepare("UPDATE bookings SET status='cancelled' WHERE excursion_id=? AND status NOT IN ('cancelled') AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=bookings.id AND p.status IN ('paid','refund_due','refund_failed'))").bind(id).run();
        return json({ ok: true, refunded: r.done, remaining: r.remaining, message: r.remaining ? 'Aperte Cancelar de novo para devolver o restante.' : 'Cancelada e devolvida.' });
      }

      if (action === 'complete') {
        if (!['confirmed', 'completed'].includes(e.status)) fail(409, 'So e possivel concluir uma excursao confirmada');
        await env.DB.prepare("UPDATE excursions SET status='completed' WHERE id=?").bind(id).run();
        if (e.noshow_policy !== 'refund_balance') return json({ ok: true, message: 'Concluida. Politica: saldo de quem faltou fica retido.' });
        const { results } = await env.DB.prepare(`SELECT p.* FROM payments p JOIN bookings b ON b.id=p.booking_id WHERE b.excursion_id=? AND b.status='paid' AND p.kind='balance' AND ${PAID_ROWS}`).bind(id).all();
        const r = await refundBatch(env, results);
        return json({ ok: true, refunded: r.done, remaining: r.remaining, message: r.remaining ? 'Aperte Concluir de novo para devolver o restante.' : 'Concluida. Saldo de quem faltou devolvido.' });
      }
    }

    if ((m = path.match(/^\/api\/admin\/excursions\/([\w-]+)\/costs$/)) && method === 'POST') {
      const e = await env.DB.prepare('SELECT * FROM excursions WHERE id=?').bind(m[1]).first();
      if (!e) fail(404, 'Excursao nao encontrada');
      const b = await readBody(request); const kind = b.kind === 'paid' ? 'paid' : 'planned';
      const amount = toInt(b.amount_cents), desc = clean(b.description, 120), supplier = clean(b.supplier, 100);
      if (!Number.isInteger(amount) || amount <= 0 || amount > 100000000 || !desc) fail(400, 'Informe descricao e valor');
      const proof = httpsOrEmpty(b.proof_url); const cat = CATS.includes(b.category) ? b.category : 'outros';
      if (kind === 'paid') {
        if (!['confirmed', 'completed'].includes(e.status)) fail(409, 'So e possivel lancar gasto depois de confirmar a excursao');
        if (!supplier) fail(400, 'Informe o fornecedor (quem recebeu o pagamento)');
        const a = await accountsOf(env, e.id);
        if (amount > a.saldo_cents) fail(409, `Gasto maior que o saldo recebido (${brl(a.saldo_cents)}). So da para lancar o que ja entrou.`);
      } else if (!['open', 'deposit', 'confirmed'].includes(e.status)) fail(409, 'Excursao encerrada');
      await env.DB.prepare('INSERT INTO cost_items (id,excursion_id,kind,category,description,supplier,amount_cents,prepay,proof_url,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(uid(), e.id, kind, cat, desc, supplier, amount, b.prepay ? 1 : 0, proof, nowISO()).run();
      return json({ ok: true, coverage: coverage(e, await getCosts(env, e.id)) }, 201);
    }

    // devolver pagamentos fora das regras (duplicados, sem vaga). Com {all:true} devolve tudo da reserva e cancela.
    if ((m = path.match(/^\/api\/admin\/bookings\/([\w-]+)\/refund$/)) && method === 'POST') {
      let b = {}; try { b = await request.json(); } catch {}
      const all = b.all === true;
      const sts = all ? "'paid','refund_due','refund_failed'" : "'refund_due','refund_failed'";
      const { results } = await env.DB.prepare(`SELECT p.* FROM payments p WHERE p.booking_id=? AND p.status IN (${sts})`).bind(m[1]).all();
      const r = await refundBatch(env, results);
      await env.DB.prepare("UPDATE bookings SET status='cancelled' WHERE id=?1 AND (status='refund_needed' OR ?2=1) AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=bookings.id AND p.status IN ('paid','refund_due','refund_failed'))").bind(m[1], all ? 1 : 0).run();
      return json({ ok: true, refunded: r.done, remaining: r.remaining });
    }

    // so em teste local (DEV_MODE=1): simula pagamento aprovado (?kind=deposit|balance)
    if ((m = path.match(/^\/api\/admin\/bookings\/([\w-]+)\/mark-paid$/)) && method === 'POST') {
      if (env.DEV_MODE !== '1') fail(404, 'Rota inexistente');
      const kind = url.searchParams.get('kind') === 'balance' ? 'balance' : 'deposit';
      return json({ result: await markPaid(env, m[1], kind, 'dev-' + uid()) });
    }
  }
  return fail(404, 'Rota inexistente');
}

export default {
  async fetch(request, env){
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    try { return await handle(request, env, url); }
    catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e); return json({ error: 'Erro interno' }, 500);
    }
  },
  // a cada 15 min: quem perdeu o prazo perde a vaga (so em excursoes ja confirmadas)
  async scheduled(event, env){
    await env.DB.prepare("UPDATE bookings SET status='expired' WHERE status='awaiting_deposit' AND due_at<=?1 AND excursion_id IN (SELECT id FROM excursions WHERE status='confirmed')").bind(nowISO()).run();
    await env.DB.prepare("UPDATE bookings SET status='expired' WHERE status='deposit_paid' AND excursion_id IN (SELECT id FROM excursions WHERE status='confirmed' AND balance_due_date < ?1)").bind(todayBR()).run();
  }
};
