/** Erro que pode ser mostrado a quem chamou, com o status HTTP certo. */
export class ErroDePedido extends Error {
  constructor(
    mensagem: string,
    readonly status = 400,
    readonly detalhes?: unknown,
  ) {
    super(mensagem);
  }
}
