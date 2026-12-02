import { describe, expect, it } from "vitest";
import {
  deslocamentoPelasFaturas,
  faturasDoCartao,
  type LancamentoDoCartao,
} from "./fatura-do-cartao";

// Dados fictícios. Cartão que fecha dia 30 e vence dia 7.
const cartao = { diaFechamento: 30, diaVencimento: 7 };

let seq = 0;
const l = (
  tipo: LancamentoDoCartao["tipo"],
  data: string,
  reais: number,
  extra: Partial<LancamentoDoCartao> = {},
): LancamentoDoCartao => ({
  id: `t${++seq}`,
  tipo,
  data,
  valor: Math.round(reais * 100),
  ...extra,
});

const fatura = (r: ReturnType<typeof faturasDoCartao>, mes: string) =>
  r.faturas.find((f) => f.mes === mes)!;

describe("fatura pela regra do banco", () => {
  it("fechada vale o total oficial; aberta soma só as compras se a anterior ainda vai vencer", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-02",
      cartao,
      oficiais: [
        { id: "A", vencimento: "2027-02-07", total: 10000 },
        { id: "B", vencimento: "2027-03-07", total: 15050 },
      ],
      lancamentos: [
        l("compra", "2027-01-10", 100, { faturaId: "A", rotulo: "2027-02" }),
        // Pagamento da fatura A, feito no ciclo da B (banco liga à B).
        l("pagamento", "2027-02-07", 100, { faturaId: "B", rotulo: "2027-03" }),
        l("compra", "2027-02-10", 150, { faturaId: "B", rotulo: "2027-03" }),
        // Juros que o banco só põe no total: 0,50.
        l("compra", "2027-03-01", 40, { rotulo: "2027-04" }),
      ],
    });
    const b = fatura(r, "2027-03");
    expect(b.situacao).toBe("fechada");
    expect(b.total).toBe(15050);
    expect(b.anterior).toBe(10000);
    expect(b.pagamentos).toBe(10000);
    expect(b.encargos).toBe(50);
    expect(b.previsto).toBe(15000);
    const aberta = fatura(r, "2027-04");
    expect(aberta.situacao).toBe("aberta");
    expect(aberta.anterior).toBe(0);
    expect(aberta.total).toBe(4000);
  });

  it("fatura já vencida e paga em parte: o que sobrou entra na seguinte", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-20",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 30000 }],
      lancamentos: [
        l("compra", "2027-02-10", 300, { faturaId: "A", rotulo: "2027-03" }),
        l("pagamento", "2027-03-07", 200, { rotulo: "2027-04" }),
        l("compra", "2027-03-10", 50, { rotulo: "2027-04" }),
      ],
    });
    const aberta = fatura(r, "2027-04");
    expect(aberta.anterior).toBe(30000);
    expect(aberta.pagamentos).toBe(20000);
    expect(aberta.total).toBe(15000);
  });

  it("pagou a mais: o excesso abate a fatura seguinte", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-20",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 10000 }],
      lancamentos: [
        l("compra", "2027-02-10", 100, { faturaId: "A", rotulo: "2027-03" }),
        l("pagamento", "2027-03-07", 130, { rotulo: "2027-04" }),
        l("compra", "2027-03-10", 50, { rotulo: "2027-04" }),
      ],
    });
    expect(fatura(r, "2027-04").total).toBe(2000);
  });

  it("pagamento adiantado: a fatura fica em zero e o crédito passa para a seguinte", () => {
    // Banco que liga o pagamento à fatura que ele paga (feito depois do vencimento dela).
    const r = faturasDoCartao({
      hoje: "2027-03-29",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 0 }],
      lancamentos: [
        l("compra", "2027-02-10", 20, { faturaId: "A", rotulo: "2027-03" }),
        l("estorno", "2027-02-12", 20, { faturaId: "A" }),
        l("compra", "2027-03-05", 80, { rotulo: "2027-04" }),
        l("pagamento", "2027-03-20", 100, { faturaId: "A" }),
        l("compra", "2027-04-10", 50, { rotulo: "2027-05" }),
      ],
    });
    const abril = fatura(r, "2027-04");
    expect(abril.pagamentos).toBe(10000);
    expect(abril.total).toBe(-2000);
    expect(abril.aPagar).toBe(0);
    const maio = fatura(r, "2027-05");
    expect(maio.anterior).toBe(-2000);
    expect(maio.total).toBe(3000);
  });

  it("banco que liga o pagamento à fatura do ciclo: fica nela", () => {
    const r = faturasDoCartao({
      hoje: "2027-04-02",
      cartao,
      oficiais: [
        { id: "A", vencimento: "2027-03-07", total: 5000 },
        { id: "B", vencimento: "2027-04-07", total: 7000 },
      ],
      lancamentos: [
        l("pagamento", "2027-03-07", 50, { faturaId: "B" }),
        l("compra", "2027-03-15", 70, { faturaId: "B", rotulo: "2027-04" }),
      ],
    });
    expect(r.mesDe.get("t" + (seq - 1))).toBe("2027-04");
    expect(fatura(r, "2027-04").previsto).toBe(7000);
  });

  it("total oficial zero vale", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-20",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 0 }],
      lancamentos: [
        l("compra", "2027-02-10", 90, { faturaId: "A", rotulo: "2027-03" }),
      ],
    });
    expect(fatura(r, "2027-03").total).toBe(0);
    expect(fatura(r, "2027-03").encargos).toBe(-9000);
  });

  it("lançamento sem fatura nunca cai numa fatura já fechada", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-20",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 1000 }],
      lancamentos: [
        l("compra", "2027-02-10", 10, { faturaId: "A", rotulo: "2027-03" }),
        // Pendente que o banco ainda rotula com a fatura fechada.
        l("compra", "2027-02-28", 25, { rotulo: "2027-03" }),
      ],
    });
    expect(r.mesDe.get(`t${seq}`)).toBe("2027-04");
  });

  it("rótulo incoerente: a data decide; tarifa também vai pela data", () => {
    const lanc = [
      l("compra", "2027-02-02", 10, { faturaId: "A", rotulo: "2027-02" }),
      l("compra", "2027-02-20", 10, { faturaId: "A", rotulo: "2027-03" }),
      l("compra", "2027-03-03", 10, { rotulo: "2027-03" }),
      l("compra", "2027-03-10", 5, { rotulo: "2027-02", tarifa: true }),
    ];
    const mes = new Map([["A", "2027-03"]]);
    expect(deslocamentoPelasFaturas(lanc, mes)).toBeNull();
    const r = faturasDoCartao({
      hoje: "2027-03-12",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 2000 }],
      lancamentos: lanc,
    });
    expect(r.mesDe.get(lanc[2].id)).toBe("2027-04");
    expect(r.mesDe.get(lanc[3].id)).toBe("2027-04");
  });

  it("rótulo coerente com as faturas fechadas: o deslocamento vem delas", () => {
    // Banco que rotula pelo mês anterior ao do vencimento.
    const lanc = [
      l("compra", "2027-02-02", 10, { faturaId: "A", rotulo: "2027-02" }),
      l("compra", "2027-02-20", 10, { faturaId: "A", rotulo: "2027-02" }),
      l("compra", "2027-03-03", 10, { rotulo: "2027-03" }),
    ];
    const r = faturasDoCartao({
      hoje: "2027-03-12",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 2000 }],
      lancamentos: lanc,
      deslocamentoReserva: 0,
    });
    expect(r.mesDe.get(lanc[2].id)).toBe("2027-04");
  });

  it("parcelas futuras ficam nas faturas futuras, sem o saldo da aberta", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-10",
      cartao,
      oficiais: [{ id: "A", vencimento: "2027-03-07", total: 0 }],
      lancamentos: [
        l("compra", "2027-03-05", 30, { rotulo: "2027-04" }),
        l("compra", "2027-04-05", 30, { rotulo: "2027-05" }),
      ],
    });
    expect(fatura(r, "2027-04").situacao).toBe("aberta");
    expect(fatura(r, "2027-05").situacao).toBe("futura");
    expect(fatura(r, "2027-05").total).toBe(3000);
  });

  it("banco sem faturas oficiais: soma os lançamentos pelo rótulo e o deslocamento de reserva", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-10",
      cartao,
      oficiais: [],
      lancamentos: [
        l("compra", "2027-03-05", 30, { rotulo: "2027-03" }),
        l("compra", "2027-03-06", 20, { rotulo: "2027-03" }),
      ],
      deslocamentoReserva: 1,
    });
    expect(r.faturas.map((f) => [f.mes, f.total])).toEqual([["2027-04", 5000]]);
  });

  it("sem fatura oficial antes, pagamento não entra na conta (saldo anterior desconhecido)", () => {
    const r = faturasDoCartao({
      hoje: "2027-03-10",
      cartao,
      oficiais: [],
      lancamentos: [
        l("pagamento", "2027-03-07", 500, { rotulo: "2027-04" }),
        l("compra", "2027-03-05", 30, { rotulo: "2027-04" }),
      ],
    });
    expect(fatura(r, "2027-04").total).toBe(3000);
  });

  describe("parcelas de compra cancelada", () => {
    const p = (
      compra: string,
      parcela: number,
      data: string,
      reais: number,
      extra: Partial<LancamentoDoCartao> = {},
    ) => l("compra", data, reais, { compra, parcela, ...extra });

    it("1ª parcela estornada: as futuras não entram (a outra compra igual fica)", () => {
      const lanc = [
        p("X", 1, "2027-03-05", 2.23, { rotulo: "2027-04" }),
        p("X", 1, "2027-03-05", 1.94, { rotulo: "2027-04" }),
        l("estorno", "2027-03-06", 2.23),
        p("X", 2, "2027-03-05", 2.16, { rotulo: "2027-05" }),
        p("X", 2, "2027-03-05", 1.87, { rotulo: "2027-05" }),
        p("X", 3, "2027-03-05", 2.16, { rotulo: "2027-06" }),
        p("X", 3, "2027-03-05", 1.87, { rotulo: "2027-06" }),
      ];
      const r = faturasDoCartao({
        hoje: "2027-03-10",
        cartao,
        oficiais: [{ id: "A", vencimento: "2027-03-07", total: 0 }],
        lancamentos: lanc,
      });
      expect([...r.canceladas]).toEqual([lanc[3].id, lanc[5].id]);
      expect(fatura(r, "2027-04").total).toBe(194);
      expect(fatura(r, "2027-05").total).toBe(187);
      expect(fatura(r, "2027-06").total).toBe(187);
    });

    it("estorno muito depois da compra não cancela as parcelas", () => {
      const lanc = [
        p("Y", 1, "2027-03-01", 50, { rotulo: "2027-04" }),
        l("estorno", "2027-03-25", 50),
        p("Y", 2, "2027-03-01", 50, { rotulo: "2027-05" }),
      ];
      const r = faturasDoCartao({
        hoje: "2027-03-26",
        cartao,
        oficiais: [],
        lancamentos: lanc,
      });
      expect(r.canceladas.size).toBe(0);
      expect(fatura(r, "2027-05").total).toBe(5000);
    });

    it("faltou a parcela na última fatura fechada: as seguintes não entram", () => {
      const lanc = [
        p("Z", 3, "2027-01-10", 30, { faturaId: "A", rotulo: "2027-03" }),
        // A 4ª (fatura de abril, já fechada) não veio: compra cancelada.
        p("Z", 5, "2027-01-10", 30, { rotulo: "2027-05" }),
        p("Z", 6, "2027-01-10", 30, { rotulo: "2027-06" }),
        // Outra parcelada, em dia: a 2ª está na fatura fechada.
        p("W", 2, "2027-02-15", 10, { faturaId: "B", rotulo: "2027-04" }),
        p("W", 3, "2027-02-15", 10, { rotulo: "2027-05" }),
      ];
      const r = faturasDoCartao({
        hoje: "2027-04-10",
        cartao,
        oficiais: [
          { id: "A", vencimento: "2027-03-07", total: 3000 },
          { id: "B", vencimento: "2027-04-07", total: 1000 },
        ],
        lancamentos: lanc,
      });
      expect([...r.canceladas]).toEqual([lanc[1].id, lanc[2].id]);
      expect(fatura(r, "2027-05").lancamentos).toBe(1000);
      expect(r.faturas.map((f) => f.mes)).not.toContain("2027-06");
    });

    it("parcela que falta na fatura aberta não cancela a compra", () => {
      const lanc = [
        p("V", 3, "2027-01-10", 30, { faturaId: "A", rotulo: "2027-03" }),
        // A 4ª é da fatura aberta (abril) e o banco ainda não a mandou.
        p("V", 5, "2027-01-10", 30, { rotulo: "2027-05" }),
      ];
      const r = faturasDoCartao({
        hoje: "2027-03-20",
        cartao,
        oficiais: [{ id: "A", vencimento: "2027-03-07", total: 3000 }],
        lancamentos: lanc,
      });
      expect(r.canceladas.size).toBe(0);
    });

    it("sem fatura fechada na busca, a falta de parcela não diz nada", () => {
      const r = faturasDoCartao({
        hoje: "2027-04-10",
        cartao,
        oficiais: [],
        lancamentos: [p("Z", 5, "2027-01-10", 30, { rotulo: "2027-05" })],
      });
      expect(r.canceladas.size).toBe(0);
    });
  });
});
