import { criarApp } from "./app.js";
import { config } from "./config.js";

// O Railway manda a porta em PORT, mas o endereço público pode ter sido criado apontando
// para a 3000. Escutar nas duas evita o "Application failed to respond" quando elas diferem.
const portas = [...new Set([config.porta, 3000])];
const app = criarApp();
for (const porta of portas) {
  app
    .listen(porta, "0.0.0.0", () => {
      console.log(`[nfse] no ar na porta ${porta}${config.chaveApi ? "" : " (SEM chave: todo pedido será recusado)"}`);
    })
    .on("error", (erro: NodeJS.ErrnoException) => {
      // Só a porta principal é obrigatória.
      if (porta === config.porta) throw erro;
      console.warn(`[nfse] porta ${porta} indisponível (${erro.code}); seguindo só na ${config.porta}`);
    });
}
