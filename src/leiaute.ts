import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateXML } from "xmllint-wasm";

// Leiaute da Nota Técnica 009, que a Sefin Nacional exige desde 20/10/2026 em homologação
// e desde 01/12/2026 em produção. A biblioteca que monta a DPS ainda gera o leiaute anterior;
// este arquivo faz os três ajustes de estrutura e confere o resultado no esquema oficial.

/** <finNFSe> passou a ser obrigatório em infDPS, depois de tpEmit (ou de cMotivoEmisTI). 0 = nota regular. */
function comFinalidade(xml: string): string {
  if (xml.includes("<finNFSe>")) return xml;
  if (xml.includes("</cMotivoEmisTI>")) return xml.replace("</cMotivoEmisTI>", "</cMotivoEmisTI><finNFSe>0</finNFSe>");
  return xml.replace("</tpEmit>", "</tpEmit><finNFSe>0</finNFSe>");
}

/** Em cServ, cNBS e cIntContrib passaram a vir antes de xDescServ. */
function comServicoNaOrdemNova(xml: string): string {
  return xml.replace(/<cServ>([\s\S]*?)<\/cServ>/, (_tudo, miolo: string) => {
    const pega = (tag: string) => miolo.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`))?.[0] ?? "";
    const ordem = ["cTribNac", "cTribMun", "cNBS", "cIntContrib", "xDescServ"];
    return `<cServ>${ordem.map(pega).join("")}</cServ>`;
  });
}

/**
 * O pacote de esquemas de 24/11/2026 trouxe indDest para infDPS, obrigatório, antes de serv.
 * 0 = o destinatário do serviço é o próprio tomador.
 */
export function comDestinatario(xml: string): string {
  if (/<infDPS[\s\S]*<indDest>[\s\S]*<serv>/.test(xml)) return xml;
  return xml.replace("<serv>", "<indDest>0</indDest><serv>");
}

/** DPS no leiaute da NT 009, ainda sem indDest (o esquema de 20/10/2026 não o aceita em infDPS). */
export function paraLeiauteAtual(xml: string): string {
  return comServicoNaOrdemNova(comFinalidade(xml));
}

const PASTA = join(dirname(fileURLToPath(import.meta.url)), "..", "esquemas", "20261020");
const arquivo = (nome: string) => ({ fileName: nome, contents: readFileSync(join(PASTA, nome), "utf8") });

/** Confere a DPS no esquema oficial de 20/10/2026. Devolve a lista de problemas (vazia se passou). */
export async function conferirNoEsquema(xml: string): Promise<string[]> {
  const resultado = await validateXML({
    xml: [{ fileName: "dps.xml", contents: xml }],
    schema: [arquivo("DPS_v1.01.xsd")],
    preload: [arquivo("tiposComplexos_v1.01.xsd"), arquivo("tiposSimples_v1.01.xsd"), arquivo("xmldsig-core-schema.xsd")],
  });
  return resultado.valid ? [] : resultado.errors.map((e) => e.message.replace(/^dps\.xml:\d+:\s*/, "")).slice(0, 8);
}
