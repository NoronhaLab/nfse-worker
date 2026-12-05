import { timingSafeEqual, createHash } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { abrirCertificado, exigirCertificadoValido } from "./certificado.js";
import { config, lerAmbiente } from "./config.js";
import { montarDps, type PedidoDeEmissao } from "./dps.js";
import { ErroDePedido } from "./erros.js";
import { cancelarNota, transmitirDps } from "./sefin.js";

const VERSAO = "1.0.5";

const resumo = (texto: string) => createHash("sha256").update(texto).digest();

/** Só passa quem manda a chave certa. Sem chave configurada, ninguém passa. */
function exigirChave(req: Request, res: Response, next: NextFunction) {
  if (!config.chaveApi) {
    res.status(503).json({ success: false, error: "Serviço sem chave configurada. Defina NFSE_WORKER_API_KEY." });
    return;
  }
  const recebida = String(req.header("x-api-key") ?? "");
  if (!recebida || !timingSafeEqual(resumo(recebida), resumo(config.chaveApi))) {
    res.status(401).json({ success: false, error: "Chave de acesso inválida." });
    return;
  }
  next();
}

type Rota = (req: Request) => Promise<Record<string, unknown>>;

const responder = (rota: Rota) => async (req: Request, res: Response) => {
  try {
    res.json({ success: true, ...(await rota(req)) });
  } catch (e) {
    if (e instanceof ErroDePedido) {
      // Recusa de negócio (dado faltando, rejeição ou falha da Sefin) responde 200 com success:false:
      // o app repassa o status do worker, e com 4xx a tela mostraria só "erro" sem o motivo.
      const status = e.status === 401 || e.status === 503 ? e.status : 200;
      res.status(status).json({ success: false, error: e.message, ...(e.detalhes ? { detalhes: e.detalhes } : {}) });
      return;
    }
    // Nunca devolve nem registra o corpo do pedido: ele carrega o certificado e a senha.
    console.error("[nfse] falha inesperada:", (e as Error).message);
    res.status(500).json({ success: false, error: "Falha interna no serviço de emissão." });
  }
};

export function criarApp() {
  const app = express();
  app.disable("x-powered-by");

  // Aberto de propósito: é o teste de "está no ar" da hospedagem e da tela de configuração.
  app.get("/health", (_req, res) => {
    // "status" e "version" são os campos que a tela de configuração do app confere.
    res.set("Access-Control-Allow-Origin", "*").json({ status: "ok", version: VERSAO, ok: true, servico: "nfse-worker", chaveConfigurada: Boolean(config.chaveApi) });
  });

  app.use(express.json({ limit: "2mb" }));
  app.use(exigirChave);

  app.post("/status", responder(async (req) => {
    const cert = abrirCertificado(req.body?.certBase64, req.body?.certPassword);
    return {
      data: {
        cnpj: cert.cnpj,
        razaoSocial: cert.razaoSocial,
        expiresAt: cert.expiraEm.toISOString(),
        validDays: cert.diasDeValidade,
      },
    };
  }));

  app.post("/emit", responder(async (req) => {
    const pedido = (req.body ?? {}) as PedidoDeEmissao & { certBase64?: string; certPassword?: string };
    const ambiente = lerAmbiente(pedido.ambiente);
    const cert = abrirCertificado(pedido.certBase64, pedido.certPassword);
    exigirCertificadoValido(cert);
    const dps = await montarDps(pedido, ambiente, cert.cnpj);
    const nota = await transmitirDps(dps.xml, cert, ambiente);
    return { idDPS: dps.id, chaveAcesso: nota.chaveAcesso, dpsXml: nota.dpsXmlAssinado, nfseXml: nota.nfseXml, ambiente };
  }));

  app.post("/cancel", responder(async (req) => {
    const ambiente = lerAmbiente(req.body?.ambiente);
    const cert = abrirCertificado(req.body?.certBase64, req.body?.certPassword);
    exigirCertificadoValido(cert);
    return { ...(await cancelarNota(req.body ?? {}, cert, ambiente)), ambiente };
  }));

  app.use((_req, res) => res.status(404).json({ success: false, error: "Rota não encontrada." }));
  app.use((erro: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    const grande = erro.type === "entity.too.large";
    res.status(grande ? 413 : 400).json({ success: false, error: grande ? "Pedido grande demais." : "Pedido inválido (JSON)." });
  });
  return app;
}
