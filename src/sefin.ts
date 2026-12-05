import { createEventRequest, serializeEventRequest } from "nfse-js/events";
import { createPkcs12Signer, signDpsXml, signEventRequestXml, NATIONAL_NFSE_XMLDSIG_PROFILE } from "nfse-js/signing";
import { createNodeHttpTransport, createSefinClient, gzipBase64XmlJsonPayload } from "nfse-js/transport";
import type { Certificado } from "./certificado.js";
import { config, type Ambiente } from "./config.js";
import { agoraEmBrasilia } from "./dps.js";
import { comDestinatario } from "./leiaute.js";
import { ErroDePedido } from "./erros.js";

const PERFIL_SHA1 = {
  ...NATIONAL_NFSE_XMLDSIG_PROFILE,
  signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1",
  digestAlgorithm: "http://www.w3.org/2000/09/xmldsig#sha1",
};

function cliente(cert: Certificado, ambiente: Ambiente) {
  // O mesmo certificado A1 assina o XML e identifica a conexão (TLS mútuo).
  const transporte = createNodeHttpTransport({ tls: { pfx: cert.pfx, passphrase: cert.senha } });
  return createSefinClient({
    environment: ambiente === "producao" ? "production" : "restricted-production",
    transport: transporte,
    timeoutMs: config.tempoLimiteMs,
  });
}

interface Resposta {
  status: number;
  payload: {
    kind: "success" | "rejection";
    raw: unknown;
    documents?: ReadonlyArray<{ parsed: { kind: string; originalXml: string; document?: unknown } }>;
  };
}

function campo(raw: unknown, nome: string): string | null {
  if (raw && typeof raw === "object" && nome in (raw as object)) {
    const v = (raw as Record<string, unknown>)[nome];
    return typeof v === "string" && v ? v : null;
  }
  return null;
}

/** Junta as mensagens de rejeição da Sefin num texto que a pessoa consegue ler. */
export function motivoDaRejeicao(raw: unknown, status: number): string {
  const achados: string[] = [];
  const visitar = (no: unknown) => {
    if (!no || typeof no !== "object") return;
    if (Array.isArray(no)) return no.forEach(visitar);
    const o = no as Record<string, unknown>;
    const codigo = o.Codigo ?? o.codigo;
    const descricao = o.Descricao ?? o.descricao ?? o.mensagem ?? o.Mensagem;
    if (typeof descricao === "string" && descricao.trim()) {
      const extra = o.Complemento ?? o.complemento;
      achados.push([codigo, descricao, extra].filter((x) => typeof x === "string" && x).join(" · "));
    }
    Object.values(o).forEach(visitar);
  };
  visitar(raw);
  if (achados.length) return [...new Set(achados)].join(" | ");
  if (typeof raw === "string" && raw.trim()) return raw.trim().slice(0, 500);
  return `A Sefin Nacional recusou o pedido (HTTP ${status}).`;
}

function traduzirFalha(e: unknown): never {
  if (e instanceof ErroDePedido) throw e;
  const erro = e as Error & { code?: string; status?: number; cause?: { code?: string } };
  const codigo = erro.code ?? erro.cause?.code ?? "";
  if (/ERR_OSSL|PKCS12|mac verify|bad decrypt/i.test(`${codigo} ${erro.message}`)) {
    throw new ErroDePedido("A Sefin não aceitou o certificado. Confira o arquivo .pfx e a senha.", 400);
  }
  throw new ErroDePedido(`Não foi possível falar com a Sefin Nacional: ${erro.message}`, 502);
}

type Perfil = "sha256" | "sha1";

// O que a Sefin aceitou nesta execução. Evita repetir a tentativa recusada a cada nota.
const aceito: { perfil?: Perfil; indDest?: boolean } = {};
const perfilInicial = (): Perfil => aceito.perfil ?? (config.assinatura === "sha1" ? "sha1" : "sha256");
const outro = (p: Perfil): Perfil => (p === "sha256" ? "sha1" : "sha256");

/** Só o certificado do titular em KeyInfo, sem a cadeia da autoridade certificadora. */
function assinanteDoTitular(cert: Certificado) {
  const completo = createPkcs12Signer(cert.pfx, { password: cert.senha });
  return { ...completo, certificateChainPem: [completo.certificateChainPem[0]] as [string] };
}

export interface NotaEmitida {
  chaveAcesso: string | null;
  nfseXml: string | null;
  dpsXmlAssinado: string;
}

/**
 * Assina a DPS do jeito que a Sefin confere: só o certificado do titular em KeyInfo (sem a cadeia
 * da autoridade certificadora) e a assinatura colada em infDPS, sem quebra de linha no meio.
 */
export async function assinarDps(xml: string, cert: Certificado, perfil: "sha256" | "sha1"): Promise<string> {
  const assinado = await signDpsXml(xml, assinanteDoTitular(cert), perfil === "sha1" ? { profile: PERFIL_SHA1 } : {});
  return assinado.replace(/<\/infDPS>\s+<Signature/, "</infDPS><Signature");
}

export async function transmitirDps(xml: string, cert: Certificado, ambiente: Ambiente): Promise<NotaEmitida> {
  const enviar = async (documento: string, perfil: "sha256" | "sha1") => {
    try {
      const assinado = await assinarDps(documento, cert, perfil);
      const resposta = (await cliente(cert, ambiente).submitDps(gzipBase64XmlJsonPayload(assinado, config.campoDps))) as unknown as Resposta;
      return { assinado, resposta };
    } catch (e) {
      return traduzirFalha(e);
    }
  };
  const recusada = (r: Resposta) => r.payload.kind !== "success" || r.status >= 400;
  const motivo = (r: Resposta) => (recusada(r) ? motivoDaRejeicao(r.payload.raw, r.status) : "");

  // Recusa por esquema ou por assinatura acontece antes de a nota existir, então tentar a outra
  // forma não duplica nada. São duas dúvidas: indDest em infDPS (pacote de esquemas de 24/11/2026
  // exige, o anterior recusa) e o padrão da assinatura (SHA-256 ou SHA-1).
  let comDest = config.indDest === "auto" ? aceito.indDest ?? true : config.indDest === "sim";
  let documento = comDest ? comDestinatario(xml) : xml;
  let perfil = perfilInicial();
  let tentativa = await enviar(documento, perfil);
  if (config.indDest === "auto" && /E1235[\s\S]*indDest/.test(motivo(tentativa.resposta))) {
    comDest = false;
    documento = xml;
    tentativa = await enviar(documento, perfil);
  }
  if (config.assinaturaFixa === false && /E0714/.test(motivo(tentativa.resposta))) {
    perfil = outro(perfil);
    tentativa = await enviar(documento, perfil);
  }
  if (!recusada(tentativa.resposta) || !/E1235|E0714/.test(motivo(tentativa.resposta))) {
    // Passou do esquema e da assinatura: guarda a forma aceita e registra (sem dados da nota).
    if (aceito.perfil !== perfil || aceito.indDest !== comDest) {
      console.log(`[nfse] Sefin aceitou a DPS com assinatura ${perfil} e ${comDest ? "com" : "sem"} indDest`);
    }
    aceito.perfil = perfil;
    aceito.indDest = comDest;
  }

  const { assinado, resposta } = tentativa;
  const { payload, status } = resposta;
  if (recusada(resposta)) {
    throw new ErroDePedido(motivoDaRejeicao(payload.raw, status), 422, payload.raw);
  }
  const nota = payload.documents?.find((d) => d.parsed.kind === "nfse") ?? payload.documents?.[0];
  const idNota = (nota?.parsed.document as { infNFSe?: { Id?: string } } | undefined)?.infNFSe?.Id ?? "";
  return {
    chaveAcesso: campo(payload.raw, "chaveAcesso") ?? (idNota.replace(/^NFS/, "") || null),
    nfseXml: nota?.parsed.originalXml ?? null,
    dpsXmlAssinado: assinado,
  };
}

export interface PedidoDeCancelamento {
  chaveAcesso?: string;
  motivo?: string;
  /** 1 = erro na emissão, 2 = serviço não prestado, 9 = outros. */
  codigoMotivo?: string | number;
}

export async function cancelarNota(pedido: PedidoDeCancelamento, cert: Certificado, ambiente: Ambiente) {
  const chave = String(pedido.chaveAcesso ?? "").replace(/\D/g, "");
  if (chave.length !== 50) throw new ErroDePedido("Chave de acesso inválida: são 50 dígitos.");
  const codigo = String(pedido.codigoMotivo ?? "1");
  if (!["1", "2", "9"].includes(codigo)) throw new ErroDePedido("Código do motivo inválido (1, 2 ou 9).");
  const motivo = String(pedido.motivo ?? "").replace(/\s+/g, " ").trim();
  if (motivo.length < 15) throw new ErroDePedido("Descreva o motivo do cancelamento com pelo menos 15 caracteres.");
  if (!cert.cnpj) throw new ErroDePedido("Não foi possível ler o CNPJ do certificado para assinar o cancelamento.");

  let resposta: Resposta;
  let assinado: string;
  try {
    const pedidoXml = serializeEventRequest(
      createEventRequest({
        infPedReg: {
          tpAmb: ambiente === "producao" ? "1" : "2",
          verAplic: config.versaoAplicativo,
          dhEvento: agoraEmBrasilia(),
          autor: { CNPJAutor: cert.cnpj },
          chNFSe: chave,
          evento: { code: "e101101", cMotivo: codigo as "1", xMotivo: motivo.slice(0, 255) },
        },
      } as Parameters<typeof createEventRequest>[0]),
    );
    const enviar = async (perfil: Perfil) => {
      const xml = await signEventRequestXml(pedidoXml, assinanteDoTitular(cert), perfil === "sha1" ? { profile: PERFIL_SHA1 } : {});
      const colado = xml.replace(/<\/infPedReg>\s+<Signature/, "</infPedReg><Signature");
      const r = (await cliente(cert, ambiente).registerEvent(chave, gzipBase64XmlJsonPayload(colado, config.campoEvento))) as unknown as Resposta;
      return { colado, r };
    };
    // Mesmo cuidado da DPS: recusa de assinatura não registra nada, então vale tentar o outro perfil.
    let perfil = perfilInicial();
    let tentativa = await enviar(perfil);
    const recusaDeAssinatura = (r: Resposta) =>
      (r.payload.kind !== "success" || r.status >= 400) && /assinatura/i.test(motivoDaRejeicao(r.payload.raw, r.status));
    if (!config.assinaturaFixa && recusaDeAssinatura(tentativa.r)) {
      perfil = outro(perfil);
      tentativa = await enviar(perfil);
    }
    if (!recusaDeAssinatura(tentativa.r)) aceito.perfil = perfil;
    assinado = tentativa.colado;
    resposta = tentativa.r;
  } catch (e) {
    traduzirFalha(e);
  }
  const { payload, status } = resposta;
  if (payload.kind !== "success" || status >= 400) {
    throw new ErroDePedido(motivoDaRejeicao(payload.raw, status), 422, payload.raw);
  }
  const evento = payload.documents?.find((d) => d.parsed.kind === "evento") ?? payload.documents?.[0];
  return { eventoXml: evento?.parsed.originalXml ?? null, pedidoEventoXml: assinado };
}
