# Vaga Segura (app de excursoes)

App para quem organiza e para quem procura excursao. Um unico Worker na Cloudflare serve o site (`public/`) e a API (`/api/*`), com banco D1.

## Fluxo "confirma primeiro, cobra depois"

1. **Pre-reserva sem cobranca.** O passageiro le o termo de responsabilidade, aceita e garante a vaga. Pode desistir sem custo.
2. **Entradas abertas.** Com vagas reservadas >= minimo, o organizador abre as entradas. Cada passageiro tem X horas (padrao 48h) para pagar a entrada (10% a 50%, padrao 30%). O app gera os links de aviso por WhatsApp.
3. **Confirmacao.** Com o minimo de vagas **com entrada paga**, o organizador confirma. Quem nao pagou perde a vaga (nada foi cobrado). Se nao chegar ao minimo: estende o prazo ou cancela e devolve as entradas.
4. **Saldo.** Depois de confirmada, o saldo vence Y dias antes da viagem (padrao 5). Quem nao paga perde a vaga; a entrada nao e devolvida (cobre custos assumidos, e isso consta no termo).
5. **Embarque.** So quem pagou tudo recebe o QR. O check-in valida o QR uma unica vez. Quem pagou tudo e faltou tem o saldo devolvido (ou retido, conforme a politica escolhida na criacao e escrita no termo).

O dinheiro de cada pagamento vai **direto para a conta Mercado Pago do organizador**. O app nao segura nem bloqueia saldo: a protecao do passageiro vem de ele so pagar depois que a viagem esta confirmada, do termo, da prestacao de contas e do reembolso de 100% se a excursao for cancelada.

## Protecao dos dois lados

- **Aviso ao organizador** quando a entrada no minimo de vagas nao cobre os custos antes da viagem (com percentual sugerido) e quando o minimo nao cobre o custo total (ponto de equilibrio).
- **Termo de responsabilidade** gravado com data e hora do aceite: quem e o organizador (nome, contato, documento), como o valor e dividido, quando cada cobranca acontece, para que a entrada sera usada, cancelamento, devolucao e falta. Pode ser salvo/impresso em PDF pelo ingresso. Revise o texto com um advogado (`buildTerms` em `worker.js`).
- **Onde esta meu dinheiro**: o ingresso mostra o status da entrada e do saldo.
- **Prestacao de contas**: o organizador lanca cada gasto (fornecedor, valor, comprovante) e o passageiro ve no ingresso. O app nao deixa lancar gasto acima do total ja recebido, nem antes de confirmar a excursao.
- **Pagamento fora das regras** (duplicado, depois de perder a vaga sem haver vaga livre) vira "a devolver" e aparece para o organizador devolver com um clique, sem contar como recebido.
- Excursoes so aparecem para venda com custos previstos informados.

## Arquitetura (o Worker fica nos bastidores)

```
cliente -> https://NOME.pages.dev  (site + pasta site/functions)
                |  /api/*  (service binding "API")
                v
          Worker privado "vaga-segura-api" (sem URL publica) -> banco D1
```

- `site/` = projeto **Pages** (o que o publico acessa; depois voce liga seu dominio proprio aqui).
- raiz = **Worker privado** da API (`workers_dev = false`): so o Pages consegue chamar.
- O Mercado Pago chama `https://SEU-ENDERECO-PAGES/api/mp/webhook`, que o Pages repassa ao Worker.

## Passo a passo

1. Banco (uma vez): `npx wrangler d1 create excursao-db` (ou crie no painel), coloque o `database_id` no `wrangler.toml` da raiz e rode `npm run db:remote`.
2. Segredos do Worker: `npx wrangler secret put ADMIN_TOKEN` (e `STAFF_TOKEN`, `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`).
3. Publique o Worker privado (na raiz do repositorio): `npx wrangler deploy`.
4. Pages (painel Cloudflare, Workers & Pages > seu projeto Pages > Settings):
   - Build: **Root directory** = `site`, **Build command** vazio, **Build output directory** = `public`.
   - Confira que o `name` em `site/wrangler.toml` e igual ao nome do projeto Pages.
   - Faca um novo deploy (push no Git).
5. Teste `https://NOME.pages.dev`: a aba Organizador deve aceitar seu `ADMIN_TOKEN`.
6. Dominio proprio (opcional): projeto Pages > Custom domains.
7. No painel do Mercado Pago (Webhooks), cadastre `https://SEU-ENDERECO/api/mp/webhook`, evento **Pagamentos**.

Se o Pages mostrar erro 500/1101 nas chamadas `/api`, o Worker `vaga-segura-api` ainda nao foi publicado ou o nome do service binding nao confere.

## Testar sem Mercado Pago

```
cp .dev.vars.example .dev.vars
npm run db:local
npm run dev
```

Com `DEV_MODE=1` nao ha cobranca real e existe `POST /api/admin/bookings/:id/mark-paid?kind=deposit|balance` para simular o pagamento. **Nunca use DEV_MODE em producao.**

`npm test` roda 53 verificacoes da API contra um SQLite real (Node 20+ e python3). As telas (`site/public/app.js`) tiveram so checagem de sintaxe: teste no navegador antes de publicar.

## Git

```
git init && git add . && git commit -m "excursao app v3"
git branch -M main
git remote add origin https://github.com/SEU-USUARIO/excursao-app.git
git push -u origin main
```
Use repositorio privado. `.dev.vars` ja esta no `.gitignore`. O projeto Pages faz deploy automatico a cada push; o Worker privado se publica com `npx wrangler deploy`.

## Seguranca

- `/api/admin/*` exige `ADMIN_TOKEN`; `/api/staff/*` aceita tambem `STAFF_TOKEN` (so check-in). Comparacao em tempo constante.
- O QR so existe para reservas totalmente pagas e vale uma vez; o admin ve so o inicio do codigo. Ingresso acessado por link com chave secreta (o link vai pelo WhatsApp do organizador ao passageiro: trate-o como senha).
- Vagas reservadas de forma atomica no banco. Webhook confere valor, moeda e assinatura.
- Site sem `innerHTML` com dado nao tratado, CSP restritiva em `site/public/_headers`, sem CORS aberto.
- O gerador de QR vem do jsDelivr (`qrcode-generator@1.4.4`). Para independencia total, baixe para `site/public/vendor/qrcode.js`, ajuste o `src` em `site/public/app.js` e retire o dominio da CSP em `site/public/_headers`.

## Limites conhecidos

- Os avisos aos passageiros sao links de WhatsApp (wa.me) gerados no painel; nao ha envio automatico nem e-mail. Lista de espera nao existe: vaga liberada volta a ficar disponivel para novas reservas.
- Cancelar/concluir devolve ate 35 pagamentos por clique (limite de subrequests do Worker); aperte de novo se aparecer "restante".
- O cron a cada 15 min tira a vaga de quem perdeu o prazo (so em excursoes ja confirmadas).
- Sem limite de tentativas no login do admin: use codigo longo e, se quiser, Cloudflare Rate Limiting/Turnstile.
- Futuro: split com custodia do Mercado Pago, se voce quiser reter parte do valor de verdade.
