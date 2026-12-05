import { createDps, decimal, serializeDps, validateDps } from "nfse-js/core";
import { config, type Ambiente } from "./config.js";
import { ErroDePedido } from "./erros.js";
import { conferirNoEsquema, paraLeiauteAtual } from "./leiaute.js";

/** O que o app manda para emitir uma nota. */
export interface PedidoDeEmissao {
  cnpjPrestador?: string;
  inscricaoMunicipal?: string;
  codigoMunicipio?: string | number;
  competencia?: string;
  serieDps?: string | number;
  numeroDps?: string | number;
  ambiente?: string;
  optanteSimplesNacional?: boolean;
  /** 1 = não optante, 2 = MEI, 3 = ME/EPP. Quando vem, vale mais que optanteSimplesNacional. */
  opcaoSimplesNacional?: string | number;
  servico?: { codigoTribNac?: string; descricao?: string; codigoNbs?: string; codigoTribMun?: string };
  tomador?: { cpfCnpj?: string; razaoSocial?: string; email?: string; telefone?: string; endereco?: EnderecoDoTomador };
  valores?: { valorServicos?: number | string; issRetido?: boolean; aliquotaIss?: number | string; percentualTributosSN?: number | string };
  observacoes?: string;
  /** Grupo IBSCBS já nos nomes oficiais das tags. Opcional. */
  rtc?: unknown;
}

export interface EnderecoDoTomador {
  cep?: string;
  codigoMunicipio?: string | number;
  logradouro?: string;
  numero?: string;
  complemento?: string;
  bairro?: string;
}

const soDigitos = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const limpar = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function duasCasas(v: unknown, campo: string): string {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0) throw new ErroDePedido(`${campo} inválido.`);
  return n.toFixed(2);
}

/** Data e hora de Brasília, um minuto atrás: a Sefin recusa emissão com hora no futuro. */
export function agoraEmBrasilia(recuoMs = 60_000): string {
  const t = new Date(Date.now() - recuoMs - 3 * 3_600_000);
  return `${t.toISOString().slice(0, 19)}-03:00`;
}

function competenciaValida(v: unknown): string {
  const texto = String(v ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(texto)) return texto;
  if (/^\d{4}-\d{2}$/.test(texto)) return `${texto}-01`;
  if (!texto) return agoraEmBrasilia().slice(0, 10);
  throw new ErroDePedido("Competência inválida. Use AAAA-MM-DD.");
}

export interface DpsMontada {
  id: string;
  xml: string;
}

export async function montarDps(pedido: PedidoDeEmissao, ambiente: Ambiente, cnpjDoCertificado: string | null): Promise<DpsMontada> {
  const cnpj = soDigitos(pedido.cnpjPrestador) || cnpjDoCertificado || "";
  if (cnpj.length !== 14) throw new ErroDePedido("CNPJ do prestador ausente ou inválido.");
  // A Sefin só aceita a DPS assinada pelo próprio prestador (mesma raiz de CNPJ).
  if (cnpjDoCertificado && cnpjDoCertificado.slice(0, 8) !== cnpj.slice(0, 8)) {
    throw new ErroDePedido("O certificado digital não pertence ao CNPJ do prestador.");
  }
  const municipio = soDigitos(pedido.codigoMunicipio);
  if (municipio.length !== 7) throw new ErroDePedido("Código do município (IBGE, 7 dígitos) ausente ou inválido.");
  const serie = soDigitos(pedido.serieDps) || "1";
  const numero = soDigitos(pedido.numeroDps).replace(/^0+/, "");
  if (!numero) throw new ErroDePedido("Número da DPS ausente.");

  const codigoServico = soDigitos(pedido.servico?.codigoTribNac);
  if (codigoServico.length !== 6) throw new ErroDePedido("Código de tributação nacional do serviço deve ter 6 dígitos.");
  const descricao = limpar(pedido.servico?.descricao, 2000);
  if (!descricao) throw new ErroDePedido("Descrição do serviço ausente.");

  const documentoTomador = soDigitos(pedido.tomador?.cpfCnpj);
  const nomeTomador = limpar(pedido.tomador?.razaoSocial, 300);
  let tomador: Record<string, unknown> | undefined;
  if (documentoTomador) {
    if (documentoTomador.length !== 11 && documentoTomador.length !== 14) throw new ErroDePedido("CPF ou CNPJ do tomador inválido.");
    if (!nomeTomador) throw new ErroDePedido("Nome do tomador ausente.");
    const email = limpar(pedido.tomador?.email, 80);
    const fone = soDigitos(pedido.tomador?.telefone);
    const e = pedido.tomador?.endereco;
    let endereco: Record<string, unknown> | undefined;
    if (e && (e.cep || e.logradouro)) {
      const cep = soDigitos(e.cep);
      const cidade = soDigitos(e.codigoMunicipio);
      if (cep.length !== 8 || cidade.length !== 7 || !limpar(e.logradouro, 255) || !limpar(e.bairro, 60)) {
        throw new ErroDePedido("Endereço do tomador incompleto: informe CEP, código IBGE da cidade, logradouro, número e bairro.");
      }
      endereco = {
        endNac: { cMun: cidade, CEP: cep },
        xLgr: limpar(e.logradouro, 255),
        nro: limpar(e.numero, 60) || "S/N",
        ...(limpar(e.complemento, 156) ? { xCpl: limpar(e.complemento, 156) } : {}),
        xBairro: limpar(e.bairro, 60),
      };
    } else if (documentoTomador.length === 14) {
      // Regra E0235 do leiaute nacional.
      throw new ErroDePedido("Para tomador com CNPJ, a nota exige o endereço completo dele. Preencha o endereço no cadastro do cliente.");
    }
    tomador = {
      ...(documentoTomador.length === 14 ? { CNPJ: documentoTomador } : { CPF: documentoTomador }),
      xNome: nomeTomador,
      ...(endereco ? { end: endereco } : {}),
      ...(fone.length >= 6 ? { fone: fone.slice(0, 20) } : {}),
      ...(email ? { email } : {}),
    };
  }

  const opcao = String(pedido.opcaoSimplesNacional ?? (pedido.optanteSimplesNacional === false ? "1" : "3"));
  if (!["1", "2", "3"].includes(opcao)) throw new ErroDePedido("Opção pelo Simples Nacional inválida (1, 2 ou 3).");
  const regime = { opSimpNac: opcao, ...(opcao === "3" ? { regApTribSN: "1" } : {}), regEspTrib: "0" };

  const issRetido = pedido.valores?.issRetido === true;
  const aliquota = pedido.valores?.aliquotaIss;
  const percentualSN = pedido.valores?.percentualTributosSN ?? (config.percentualTributosSN || undefined);
  // Regra E0712: ME/EPP do Simples não pode omitir os tributos aproximados.
  if (opcao === "3" && (percentualSN == null || percentualSN === "")) {
    throw new ErroDePedido(
      "Empresa do Simples Nacional (ME/EPP) precisa informar o percentual aproximado de tributos. Envie valores.percentualTributosSN ou defina NFSE_PERCENTUAL_TRIBUTOS_SN no serviço.",
    );
  }
  const nbs = soDigitos(pedido.servico?.codigoNbs);
  const tribMun = soDigitos(pedido.servico?.codigoTribMun);
  const observacoes = limpar(pedido.observacoes, 2000);

  let dps;
  try {
    dps = createDps({
      infDPS: {
        tpAmb: ambiente === "producao" ? "1" : "2",
        dhEmi: agoraEmBrasilia(),
        verAplic: config.versaoAplicativo,
        serie,
        nDPS: numero,
        dCompet: competenciaValida(pedido.competencia),
        tpEmit: "1",
        cLocEmi: municipio,
        prest: {
          CNPJ: cnpj,
          ...(limpar(pedido.inscricaoMunicipal, 15) ? { IM: limpar(pedido.inscricaoMunicipal, 15) } : {}),
          regTrib: regime,
        },
        ...(tomador ? { toma: tomador } : {}),
        serv: {
          locPrest: { cLocPrestacao: municipio },
          cServ: {
            cTribNac: codigoServico,
            ...(tribMun ? { cTribMun: tribMun.slice(0, 3) } : {}),
            xDescServ: descricao,
            ...(nbs ? { cNBS: nbs } : {}),
          },
          ...(observacoes ? { infoCompl: { xInfComp: observacoes } } : {}),
        },
        valores: {
          vServPrest: { vServ: decimal(duasCasas(pedido.valores?.valorServicos, "Valor do serviço")) },
          trib: {
            tribMun: {
              tribISSQN: "1",
              tpRetISSQN: issRetido ? "2" : "1",
              ...(aliquota != null && aliquota !== "" ? { pAliq: duasCasas(aliquota, "Alíquota do ISS") } : {}),
            },
            totTrib: percentualSN != null && percentualSN !== ""
              ? { pTotTribSN: duasCasas(percentualSN, "Percentual de tributos do Simples") }
              : { indTotTrib: "0" },
          },
        },
        ...(pedido.rtc && typeof pedido.rtc === "object" ? { IBSCBS: pedido.rtc } : {}),
      },
      // O leiaute é amplo; os campos acima são conferidos pela validação logo abaixo.
    } as unknown as Parameters<typeof createDps>[0]);
  } catch (e) {
    throw new ErroDePedido(`Dados da nota inválidos: ${(e as Error).message}`, 422);
  }

  const local = validateDps(dps);
  if (!local.valid) {
    throw new ErroDePedido(
      "A nota não passou na conferência local.",
      422,
      local.issues.map((p) => ({ campo: p.path, codigo: p.officialCode ?? p.code, mensagem: p.message })),
    );
  }

  const xml = paraLeiauteAtual(serializeDps(dps));
  const problemas = await conferirNoEsquema(xml);
  if (problemas.length) {
    throw new ErroDePedido("A nota não segue o leiaute oficial da DPS.", 422, problemas);
  }
  return { id: (dps as { infDPS: { Id: string } }).infDPS.Id, xml };
}
