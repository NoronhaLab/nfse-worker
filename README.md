# Worker de NFS-e · Noronha Lab

Serviço pequeno que emite e cancela NFS-e no padrão nacional (Sefin Nacional).
Ele recebe o pedido do Noronha Finanças, monta a DPS, assina com o certificado A1
da empresa e transmite para o governo. O certificado chega em cada pedido e não
fica guardado aqui.

## Rotas

| Rota | O que faz |
|---|---|
| `GET /health` | Diz se o serviço está no ar. Aberta. |
| `POST /status` | Abre o certificado e devolve CNPJ, razão social e validade. |
| `POST /emit` | Monta, confere, assina e transmite a DPS. Devolve a chave de acesso e os XMLs. |
| `POST /cancel` | Registra o evento de cancelamento da nota. |

Fora o `/health`, toda rota exige o cabeçalho `X-API-Key` igual à variável
`NFSE_WORKER_API_KEY`. Sem essa variável o serviço recusa todos os pedidos.

Recusas de negócio (dado faltando, rejeição da Sefin) voltam com HTTP 200 e `success: false`, com o motivo em `error`.
Só chave errada (401) e serviço sem chave (503) usam outro status.

## Subir no Railway

1. Crie um projeto novo a partir deste repositório.
2. Em Variables, crie `NFSE_WORKER_API_KEY` com a chave gerada na tela de NFS-e do app.
3. Se a empresa é do Simples Nacional (ME/EPP), crie `NFSE_PERCENTUAL_TRIBUTOS_SN` (ex.: `6.00`).
4. Em Settings › Networking, gere o domínio público e cole o endereço no app.

## Antes de emitir de verdade

A conferência local usa os esquemas oficiais (XSD v1.01), mas quem decide é a
Sefin. **Emita primeiro em homologação** (produção restrita) com o certificado
real da empresa. Dois pontos só se confirmam nesse teste:

- **Assinatura.** O padrão é RSA-SHA256. Se a Sefin recusar a assinatura,
  defina `NFSE_ASSINATURA=sha1` e teste de novo.
- **Campos do envio.** Os nomes `dpsXmlGZipB64` e `pedidoRegistroEventoXmlGZipB64`
  vêm do Swagger da Sefin e podem ser trocados por variável.

Só `ambiente: "producao"` emite nota com valor fiscal. Qualquer outro valor cai em homologação.

## Regras que o serviço já cobra

- O certificado precisa ser do mesmo CNPJ (raiz) do prestador e estar na validade.
- Tomador com CNPJ exige endereço completo (regra E0235).
- ME/EPP do Simples exige o percentual aproximado de tributos (regra E0712).
- O envio de emissão e de cancelamento nunca é repetido sozinho: a Sefin não
  documenta um jeito seguro de repetir, e repetir poderia duplicar a nota.

## Desenvolver

```
npm install
npm test        # 13 testes, sem falar com o governo
npm run dev
```

Feito com [nfse-js](https://github.com/dmnelson/nfse-js) (MIT), que traz os esquemas oficiais.

## Leiaute da DPS

O worker gera a DPS no leiaute da Nota Técnica 009 (`finNFSe` em `infDPS`, `cNBS` antes de `xDescServ`)
e confere no esquema oficial de 20/10/2026, guardado em `esquemas/`. O pacote de 24/11/2026 pede também
`indDest` em `infDPS`: por padrão o worker envia com ele e, se a Sefin recusar o campo, reenvia sem.
`NFSE_IND_DEST=sim` ou `nao` fixa o comportamento.
