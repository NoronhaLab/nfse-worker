import assert from "node:assert/strict";
import { test } from "node:test";
import forge from "node-forge";
import { verifyNationalXmlSignature, createPkcs12Signer, signDpsXml, signEventRequestXml } from "nfse-js/signing";
import { createEventRequest, serializeEventRequest } from "nfse-js/events";
import { validateEventRequestXml } from "nfse-js/validation";

process.env.NFSE_WORKER_API_KEY = "chave-de-teste";
const { criarApp } = await import("../src/app.js");
const { abrirCertificado } = await import("../src/certificado.js");
const { montarDps } = await import("../src/dps.js");
const { motivoDaRejeicao, assinarDps } = await import("../src/sefin.js");
const { conferirNoEsquema, comDestinatario } = await import("../src/leiaute.js");

// CNPJ de exemplo com dígitos verificadores válidos.
const CNPJ = "11222333000181";

function pfxDeTeste(senha: string, dias = 365, cn = `EMPRESA DE TESTE LTDA:${CNPJ}`): string {
  const chaves = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = chaves.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = new Date(Date.now() + dias * 86_400_000);
  const nome = [{ name: "commonName", value: cn }];
  cert.setSubject(nome);
  cert.setIssuer(nome);
  // Como num e-CNPJ real: o nome alternativo traz campos do ICP-Brasil cheios de números
  // (data de nascimento e CPF do responsável) antes do campo do CNPJ.
  const A = forge.asn1;
  const outroNome = (oid: string, texto: string) =>
    A.create(A.Class.CONTEXT_SPECIFIC, 0, true, [
      A.create(A.Class.UNIVERSAL, A.Type.OID, false, A.oidToDer(oid).getBytes()),
      A.create(A.Class.CONTEXT_SPECIFIC, 0, true, [A.create(A.Class.UNIVERSAL, A.Type.OCTETSTRING, false, texto)]),
    ]);
  const nomesAlternativos = A.create(A.Class.UNIVERSAL, A.Type.SEQUENCE, true, [
    outroNome("2.16.76.1.3.4", "0101198012345678909000000000000000000"),
    outroNome("2.16.76.1.3.3", CNPJ),
  ]);
  cert.setExtensions([
    { name: "keyUsage", digitalSignature: true, nonRepudiation: true },
    { id: "2.5.29.17", value: A.toDer(nomesAlternativos).getBytes() },
  ]);
  cert.sign(chaves.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], senha, { algorithm: "3des" });
  return forge.util.encode64(forge.asn1.toDer(p12).getBytes());
}

const SENHA = "segredo";
const PFX = pfxDeTeste(SENHA);
const pedido = {
  codigoMunicipio: "3304557",
  competencia: "2026-12-01",
  serieDps: "1",
  numeroDps: "42",
  servico: { codigoTribNac: "01.01.01", descricao: "Desenvolvimento de sistema sob encomenda" },
  tomador: { cpfCnpj: "11.444.777/0001-61", razaoSocial: "Cliente Exemplo SA", email: "financeiro@exemplo.com",
    endereco: { cep: "20040-020", codigoMunicipio: "3304557", logradouro: "Av. Rio Branco", numero: "1", bairro: "Centro" } },
  valores: { valorServicos: 1500, percentualTributosSN: 6 },
  observacoes: "Pedido 123",
  optanteSimplesNacional: true,
};

test("lê CNPJ, razão social e validade do certificado", () => {
  const c = abrirCertificado(PFX, SENHA);
  assert.equal(c.cnpj, CNPJ);
  assert.equal(c.razaoSocial, "EMPRESA DE TESTE LTDA");
  assert.ok(c.diasDeValidade >= 363);
});

test("senha errada vira erro legível", () => {
  assert.throws(() => abrirCertificado(PFX, "errada"), /Confira o arquivo/);
});

test("monta a DPS no leiaute oficial, com o Id de 45 caracteres", async () => {
  const dps = await montarDps(pedido, "homologacao", CNPJ);
  assert.equal(dps.id, `DPS33045572${CNPJ}00001000000000000042`);
  assert.equal(dps.id.length, 45);
  assert.match(dps.xml, /<tpAmb>2<\/tpAmb>/);
  assert.match(dps.xml, /<cTribNac>010101<\/cTribNac>/);
  assert.match(dps.xml, /<vServ>1500\.00<\/vServ>/);
  assert.match(dps.xml, /<opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN>/);
  assert.deepEqual(await conferirNoEsquema(dps.xml), []);
});

test("produção só com a palavra producao; não optante sai como opSimpNac 1", async () => {
  const dps = await montarDps({ ...pedido, optanteSimplesNacional: false, valores: { valorServicos: 1500 } }, "producao", CNPJ);
  assert.match(dps.xml, /<tpAmb>1<\/tpAmb>/);
  assert.match(dps.xml, /<opSimpNac>1<\/opSimpNac><regEspTrib>0/);
  assert.match(dps.xml, /<indTotTrib>0<\/indTotTrib>/);
});

test("recusa certificado de outro CNPJ e dados faltando", async () => {
  await assert.rejects(montarDps({ ...pedido, cnpjPrestador: "11444777000161" }, "homologacao", CNPJ), /não pertence/);
  await assert.rejects(montarDps({ ...pedido, tomador: { cpfCnpj: "11444777000161", razaoSocial: "Sem endereço" } }, "homologacao", CNPJ), /endereço completo/);
  await assert.rejects(montarDps({ ...pedido, valores: { valorServicos: 10 } }, "homologacao", CNPJ), /percentual aproximado/);
  await assert.rejects(montarDps({ ...pedido, numeroDps: "" }, "homologacao", CNPJ), /Número da DPS/);
  await assert.rejects(montarDps({ ...pedido, servico: { codigoTribNac: "1", descricao: "x" } }, "homologacao", CNPJ), /6 dígitos/);
  await assert.rejects(montarDps({ ...pedido, valores: { valorServicos: "abc", percentualTributosSN: 6 } }, "homologacao", CNPJ), /Valor do serviço/);
});

test("a DPS assinada continua válida no leiaute e a assinatura confere", async () => {
  const dps = await montarDps(pedido, "homologacao", CNPJ);
  const assinante = createPkcs12Signer(Buffer.from(PFX, "base64"), { password: SENHA });
  const assinado = await signDpsXml(dps.xml, assinante);
  assert.deepEqual(await conferirNoEsquema(assinado), []);
  if (process.env.DUMP) (await import('node:fs')).writeFileSync(process.env.DUMP, assinado);
  const conferencia = verifyNationalXmlSignature(assinado);
  assert.equal(conferencia.valid, true, JSON.stringify(conferencia.issues));
});

test("pedido de cancelamento assinado segue o leiaute do evento", async () => {
  const xml = serializeEventRequest(createEventRequest({
    infPedReg: {
      tpAmb: "2", verAplic: "NoronhaLab-1.0", dhEvento: "2026-12-04T10:00:00-03:00",
      autor: { CNPJAutor: CNPJ }, chNFSe: "3".repeat(50),
      evento: { code: "e101101", cMotivo: "1", xMotivo: "Nota emitida com valor errado" },
    },
  } as Parameters<typeof createEventRequest>[0]));
  const assinante = createPkcs12Signer(Buffer.from(PFX, "base64"), { password: SENHA });
  const assinado = await signEventRequestXml(xml, assinante);
  assert.ok((await validateEventRequestXml(assinado, { throwOnInvalid: false })).valid);
});

test("rejeição da Sefin vira texto legível", () => {
  const texto = motivoDaRejeicao({ erros: [{ Codigo: "E0014", Descricao: "DPS já utilizada", Complemento: "série 1" }] }, 400);
  assert.equal(texto, "E0014 · DPS já utilizada · série 1");
});

async function chamar(caminho: string, corpo: unknown, chave?: string) {
  const servidor = criarApp().listen(0);
  try {
    const porta = (servidor.address() as { port: number }).port;
    const r = await fetch(`http://127.0.0.1:${porta}${caminho}`, {
      method: corpo === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(chave ? { "x-api-key": chave } : {}) },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    return { status: r.status, corpo: (await r.json()) as Record<string, any> };
  } finally {
    servidor.close();
  }
}

test("health é aberto; o resto exige a chave", async () => {
  const saude = (await chamar("/health", undefined)).corpo;
  assert.equal(saude.status, "ok");
  assert.ok(saude.version);
  assert.equal((await chamar("/status", {})).status, 401);
  assert.equal((await chamar("/emit", {}, "outra")).status, 401);
});

test("/status devolve os dados do certificado no formato que o app lê", async () => {
  const r = await chamar("/status", { certBase64: PFX, certPassword: SENHA }, "chave-de-teste");
  assert.equal(r.status, 200);
  assert.equal(r.corpo.success, true);
  assert.equal(r.corpo.data.cnpj, CNPJ);
  assert.ok(r.corpo.data.validDays > 300 && r.corpo.data.expiresAt);
});

test("/emit com dado inválido para antes de falar com a Sefin", async () => {
  const r = await chamar("/emit", { ...pedido, numeroDps: "", certBase64: PFX, certPassword: SENHA }, "chave-de-teste");
  assert.equal(r.status, 200);
  assert.equal(r.corpo.success, false);
  assert.match(r.corpo.error, /Número da DPS/);
});

test("/cancel confere chave e motivo", async () => {
  const r = await chamar("/cancel", { chaveAcesso: "123", motivo: "x", certBase64: PFX, certPassword: SENHA }, "chave-de-teste");
  assert.equal(r.status, 200);
  assert.equal(r.corpo.success, false);
  assert.match(r.corpo.error, /50 dígitos/);
});

test("perfil de assinatura SHA-1 também gera XML válido (reserva, por variável)", async () => {
  const { NATIONAL_NFSE_XMLDSIG_PROFILE } = await import("nfse-js/signing");
  const dps = await montarDps(pedido, "homologacao", CNPJ);
  const assinante = createPkcs12Signer(Buffer.from(PFX, "base64"), { password: SENHA });
  const assinado = await signDpsXml(dps.xml, assinante, {
    profile: { ...NATIONAL_NFSE_XMLDSIG_PROFILE, signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1", digestAlgorithm: "http://www.w3.org/2000/09/xmldsig#sha1" },
  });
  assert.match(assinado, /xmldsig#rsa-sha1/);
  assert.deepEqual(await conferirNoEsquema(assinado), []);
});

test("sem CNPJ no nome, lê o CNPJ do campo próprio e ignora os outros números", () => {
  const c = abrirCertificado(pfxDeTeste(SENHA, 365, "EMPRESA DE TESTE LTDA"), SENHA);
  assert.equal(c.cnpj, CNPJ);
});

test("leiaute da NT 009: finNFSe depois de tpEmit e indDest antes de serv", async () => {
  const dps = await montarDps({ ...pedido, servico: { ...pedido.servico, codigoNbs: "115021000" } }, "homologacao", CNPJ);
  assert.match(dps.xml, /<tpEmit>1<\/tpEmit><finNFSe>0<\/finNFSe><cLocEmi>/);
  assert.match(dps.xml, /<cNBS>115021000<\/cNBS><xDescServ>/);
  assert.ok(!dps.xml.includes("<indDest>"));
  const comDest = comDestinatario(dps.xml);
  assert.match(comDest, /<\/toma><indDest>0<\/indDest><serv>/);
  assert.equal(comDestinatario(comDest), comDest);
});

test("assinatura do jeito da Sefin: um certificado só, colada em infDPS, nos dois perfis", async () => {
  const dps = await montarDps(pedido, "homologacao", CNPJ);
  const cert = abrirCertificado(PFX, SENHA);
  for (const perfil of ["sha256", "sha1"] as const) {
    const assinado = await assinarDps(comDestinatario(dps.xml), cert, perfil);
    assert.match(assinado, /<\/infDPS><Signature xmlns="http:\/\/www.w3.org\/2000\/09\/xmldsig#">/);
    assert.equal(assinado.match(/<X509Certificate>/g)?.length, 1);
    assert.ok(assinado.includes(perfil === "sha1" ? "xmldsig#rsa-sha1" : "xmldsig-more#rsa-sha256"));
    if (process.env.DUMP) (await import("node:fs")).writeFileSync(`${process.env.DUMP}.${perfil}`, assinado);
  }
});
