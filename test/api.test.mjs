
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import worker from '../worker.mjs';
const DBF = '/tmp/t.db'; if (fs.existsSync(DBF)) fs.unlinkSync(DBF);
function run(qs){ const o = JSON.parse(execFileSync('python3', ['test/bridge.py', DBF], { input: JSON.stringify(qs) }).toString()); if (o.error) throw new Error(o.error + ' :: ' + qs.map(q=>q.sql).join(' | ').slice(0,300)); return o.results; }
const q = (sql, params=[]) => run([{sql,params}])[0].rows;
function stmt(sql){ return { sql, params: [], bind(...p){ this.params = p; return this; },
  async run(){ const r = run([{sql:this.sql,params:this.params}])[0]; return { meta: { changes: r.changes } }; },
  async first(){ return run([{sql:this.sql,params:this.params}])[0].rows[0] ?? null; },
  async all(){ return { results: run([{sql:this.sql,params:this.params}])[0].rows }; } }; }
const DB = { prepare: stmt, async batch(list){ return run(list.map(s=>({sql:s.sql,params:s.params}))).map(x=>({meta:{changes:x.changes}})); } };
const env = { DB, ADMIN_TOKEN:'adm123', STAFF_TOKEN:'staff1', DEV_MODE:'1', HOLD_MINUTES:'30' };
run(fs.readFileSync('schema.sql','utf8').split('\n').filter(l=>!l.trim().startsWith('--')).join('\n').split(';').map(s=>s.trim()).filter(Boolean).map(s=>({sql:s,params:[]})));
let bad=0; const ok=(c,msg)=>{ if(!c){ bad++; console.log('FAIL:',msg);} else console.log('ok  :',msg); };
async function call(method, path, body, tok){ const h={'Content-Type':'application/json'}; if(tok) h.Authorization='Bearer '+tok;
  if(body && path.endsWith('/book') && body.accept_terms===undefined) body={...body,accept_terms:true};
  const r = await worker.fetch(new Request('https://x.test'+path,{method,headers:h,body:body?JSON.stringify(body):undefined}),env); return { s:r.status, d:await r.json() }; }
const A='adm123', S='staff1';
const day = n => new Date(Date.now() - 3*3600e3 + n*86400e3).toISOString().slice(0,10);
const base={title:'Bate e volta Aparecida',destination:'Aparecida - SP',date:day(20),departure_time:'06:00',meeting_point:'Praca',price_cents:12000,total_seats:5,upfront_pct:40,organizer_name:'Joao Turismo',organizer_contact:'11999990000',planned_costs:[{category:'onibus',description:'Sinal do onibus',amount_cents:14000,prepay:true},{category:'guia',description:'Guia',amount_cents:8000,prepay:false}]};
const mk = over => call('POST','/api/admin/excursions',{...base,...over},A);
const book = async (ex,name,wa,seats=1) => (await call('POST',`/api/excursions/${ex}/book`,{name,whatsapp:wa,seats})).d;
const pay = async (b,kind='deposit') => (await call('POST',`/api/admin/bookings/${b.booking_id}/mark-paid?kind=${kind}`,null,A)).d.result;
const tk = async b => (await call('GET',`/api/tickets/${b.booking_id}?key=${b.access_key}`)).d;
const qrOf = b => q('SELECT qr_token FROM bookings WHERE id=?',[b.booking_id])[0].qr_token;
const excStatus = id => q('SELECT status FROM excursions WHERE id=?',[id])[0].status;
const bkStatus = b => q('SELECT status FROM bookings WHERE id=?',[b.booking_id])[0].status;

let r = await call('POST','/api/admin/excursions',base); ok(r.s===401,'criar sem token = 401');
r = await mk({date:day(3)}); ok(r.s===400,'data com menos de 7 dias rejeitada');
r = await mk({upfront_pct:60}); ok(r.s===400,'entrada acima de 50% rejeitada');
r = await mk({organizer_name:''}); ok(r.s===400,'sem identificacao do organizador rejeitado');
r = await mk({planned_costs:[]}); ok(r.s===400,'sem custos previstos rejeitado');
r = await mk({image_url:'javascript:x'}); ok(r.s===400,'foto nao-https rejeitada');
r = await mk({upfront_pct:30}); ok(r.s===201 && r.d.coverage.warnings.length===1 && r.d.coverage.suggested_pct===40,'aviso: entrada 30% nao cobre custos antecipados, sugere 40%');
const EXW=r.d.id;
r = await mk(); ok(r.s===201 && r.d.coverage.warnings.length===0 && r.d.min_seats===3,'40% cobre os custos, sem aviso'); const EX=r.d.id;
r = await call('GET',`/api/excursions/${EX}/terms?seats=1`); const T=r.d.terms;
ok(T.deposit_cents===4800 && T.balance_cents===7200 && JSON.stringify(T).includes('SEM cobranca') && JSON.stringify(T).includes('perde a vaga'),'termo 40/60 explica pre-reserva sem cobranca e perda da vaga');
r = await call('POST',`/api/excursions/${EX}/book`,{name:'Gil Mota',whatsapp:'11955554441',seats:1,accept_terms:false}); ok(r.s===400,'sem aceitar o termo = 400');
r = await call('POST',`/api/excursions/${EX}/book`,{name:'X',whatsapp:'123',seats:1}); ok(r.s===400,'validacao de nome/whatsapp');
const solo = await book(EXW,'Solo Reis','11900000009',1);
r = await call('POST',`/api/admin/excursions/${EXW}/open-deposits`,null,A); ok(r.s===409,'nao abre entradas com 1 reserva (minimo 3)');
const ana=await book(EX,'Ana Souza','11999990001',2), bru=await book(EX,'Bruno Lima','11999990002',2), car=await book(EX,'Carla Dias','11999990003',1);
ok(ana.status==='interested' && ana.deposit_cents===9600 && ana.balance_cents===14400,'pre-reserva sem cobranca: entrada 9600 + saldo 14400');
r = await call('POST',`/api/excursions/${EX}/book`,{name:'Dani Reis',whatsapp:'11988887777',seats:1}); ok(r.s===409,'lotado (reservas seguram vaga) = 409');
let t = await tk(ana); ok(t.next===null && t.qr_token===null,'pre-reserva: nada a pagar e sem QR');
r = await call('POST',`/api/tickets/${ana.booking_id}/pay`,{key:ana.access_key}); ok(r.s===409,'nao gera cobranca antes de abrir as entradas');
r = await call('POST',`/api/admin/excursions/${EX}/confirm-minimum`,null,A); ok(r.s===409,'nao confirma antes de abrir entradas');
r = await call('POST',`/api/admin/excursions/${EX}/open-deposits`,null,A); ok(r.s===200,'entradas abertas (5 vagas reservadas >= 3)');
t = await tk(ana); ok(t.status==='awaiting_deposit' && t.next.kind==='deposit' && t.next.cents===9600 && !!t.next.due,'passageiro ve entrada de R$ 96,00 e prazo');
r = await call('POST',`/api/tickets/${ana.booking_id}/pay`,{key:'errada'}); ok(r.s===404,'chave errada nao gera cobranca');
r = await call('POST',`/api/tickets/${ana.booking_id}/pay`,{key:ana.access_key}); ok(r.s===200 && r.d.kind==='deposit' && r.d.cents===9600,'gera cobranca da entrada (dev)');
ok(await pay(ana)==='paid','Ana pagou a entrada'); ok(await pay(ana)==='refund_needed' && q("SELECT COUNT(*) c FROM payments WHERE booking_id=? AND status='refund_due'",[ana.booking_id])[0].c===1,'pagamento em duplicidade vira refund_due (nao conta como recebido)');
r = await call('POST',`/api/admin/excursions/${EX}/confirm-minimum`,null,A); ok(r.s===409 && /2 de 3/.test(r.d.error),'so 2 vagas com entrada: nao confirma: '+r.d.error);
r = await call('POST',`/api/admin/excursions/${EX}/extend`,{hours:24},A); ok(r.s===200,'estende o prazo em 24h');
ok(await pay(bru)==='paid','Bruno pagou a entrada');
r = await call('POST',`/api/admin/excursions/${EX}/confirm-minimum`,null,A); ok(r.s===200 && !!r.d.balance_due_date,'4 vagas com entrada >= 3: confirmada, saldo vence '+r.d.balance_due_date);
ok(bkStatus(car)==='expired','Carla (sem entrada) perdeu a vaga');
r = await call('POST',`/api/admin/excursions/${EX}/costs`,{kind:'paid',description:'Sinal',supplier:'Viacao X',amount_cents:20000},A); ok(r.s===409,'gasto acima do recebido (19200) bloqueado');
r = await call('POST',`/api/admin/excursions/${EX}/costs`,{kind:'paid',category:'onibus',description:'Sinal do onibus',supplier:'Viacao X',amount_cents:14000,proof_url:'https://x.test/c.pdf'},A); ok(r.s===201,'gasto dentro do recebido aceito');
r = await call('POST',`/api/admin/excursions/${EX}/costs`,{kind:'paid',description:'Outro',supplier:'Y',amount_cents:6000},A); ok(r.s===409,'saldo restante (5200) nao cobre 6000');
t = await tk(ana); ok(t.status==='deposit_paid' && t.next.kind==='balance' && t.next.cents===14400 && t.qr_token===null && t.accounts.recebido_cents===19200 && t.accounts.items[0].supplier==='Viacao X','Ana: deve saldo, sem QR; ve prestacao de contas');
r = await call('POST',`/api/staff/checkin`,{excursion_id:EX,qr_token:qrOf(ana)},S); ok(r.s===409 && /incompleto/.test(r.d.error),'check-in bloqueado sem saldo pago');
ok(await pay(ana,'balance')==='paid','Ana pagou o saldo');
t = await tk(ana); ok(/^EXC-/.test(t.qr_token) && t.status==='paid','QR aparece so com tudo pago');
r = await call('POST',`/api/staff/checkin`,{excursion_id:EX,qr_token:qrOf(ana).toLowerCase()},S); ok(r.s===200 && r.d.name==='Ana Souza','check-in da Ana');
r = await call('POST',`/api/staff/checkin`,{excursion_id:EX,qr_token:qrOf(ana)},S); ok(r.s===409,'QR reutilizado bloqueado');
r = await call('POST',`/api/admin/excursions/${EX}/confirm-minimum`,null,S); ok(r.s===403,'staff nao confirma excursao');
// saldo vencido
q('UPDATE excursions SET balance_due_date=? WHERE id=?',[day(-1),EX]);
await worker.scheduled({},env); ok(bkStatus(bru)==='expired','cron: Bruno nao pagou o saldo no prazo e perdeu a vaga');
r = await call('POST',`/api/excursions/${EX}/book`,{name:'Eva Prado',whatsapp:'11977776666',seats:1}); ok(r.s===409,'inscricoes encerradas apos o prazo do saldo');
ok(await pay(bru,'balance')==='paid' && bkStatus(bru)==='paid','saldo atrasado com vaga livre reativa a reserva');
r = await call('POST',`/api/admin/excursions/${EX}/complete`,null,A); ok(r.s===200 && r.d.refunded===1,'concluir devolve o saldo de quem pagou e faltou (Bruno): '+JSON.stringify(r.d));
ok(q("SELECT status FROM payments WHERE booking_id=? AND kind='balance'",[bru.booking_id])[0].status==='refunded' && q("SELECT status FROM payments WHERE booking_id=? AND kind='balance'",[ana.booking_id])[0].status==='paid','saldo de quem embarcou segue pago');
// cancelar com devolucao
r = await mk(); const EX2=r.d.id; const p=[]; for (const [n,w] of [['P Um','11911110001'],['P Dois','11911110002'],['P Tres','11911110003']]) p.push(await book(EX2,n,w,1));
await call('POST',`/api/admin/excursions/${EX2}/open-deposits`,null,A); await pay(p[0]); await pay(p[1]);
r = await call('POST',`/api/admin/excursions/${EX2}/cancel`,null,A); ok(r.s===200 && r.d.refunded===2 && excStatus(EX2)==='cancelled' && bkStatus(p[2])==='cancelled','cancelar devolve as entradas pagas e encerra as demais');
// desistir sem custo
r = await mk(); const EX3=r.d.id; const g=await book(EX3,'Gil Mota','11955554441',1);
r = await call('POST',`/api/tickets/${g.booking_id}/cancel`,{key:g.access_key}); ok(r.s===200 && bkStatus(g)==='cancelled','passageiro desiste da pre-reserva sem custo');
// pagou depois de perder a vaga, sem vaga => refund_needed
r = await mk({total_seats:3,min_seats:2}); const EX4=r.d.id; const q4=[]; for (const [n,w] of [['Q Um','11922220001'],['Q Dois','11922220002'],['Q Tres','11922220003']]) q4.push(await book(EX4,n,w,1));
await call('POST',`/api/admin/excursions/${EX4}/open-deposits`,null,A); await pay(q4[0]); await pay(q4[1]);
r = await call('POST',`/api/admin/excursions/${EX4}/confirm-minimum`,null,A); ok(r.s===200 && bkStatus(q4[2])==='expired','excursao 2 vagas confirmada; terceiro perdeu a vaga');
const novo = await book(EX4,'Novo Pax','11922220004',1); ok(novo.status==='awaiting_deposit','novo passageiro apos confirmar ja entra pagando entrada');
ok(await pay(q4[2])==='refund_needed' && bkStatus(q4[2])==='refund_needed','pagou entrada depois de perder a vaga e sem vaga livre: marcado para devolver');
r = await call('POST',`/api/admin/bookings/${q4[2].booking_id}/refund`,{},A); ok(r.d.refunded===1 && bkStatus(q4[2])==='cancelled','devolucao individual');
r = await call('POST',`/api/admin/bookings/${ana.booking_id}/refund`,{},A); ok(r.d.refunded===1 && bkStatus(ana)==='checked_in','devolve so o pagamento duplicado da Ana, sem cancelar a reserva');
q("UPDATE bookings SET due_at='2000-01-01T00:00:00.000Z' WHERE id=?",[novo.booking_id]); await worker.scheduled({},env); ok(bkStatus(novo)==='expired','cron: entrada nao paga no prazo (apos confirmar) libera a vaga');
r = await call('GET','/api/excursions'); ok(Array.isArray(r.d) && r.d.every(x=>x.status!=='cancelled'),'lista publica sem excursoes canceladas');
r = await call('GET','/api/admin/excursions',null,A); ok(r.s===200 && r.d.find(x=>x.id===EX).accounts.recebido_cents>0 && r.d[0].bookings.every(b=>!('qr_token' in b)),'admin lista sem expor QR');
console.log(bad? bad+' FALHAS':'TUDO OK');
