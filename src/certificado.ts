import forge from "node-forge";
import { ErroDePedido } from "./erros.js";

export interface Certificado {
  /** Bytes do arquivo .pfx/.p12, como vieram. */
  pfx: Uint8Array;
  senha: string;
  cnpj: string | null;
  razaoSocial: string | null;
  expiraEm: Date;
  diasDeValidade: number;
}

// OID do ICP-Brasil que carrega o CNPJ do titular em certificados de pessoa jurídica.
const OID_CNPJ = "2.16.76.1.3.3";

function cnpjDoCertificado(cert: forge.pki.Certificate): string | null {
  const san = cert.getExtension("subjectAltName") as { altNames?: Array<{ type: number; value: unknown }> } | null;
  for (const nome of san?.altNames ?? []) {
    if (nome.type !== 0) continue;
    try {
      const partes = nome.value as forge.asn1.Asn1[];
      const oid = forge.asn1.derToOid(partes[0].value as string);
      if (oid !== OID_CNPJ) continue;
      const texto = JSON.stringify(partes[1]).replace(/\D/g, "");
      const achado = texto.match(/\d{14}/);
      if (achado) return achado[0];
    } catch {
      // segue para as outras formas de achar o CNPJ
    }
  }
  // Padrão comum do ICP-Brasil: CN = "RAZAO SOCIAL:12345678000195".
  const cn = String(cert.subject.getField("CN")?.value ?? "");
  return cn.match(/:(\d{14})\s*$/)?.[1] ?? null;
}

export function abrirCertificado(certBase64: unknown, senha: unknown): Certificado {
  if (typeof certBase64 !== "string" || !certBase64.trim()) {
    throw new ErroDePedido("Certificado digital não enviado.");
  }
  const senhaTexto = typeof senha === "string" ? senha : "";
  const pfx = Buffer.from(certBase64.replace(/^data:[^,]*,/, ""), "base64");

  let cert: forge.pki.Certificate | undefined;
  try {
    const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary"))), senhaTexto);
    const sacolas = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
    const chaves = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? [];
    const idDaChave = chaves[0]?.attributes?.localKeyId?.[0];
    // O certificado do titular é o que casa com a chave privada; os outros são da cadeia.
    cert =
      sacolas.find((s) => idDaChave && s.attributes?.localKeyId?.[0] === idDaChave)?.cert ??
      sacolas.find((s) => s.cert && !(s.cert.getExtension("basicConstraints") as { cA?: boolean } | null)?.cA)?.cert ??
      sacolas[0]?.cert;
  } catch {
    throw new ErroDePedido("Não foi possível abrir o certificado. Confira o arquivo .pfx e a senha.");
  }
  if (!cert) throw new ErroDePedido("O arquivo não contém um certificado.");

  const expiraEm = cert.validity.notAfter;
  const dias = Math.floor((expiraEm.getTime() - Date.now()) / 86_400_000);
  const cn = String(cert.subject.getField("CN")?.value ?? "");
  return {
    pfx: new Uint8Array(pfx),
    senha: senhaTexto,
    cnpj: cnpjDoCertificado(cert),
    razaoSocial: cn.replace(/:\d{11,14}\s*$/, "").trim() || null,
    expiraEm,
    diasDeValidade: dias,
  };
}

export function exigirCertificadoValido(c: Certificado): void {
  if (c.diasDeValidade < 0) {
    throw new ErroDePedido(`O certificado digital venceu em ${c.expiraEm.toLocaleDateString("pt-BR")}.`);
  }
}
