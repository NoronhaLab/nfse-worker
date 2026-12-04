import { criarApp } from "./app.js";
import { config } from "./config.js";

criarApp().listen(config.porta, () => {
  console.log(`[nfse] no ar na porta ${config.porta}${config.chaveApi ? "" : " (SEM chave: todo pedido será recusado)"}`);
});
