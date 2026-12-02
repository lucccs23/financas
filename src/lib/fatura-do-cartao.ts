// As faturas de um cartão, pela regra do próprio banco.
//
// Toda fatura, em qualquer banco, é a mesma conta:
//
//   total = saldo da fatura anterior − pagamentos do ciclo + compras − estornos
//           (+ encargos, que o banco informa no total oficial)
//
// Fatura fechada: vale o total oficial do banco. Fatura aberta e as que vêm
// depois: a conta acima, com os lançamentos que o banco já mandou. Total
// negativo é crédito: a fatura fica em R$ 0,00 e o crédito passa para a seguinte.
//
// Em qual fatura cada lançamento cai:
// - O banco diz (faturaId): vale o que ele diz. Exceção: alguns bancos ligam o
//   pagamento à fatura que ele PAGA, e não à do ciclo em que foi feito. Isso se
//   vê quando o pagamento ligado é posterior ao vencimento dessa fatura.
// - Ainda sem fatura (pagamento também): pelo rótulo do banco (mês da fatura prevista), com o
//   deslocamento que as faturas fechadas mostram para este cartão.
// - Sem rótulo, ou tarifa do banco (o rótulo dela vem trocado): pela data.
//
// Tudo em centavos. Mês da fatura = mês do vencimento (AAAA-MM).

import { mesPrimeiraFatura } from "./calc";
export { ehLinhaDaFatura, LINHA_DA_FATURA } from "./calc";
import { addMes } from "./meses";
import type { Cartao, Mes } from "./types";

export interface LancamentoDoCartao {
  id: string;
  /** AAAA-MM-DD */
  data: string;
  /** Sempre positivo. */
  valor: number;
  tipo: "compra" | "estorno" | "pagamento";
  /** A fatura oficial em que o banco já pôs este lançamento. */
  faturaId?: string | null;
  /** Mês da fatura prevista pelo banco (AAAA-MM), como ele rotula. */
  rotulo?: Mes | null;
  /** Tarifa do próprio banco (seguro, anuidade, IOF, juros). */
  tarifa?: boolean;
  /** Compra parcelada: a mesma chave em todas as parcelas dela. */
  compra?: string | null;
  /** Número desta parcela (1, 2...). */
  parcela?: number;
}

export interface FaturaInformada {
  id?: string | null;
  /** AAAA-MM-DD */
  vencimento: string;
  /** Total oficial, em centavos. */
  total: number;
}

export type SituacaoDaFatura =
  /** Fechada, com o total oficial do banco. */
  | "fechada"
  /** Já fechou pelo calendário do cartão, mas o banco ainda não mandou o total. */
  | "fechando"
  | "aberta"
  | "futura";

export interface FaturaCalculada {
  mes: Mes;
  situacao: SituacaoDaFatura;
  /** Saldo que veio da fatura anterior (negativo: crédito). */
  anterior: number;
  /** Pagamentos feitos no ciclo desta fatura. */
  pagamentos: number;
  /** Compras menos estornos desta fatura. */
  lancamentos: number;
  /** Diferença que só o total oficial explica (juros, IOF, ajustes do banco). */
  encargos: number;
  /** anterior − pagamentos + lançamentos + encargos. Negativo: crédito. */
  total: number;
  /** O que cobrar: o total, nunca abaixo de zero. */
  aPagar: number;
  /** Total oficial do banco, quando já fechou. */
  oficial: number | null;
  /**
   * O que a regra dava para esta fatura sem o total oficial, partindo do
   * oficial da anterior. Serve para conferir a regra quando a fatura fecha.
   */
  previsto: number | null;
}

export interface FaturasDoCartao {
  faturas: FaturaCalculada[];
  /** Em qual fatura (mês) cada lançamento entrou, pelo id. */
  mesDe: Map<string, Mes>;
  /**
   * Parcelas futuras de compras que o banco já cancelou (ou antecipou): ele
   * ainda as manda, mas elas não entram em fatura nenhuma.
   */
  canceladas: Set<string>;
}

const DIAS_PARA_CANCELAR = 15;
const diasEntre = (a: string, b: string) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/**
 * Parcelas futuras que não vão ser cobradas. O banco continua mandando as
 * parcelas que faltam de uma compra parcelada mesmo depois de cancelá-la; o
 * app do banco já não as mostra. Dois sinais disso:
 * - A 1ª parcela voltou inteira num estorno do mesmo valor, poucos dias depois.
 * - A parcela anterior à primeira futura não está na última fatura fechada
 *   (a compra foi cancelada ou antecipada antes dela).
 * Futura: numa fatura depois da última fechada.
 */
export function parcelasCanceladas(
  lancamentos: LancamentoDoCartao[],
  mesDe: Map<string, Mes>,
  ultimaFechada: Mes | null,
  fechadaCompleta: boolean,
): Set<string> {
  const canceladas = new Set<string>();
  const futura = (l: LancamentoDoCartao) =>
    !ultimaFechada || mesDe.get(l.id)! > ultimaFechada;

  const porCompra = new Map<string, LancamentoDoCartao[]>();
  for (const l of lancamentos) {
    if (l.tipo !== "compra" || !l.compra || !l.parcela) continue;
    porCompra.set(l.compra, [...(porCompra.get(l.compra) ?? []), l]);
  }
  const estornos = lancamentos.filter(
    (l) => l.tipo === "estorno" && !l.compra && !l.tarifa,
  );
  const usados = new Set<string>();

  for (const parcelas of porCompra.values()) {
    // 1ª parcela estornada: cai a parcela futura de cada número mais parecida
    // com ela (a mesma loja e o mesmo dia podem ter duas compras parceladas).
    for (const p of parcelas.filter((x) => x.parcela === 1)) {
      const e = estornos.find(
        (x) =>
          !usados.has(x.id) &&
          x.valor === p.valor &&
          x.data >= p.data &&
          diasEntre(p.data, x.data) <= DIAS_PARA_CANCELAR,
      );
      if (!e) continue;
      usados.add(e.id);
      const numeros = new Set(parcelas.map((x) => x.parcela!));
      for (const n of numeros) {
        if (n <= 1) continue;
        const candidata = parcelas
          .filter((x) => x.parcela === n && futura(x) && !canceladas.has(x.id))
          .sort(
            (a, b) => Math.abs(a.valor - p.valor) - Math.abs(b.valor - p.valor),
          )[0];
        if (candidata) canceladas.add(candidata.id);
      }
    }

    // Faltou a parcela na última fatura fechada: a compra não segue.
    if (!ultimaFechada || !fechadaCompleta) continue;
    const futuras = parcelas.filter((x) => futura(x) && !canceladas.has(x.id));
    if (!futuras.length) continue;
    const primeira = Math.min(...futuras.map((x) => x.parcela!));
    if (primeira <= 1) continue;
    // A anterior a ela teria de estar na última fechada. Se a primeira futura
    // está mais adiante, falta uma da fatura aberta, que o banco às vezes ainda
    // não mandou: isso não diz que a compra foi cancelada.
    const seguinte = addMes(ultimaFechada, 1);
    if (
      !futuras.some(
        (x) => x.parcela === primeira && mesDe.get(x.id) === seguinte,
      )
    )
      continue;
    const anterior = parcelas.some(
      (x) => x.parcela === primeira - 1 && !futura(x),
    );
    if (!anterior) for (const x of futuras) canceladas.add(x.id);
  }
  return canceladas;
}

const mesDaData = (d: string) => d.slice(0, 7);
const maior = (a: Mes, b: Mes) => (a > b ? a : b);

/**
 * Quantos meses somar ao rótulo do banco para chegar ao mês do vencimento,
 * pelo que as faturas fechadas mostram (lançamentos ligados a uma fatura e
 * com rótulo). Null quando não há base ou o banco não é coerente.
 */
export function deslocamentoPelasFaturas(
  lancamentos: LancamentoDoCartao[],
  mesDaFatura: Map<string, Mes>,
): number | null {
  const contagem = new Map<number, number>();
  let n = 0;
  for (const l of lancamentos) {
    if (l.tipo === "pagamento" || l.tarifa || !l.rotulo || !l.faturaId)
      continue;
    const mes = mesDaFatura.get(l.faturaId);
    if (!mes) continue;
    const d = diffMeses(l.rotulo, mes);
    contagem.set(d, (contagem.get(d) ?? 0) + 1);
    n++;
  }
  if (!n) return null;
  const [d, vezes] = [...contagem].sort((a, b) => b[1] - a[1])[0];
  // Banco que rotula de um jeito numa compra e de outro na seguinte: o rótulo
  // não serve de guia, e a data decide.
  return vezes / n >= 0.9 ? d : null;
}

function diffMeses(de: Mes, ate: Mes) {
  const [a1, m1] = de.split("-").map(Number);
  const [a2, m2] = ate.split("-").map(Number);
  return (a2 - a1) * 12 + (m2 - m1);
}

export function faturasDoCartao(entrada: {
  lancamentos: LancamentoDoCartao[];
  oficiais: FaturaInformada[];
  cartao: Pick<Cartao, "diaFechamento" | "diaVencimento">;
  /** AAAA-MM-DD */
  hoje: string;
  /**
   * Deslocamento do rótulo quando as faturas fechadas não mostram um
   * (o palpite antigo, pela compra mais recente). Padrão: 0.
   */
  deslocamentoReserva?: number;
}): FaturasDoCartao {
  const { lancamentos, cartao, hoje } = entrada;

  // Faturas oficiais por mês (uma por mês; havendo duas, a de vencimento mais tarde).
  const oficialDoMes = new Map<Mes, FaturaInformada>();
  for (const f of [...entrada.oficiais].sort((a, b) =>
    a.vencimento.localeCompare(b.vencimento),
  )) {
    if (!Number.isFinite(f.total)) continue;
    oficialDoMes.set(mesDaData(f.vencimento), f);
  }
  const mesDaFatura = new Map<string, Mes>();
  for (const [mes, f] of oficialDoMes) if (f.id) mesDaFatura.set(f.id, mes);
  const vencimentoDo = new Map<Mes, string>(
    [...oficialDoMes].map(([m, f]) => [m, f.vencimento]),
  );

  const ultimaOficial = [...oficialDoMes.keys()].sort().at(-1) ?? null;
  // O banco liga lançamentos às faturas: o que ainda não tem fatura é do ciclo
  // aberto (ou de um futuro), nunca de uma fatura já fechada.
  const bancoLiga = lancamentos.some(
    (l) => l.faturaId && mesDaFatura.has(l.faturaId),
  );
  const pisoSemFatura =
    bancoLiga && ultimaOficial ? addMes(ultimaOficial, 1) : null;

  // Banco que liga o pagamento à fatura que ele paga: algum pagamento ligado
  // é posterior ao vencimento da fatura dele.
  const ligaAoQuePaga = lancamentos.some((l) => {
    if (l.tipo !== "pagamento" || !l.faturaId) return false;
    const mes = mesDaFatura.get(l.faturaId);
    return !!mes && l.data > vencimentoDo.get(mes)!;
  });

  const deslocamento =
    deslocamentoPelasFaturas(lancamentos, mesDaFatura) ??
    entrada.deslocamentoReserva ??
    0;
  const pelaData = (d: string) => mesPrimeiraFatura(cartao, d);

  const mesDe = new Map<string, Mes>();
  for (const l of lancamentos) {
    const ligada = l.faturaId ? mesDaFatura.get(l.faturaId) : undefined;
    let mes: Mes;
    if (ligada) {
      mes =
        l.tipo === "pagamento" && ligaAoQuePaga ? addMes(ligada, 1) : ligada;
    } else {
      mes =
        l.rotulo && !l.tarifa
          ? addMes(l.rotulo, deslocamento)
          : pelaData(l.data);
      if (pisoSemFatura) mes = maior(mes, pisoSemFatura);
    }
    mesDe.set(l.id, mes);
  }
  const canceladas = parcelasCanceladas(
    lancamentos,
    mesDe,
    ultimaOficial,
    bancoLiga,
  );

  // Somas por mês.
  const pagos = new Map<Mes, number>();
  const liquido = new Map<Mes, number>();
  for (const l of lancamentos) {
    if (canceladas.has(l.id)) continue;
    const mes = mesDe.get(l.id)!;
    if (l.tipo === "pagamento") pagos.set(mes, (pagos.get(mes) ?? 0) + l.valor);
    else
      liquido.set(
        mes,
        (liquido.get(mes) ?? 0) + (l.tipo === "compra" ? l.valor : -l.valor),
      );
  }

  const meses = [
    ...new Set([
      ...oficialDoMes.keys(),
      ...[...mesDe].filter(([id]) => !canceladas.has(id)).map(([, m]) => m),
    ]),
  ].sort();
  if (!meses.length) return { faturas: [], mesDe, canceladas };
  const aberta = maior(
    pelaData(hoje),
    ultimaOficial ? addMes(ultimaOficial, 1) : meses[0],
  );

  const faturas: FaturaCalculada[] = [];
  let anteriorFatura: FaturaCalculada | null = null;
  const ancoradas = new Set<Mes>();
  for (let mes = meses[0]; mes <= meses.at(-1)!; mes = addMes(mes, 1)) {
    const oficial = oficialDoMes.get(mes) ?? null;
    const pagamentos = pagos.get(mes) ?? 0;
    const lanc = liquido.get(mes) ?? 0;

    // O que vem da fatura anterior. Já vencida: o que sobrou dela depois dos
    // pagamentos (que estão neste ciclo). Ainda não vencida: ela será paga no
    // vencimento, então só o crédito (total negativo) passa para cá, e os
    // pagamentos feitos até agora são dela, não desta.
    let anterior = 0;
    let pagamentosDesta = pagamentos;
    const p: FaturaCalculada | null = anteriorFatura;
    if (p) {
      const venceu =
        p.situacao === "fechada" &&
        (vencimentoDo.get(p.mes) ?? `${p.mes}-31`) < hoje;
      if (venceu || p.total < 0 || mes <= aberta) {
        if (venceu || p.total < 0) {
          anterior = p.total;
        } else {
          // A anterior ainda vai vencer: pagamento até o total dela é dela;
          // o que passar disso é crédito para esta.
          anterior = Math.min(0, p.total - pagamentos);
          pagamentosDesta = 0;
        }
      }
    }
    const pelaRegra = anterior - pagamentosDesta + lanc;

    // Sem um total oficial antes (na busca), o saldo anterior é desconhecido:
    // a fatura fica só com os lançamentos, e pagamento não entra na conta.
    const primeira = !anteriorFatura || !ancoradas.has(anteriorFatura.mes);
    let situacao: SituacaoDaFatura;
    if (oficial) situacao = "fechada";
    else if (mes < aberta) situacao = primeira ? "fechada" : "fechando";
    else situacao = mes === aberta ? "aberta" : "futura";

    // Fatura fechada: vale o oficial. A primeira da lista (sem a anterior
    // na busca) e meses antigos sem oficial ficam só com os lançamentos.
    const total = oficial ? oficial.total : primeira ? lanc : pelaRegra;
    const conferivel =
      oficial && anteriorFatura?.oficial != null ? pelaRegra : null;

    const f: FaturaCalculada = {
      mes,
      situacao,
      anterior: primeira ? 0 : anterior,
      pagamentos: primeira ? 0 : pagamentosDesta,
      lancamentos: lanc,
      encargos: 0,
      total,
      aPagar: Math.max(0, total),
      oficial: oficial ? oficial.total : null,
      previsto: conferivel,
    };
    f.encargos = f.total - (f.anterior - f.pagamentos + f.lancamentos);
    faturas.push(f);
    if (oficial || !primeira) ancoradas.add(mes);
    anteriorFatura = f;
  }
  return { faturas, mesDe, canceladas };
}
