// Repassa tudo que chega em /api/* para o Worker privado (service binding "API").
// O endereco publico continua sendo o do Pages; o Worker fica nos bastidores.
export const onRequest = ctx => ctx.env.API.fetch(ctx.request);
