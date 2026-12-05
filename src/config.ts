// Tudo que muda por instalação vem de variável de ambiente.
const env = process.env;

export const config = {
  porta: Number(env.PORT ?? 3000),
  // Chave que o app manda no cabeçalho X-API-Key. Sem ela, o serviço recusa tudo.
  chaveApi: (env.NFSE_WORKER_API_KEY ?? "").trim(),
  versaoAplicativo: (env.NFSE_VER_APLIC ?? "NoronhaLab-1.0").slice(0, 20),
  // Nomes dos campos JSON do Swagger da Sefin Nacional. Ficam em variável
  // porque o governo pode mudá-los sem mudar o leiaute do XML.
  campoDps: env.SEFIN_CAMPO_DPS ?? "dpsXmlGZipB64",
  campoEvento: env.SEFIN_CAMPO_EVENTO ?? "pedidoRegistroEventoXmlGZipB64",
  // "sha256" (padrão) ou "sha1": perfil da assinatura XML.
  assinatura: (env.NFSE_ASSINATURA ?? "sha256").toLowerCase() === "sha1" ? "sha1" : "sha256",
  // Sem NFSE_ASSINATURA definida, uma recusa de assinatura (E0714) faz o worker tentar o outro perfil.
  assinaturaFixa: Boolean(env.NFSE_ASSINATURA),
  // Percentual aproximado de tributos do Simples (ex.: "6.00"), usado quando o app não manda.
  percentualTributosSN: (env.NFSE_PERCENTUAL_TRIBUTOS_SN ?? "").trim().replace(",", "."),
  // indDest em infDPS: "auto" tenta com e, se o esquema recusar, sem. "sim" ou "nao" fixam.
  indDest: (["sim", "nao"].includes((env.NFSE_IND_DEST ?? "").toLowerCase()) ? (env.NFSE_IND_DEST ?? "").toLowerCase() : "auto") as "auto" | "sim" | "nao",
  tempoLimiteMs: Number(env.SEFIN_TIMEOUT_MS ?? 25_000),
} as const;

export type Ambiente = "producao" | "homologacao";

/** Só "producao" escrito por extenso emite nota com valor fiscal. Qualquer outro valor cai em teste. */
export function lerAmbiente(valor: unknown): Ambiente {
  return String(valor ?? "").trim().toLowerCase() === "producao" ? "producao" : "homologacao";
}
