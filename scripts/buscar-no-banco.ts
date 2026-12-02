// Busca as contas, cartões e movimentações no Open Finance (via Pluggy) e
// encaixa no arquivo de dados do app. Roda no GitHub, no repositório PRIVADO
// dos dados (.github/workflows/buscar-no-banco.yml), nunca no navegador: a
// chave secreta da Pluggy não pode ficar exposta.
//
//   npx tsx scripts/buscar-no-banco.ts buscar  <cache.json>
//   npx tsx scripts/buscar-no-banco.ts aplicar <cache.json> <financas.json> <status.json>
//
// Variáveis de ambiente (segredos e variáveis do repositório dos dados):
//   PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET  credenciais da aplicação no painel da Pluggy
//   PLUGGY_CONEXOES  uma conexão por linha: "<id da conexão> = <nome do perfil no app>"
//
// O que é impresso no log fica só em contagens: nada de valores ou descrições.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { normalizar as normalizarBanco } from "../src/lib/dados/operacoes";
import {
  aplicarOpenFinance,
  conferirCartoes,
  deslocamentoDoRotulo,
  ehCompra,
  emReais,
  lancamentoDoCartao,
  type ConexaoBuscada,
  type ContaPluggy,
  type FaturaOficial,
  nomeDoBanco,
  type StatusOpenFinance,
  type TransacaoPluggy,
} from "../src/lib/open-finance";
import { faturasDoCartao } from "../src/lib/fatura-do-cartao";

/** PLUGGY_API só existe para testar contra uma Pluggy simulada. */
const API = process.env.PLUGGY_API || "https://api.pluggy.ai";
/** Quantos dias para trás buscar a cada vez. O que já veio não se repete. */
const DIAS = 90;

export interface ConexaoNoCache {
  item: string;
  perfil: string;
  /** Nome do banco escrito na configuração (opcional). */
  apelido?: string;
  banco: string;
  situacao: StatusOpenFinance["conexoes"][number]["situacao"];
  atualizadoNoBancoEm: string | null;
  erro: string | null;
  contas: {
    conta: ContaPluggy;
    transacoes: TransacaoPluggy[];
    faturas?: FaturaOficial[];
  }[];
}

/**
 * "id = Perfil" por linha (ou separado por vírgula). Opcional: "id = Perfil = Banco"
 * para dar nome ao banco. Sem perfil: o perfil único do app.
 */
export function lerConfiguracao(
  texto: string,
): { item: string; perfil: string; apelido: string }[] {
  return texto
    .split(/[\n,;]+/)
    .map((linha) => linha.trim())
    .filter((linha) => linha && !linha.startsWith("#"))
    .map((linha) => {
      const [item, perfil = "", apelido = ""] = linha
        .split(/[=:]/)
        .map((p) => p.trim());
      return { item, perfil, apelido };
    })
    .filter((c) => /^[0-9a-f-]{20,}$/i.test(c.item));
}

const semAcento = (t: string) =>
  t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();

function situacaoDoItem(
  status: string | undefined,
): ConexaoNoCache["situacao"] {
  if (status === "UPDATED") return "ok";
  if (status === "UPDATING") return "atualizando";
  if (
    status === "LOGIN_ERROR" ||
    status === "OUTDATED" ||
    status === "WAITING_USER_INPUT"
  ) {
    return "reconectar";
  }
  return "erro";
}

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Pedido à Pluggy. Falha passageira (sem rede, muitos pedidos, instabilidade
 * do lado deles) é tentada de novo até 3 vezes, esperando cada vez mais.
 */
async function pluggy<T>(
  chave: string,
  caminho: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  for (let tentativa = 0; ; tentativa++) {
    let r: Response | null = null;
    try {
      r = await fetch(`${API}${caminho}`, {
        method: init.method ?? "GET",
        headers: {
          ...(chave ? { "X-API-KEY": chave } : {}),
          ...(init.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
    } catch {
      r = null; // sem rede
    }
    const passageira = !r || r.status === 429 || r.status >= 500;
    if (passageira && tentativa < 3) {
      await esperar(1000 * 3 ** tentativa);
      continue;
    }
    if (!r)
      throw new Error("Sem conexão com a Pluggy. Tente de novo mais tarde.");
    if (
      (r.status === 404 || r.status === 403) &&
      caminho.startsWith("/items/")
    ) {
      throw new ConexaoDeOutraAplicacao();
    }
    if (!r.ok) {
      // A Pluggy explica o erro no corpo da resposta ("message", "codeDescription").
      const corpo = (await r.json().catch(() => ({}))) as {
        message?: string;
        codeDescription?: string;
      };
      const motivo = [corpo.codeDescription, corpo.message]
        .filter(Boolean)
        .join(": ");
      throw new Error(
        `A Pluggy respondeu com erro ${r.status}${motivo ? ` (${motivo})` : ""}.`,
      );
    }
    return (await r.json()) as T;
  }
}

/** A conexão não existe nesta aplicação da Pluggy (pode ser de outra). */
class ConexaoDeOutraAplicacao extends Error {
  constructor() {
    super(
      "Conexão não encontrada em nenhuma aplicação da Pluggy. Confira o id em PLUGGY_CONEXOES: ele vem da aplicação Demo de quem conectou.",
    );
  }
}

/**
 * As aplicações da Pluggy configuradas. O conector MeuPluggy só entrega os
 * dados de quem é dono da aplicação, então cada pessoa da casa tem a sua:
 * PLUGGY_CLIENT_ID / PLUGGY_CLIENT_SECRET (a primeira) e, para as outras,
 * PLUGGY_CLIENT_ID_2 / PLUGGY_CLIENT_SECRET_2, até _5.
 */
function aplicacoesConfiguradas() {
  const lista: { nome: string; clientId: string; clientSecret: string }[] = [];
  for (const sufixo of ["", "_2", "_3", "_4", "_5"]) {
    const clientId = process.env[`PLUGGY_CLIENT_ID${sufixo}`]?.trim();
    const clientSecret = process.env[`PLUGGY_CLIENT_SECRET${sufixo}`]?.trim();
    if (clientId && clientSecret)
      lista.push({ nome: `PLUGGY_CLIENT_ID${sufixo}`, clientId, clientSecret });
  }
  return lista;
}

interface ItemPluggy {
  status?: string;
  lastUpdatedAt?: string | null;
  connector?: { name?: string };
}

/**
 * Pede aos bancos dados novos e espera terminar, até 2 minutos e meio. Se o
 * banco não deixar agora, segue com os dados que a Pluggy já tem.
 *
 * Conexões feitas pelo Meu Pluggy não aceitam esse pedido (a Pluggy responde
 * "MeuPluggy item cant be updated"): o próprio Meu Pluggy atualiza com os
 * bancos sozinho, e a busca pega o que ele já tem.
 */
async function atualizarNosBancos(chave: string, itens: string[]) {
  let doMeuPluggy = 0;
  const pedidos = await Promise.all(
    itens.map(async (item) => {
      try {
        await pluggy(chave, `/items/${item}`, { method: "PATCH", body: {} });
        return true;
      } catch (e) {
        const motivo = e instanceof Error ? e.message : String(e);
        if (/meu ?pluggy/i.test(motivo)) doMeuPluggy++;
        else console.log(`  Atualizar no banco: ${motivo}`);
        return false;
      }
    }),
  );
  if (doMeuPluggy)
    console.log(
      `Atualização nos bancos: ${doMeuPluggy} conexão(ões) do Meu Pluggy, que atualiza com os ` +
        "bancos sozinho; a busca pega os dados mais novos que ele já tem.",
    );
  if (doMeuPluggy === itens.length) return;
  const pendentes = new Set(itens.filter((_, i) => pedidos[i]));
  const limite = Date.now() + 150_000;
  while (pendentes.size && Date.now() < limite) {
    await esperar(5000);
    for (const item of [...pendentes]) {
      const dados = await pluggy<ItemPluggy>(chave, `/items/${item}`).catch(
        () => null,
      );
      if (dados && dados.status !== "UPDATING") pendentes.delete(item);
    }
  }
  const prontas = pedidos.filter(Boolean).length - pendentes.size;
  console.log(
    `Atualização nos bancos: ${prontas} de ${itens.length} conexão(ões) prontas` +
      (pendentes.size
        ? `, ${pendentes.size} ainda atualizando (fica para a próxima busca).`
        : "."),
  );
}

async function buscar(cache: string) {
  const clientId = process.env.PLUGGY_CLIENT_ID;
  if (!clientId || !process.env.PLUGGY_CLIENT_SECRET)
    throw new Error("Faltam PLUGGY_CLIENT_ID e PLUGGY_CLIENT_SECRET.");
  const config = lerConfiguracao(process.env.PLUGGY_CONEXOES ?? "");
  if (!config.length)
    throw new Error("PLUGGY_CONEXOES está vazia: informe os ids das conexões.");

  // Entra em cada aplicação. A chave do pedido de login não existe ainda:
  // "pluggy()" vai sem ela. Uma aplicação recusada não impede as outras.
  const chaves: string[] = [];
  for (const app of aplicacoesConfiguradas()) {
    try {
      const { apiKey } = await pluggy<{ apiKey: string }>("", "/auth", {
        method: "POST",
        body: { clientId: app.clientId, clientSecret: app.clientSecret },
      });
      chaves.push(apiKey);
    } catch (e) {
      console.log(
        `${app.nome}: a Pluggy recusou as credenciais (${e instanceof Error ? e.message : e}).`,
      );
    }
  }
  if (!chaves.length)
    throw new Error("A Pluggy recusou as credenciais de todas as aplicações.");

  // Cada conexão é de uma aplicação: acha qual (a primeira que a conhece).
  const chaveDo = new Map<string, string>();
  const itemDe = new Map<string, ItemPluggy>();
  for (const { item } of config) {
    for (const chave of chaves) {
      try {
        itemDe.set(item, await pluggy<ItemPluggy>(chave, `/items/${item}`));
        chaveDo.set(item, chave);
        break;
      } catch (e) {
        if (!(e instanceof ConexaoDeOutraAplicacao)) break;
      }
    }
  }

  const desde = new Date(Date.now() - DIAS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const conexoes: ConexaoNoCache[] = [];

  if (process.env.ATUALIZAR_NO_BANCO) {
    for (const chave of chaves) {
      const daqui = config
        .map((c) => c.item)
        .filter((i) => chaveDo.get(i) === chave);
      if (daqui.length) await atualizarNosBancos(chave, daqui);
    }
  }

  for (const { item, perfil, apelido } of config) {
    const apiKey = chaveDo.get(item) ?? chaves[0];
    const conexao: ConexaoNoCache = {
      item,
      perfil,
      apelido,
      banco: "Banco",
      situacao: "erro",
      atualizadoNoBancoEm: null,
      erro: null,
      contas: [],
    };
    conexoes.push(conexao);
    try {
      const dados =
        process.env.ATUALIZAR_NO_BANCO || !itemDe.has(item)
          ? await pluggy<ItemPluggy>(apiKey, `/items/${item}`)
          : itemDe.get(item)!;
      const conector = dados.connector?.name
        ?.replace(/^\s*meu\s*pluggy\s*[-–:]?\s*/i, "")
        .trim();
      conexao.situacao = situacaoDoItem(dados.status);
      conexao.atualizadoNoBancoEm = dados.lastUpdatedAt ?? null;

      const { results: contas } = await pluggy<{ results: ContaPluggy[] }>(
        apiKey,
        `/accounts?itemId=${item}`,
      );
      for (const conta of contas) {
        const transacoes: TransacaoPluggy[] = [];
        let proxima: string | null = `?accountId=${conta.id}&dateFrom=${desde}`;
        while (proxima) {
          const pagina: { results: TransacaoPluggy[]; next: string | null } =
            await pluggy(apiKey, `/v2/transactions${proxima}`);
          transacoes.push(...pagina.results);
          proxima = pagina.next;
        }
        // Cartão: as faturas fechadas, para saber se sobrou saldo sem pagar.
        let faturas: FaturaOficial[] | undefined;
        if (conta.type === "CREDIT") {
          faturas = await pluggy<{
            results: { id: string; dueDate: string; totalAmount: number }[];
          }>(apiKey, `/bills?accountId=${conta.id}`)
            .then((r) =>
              r.results.map((f) => ({
                id: f.id,
                dueDate: f.dueDate,
                totalAmount: f.totalAmount,
              })),
            )
            .catch(() => undefined);
        }
        conexao.contas.push({ conta, transacoes, faturas });
      }
      conexao.banco =
        apelido ||
        nomeDoBanco(contas) ||
        conector ||
        contas[0]?.marketingName?.trim() ||
        "Banco";
      console.log(
        `Conexão ${conexoes.length}: ${conexao.contas.length} conta(s), ` +
          `${conexao.contas.reduce((s, c) => s + c.transacoes.length, 0)} movimentação(ões).`,
      );
      if (process.env.DIAGNOSTICO) {
        diagnostico(conexao);
        conciliacao(conexao);
        for (const { conta } of conexao.contas.filter(
          (c) => c.conta.type === "CREDIT",
        )) {
          try {
            const faturas = await pluggy<{
              results: {
                id: string;
                dueDate: string;
                totalAmount: number;
                minimumPaymentAmount?: number | null;
                financeCharges?: { type?: string; amount?: number }[];
              }[];
            }>(apiKey, `/bills?accountId=${conta.id}`);
            // As mais recentes primeiro (a lista não vem em ordem garantida).
            const recentes = [...faturas.results]
              .sort((a, b) =>
                String(b.dueDate).localeCompare(String(a.dueDate)),
              )
              .slice(0, 4);
            for (const f of recentes) {
              const encargos = (f.financeCharges ?? [])
                .map((c) => `${c.type}=${c.amount}`)
                .join(",");
              console.log(
                `    fatura oficial: vence=${String(f.dueDate).slice(0, 10)} total=${f.totalAmount} minimo=${f.minimumPaymentAmount ?? "-"}${encargos ? ` encargos=${encargos}` : ""} id=${f.id.slice(0, 8)}`,
              );
            }
          } catch (e) {
            console.log(
              `    faturas oficiais: ${e instanceof Error ? e.message : e}`,
            );
          }
        }
      }
    } catch (e) {
      conexao.situacao = "erro";
      conexao.erro = e instanceof Error ? e.message : "Erro desconhecido.";
      console.log(`Conexão ${conexoes.length}: ${conexao.erro}`);
    }
  }
  writeFileSync(
    cache,
    JSON.stringify({ buscadoEm: new Date().toISOString(), conexoes }),
  );
}

/**
 * Resumo para conferir cartões com o app do banco (só com DIAGNOSTICO=1): datas
 * do cartão e, por fatura e situação, quantas compras e quanto somam.
 */
function diagnostico(conexao: ConexaoNoCache) {
  for (const { conta, transacoes } of conexao.contas) {
    const c = conta.creditData;
    console.log(
      `  ${conexao.banco} · ${conta.type}/${conta.subtype} · ${conta.marketingName ?? conta.name}` +
        (c
          ? ` · fecha=${c.balanceCloseDate ?? "-"} vence=${c.balanceDueDate ?? "-"}` +
            ` limite=${c.creditLimit ?? "-"} livre=${c.availableCreditLimit ?? "-"} saldo=${conta.balance}`
          : ` · saldo=${conta.balance}`),
    );
    if (conta.type !== "CREDIT") continue;
    const grupos = new Map<
      string,
      { n: number; soma: number; de: string; ate: string }
    >();
    for (const t of transacoes) {
      const m = t.creditCardMetadata ?? {};
      const chave = `fatura=${m.billForecastDate ?? "?"} ${t.status ?? "POSTED"} ${t.type}`;
      const g = grupos.get(chave) ?? { n: 0, soma: 0, de: "9999", ate: "0000" };
      const dia = String(t.date).slice(0, 10);
      g.n++;
      g.soma += t.amount;
      if (dia < g.de) g.de = dia;
      if (dia > g.ate) g.ate = dia;
      grupos.set(chave, g);
    }
    for (const [chave, g] of [...grupos].sort()) {
      console.log(
        `    ${chave}: ${g.n} · soma=${g.soma.toFixed(2)} · ${g.de}..${g.ate}`,
      );
    }
    // Amostra das movimentações recentes, campo a campo.
    const recentes = transacoes
      .filter(
        (t) =>
          String(t.date).slice(0, 10) >=
          new Date(Date.now() - 18 * 86_400_000).toISOString().slice(0, 10),
      )
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .slice(0, 40);
    for (const t of recentes) {
      const m = (t.creditCardMetadata ?? {}) as Record<string, unknown>;
      console.log(
        `    · ${String(t.date).slice(0, 10)} ${t.status ?? "-"} ${t.type} ${t.amount}${t.amountInAccountCurrency != null ? ` (R$ ${t.amountInAccountCurrency})` : ""}` +
          ` parc=${m.installmentNumber ?? "-"}/${m.totalInstallments ?? "-"} tot=${m.totalAmount ?? "-"}` +
          ` compra=${String(m.purchaseDate ?? "-").slice(0, 10)} rot=${m.billForecastDate ?? "-"}` +
          ` post=${m.billPostDate ?? "-"} bill=${String(m.billId ?? "-").slice(0, 8)}` +
          ` cat=${t.category ?? "-"} desc=${t.description.slice(0, 22)}`,
      );
    }
  }
}

/**
 * Conciliação (só com DIAGNOSTICO=1): por fatura oficial, o que o banco ligou
 * a ela (billId), separado em compras, estornos e pagamentos, e se a regra
 * "total anterior + compras − estornos − pagamentos" dá o total oficial.
 * Os lançamentos sem fatura aparecem por rótulo (billForecastDate).
 */
const addMesDiag = (mes: string, n: number) => {
  const [a, m] = mes.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

/** Calendário dos cartões já no app (fechamento e vencimento), pela conta do banco. */
const cartoesNoApp = new Map<
  string,
  { diaFechamento: number; diaVencimento: number }
>();

function conciliacao(conexao: ConexaoNoCache) {
  // Na Action, os dados ficam ao lado do código do app (../dados).
  if (!cartoesNoApp.size && existsSync("../dados/financas.json")) {
    try {
      const d = JSON.parse(readFileSync("../dados/financas.json", "utf8")) as {
        cartoes?: {
          externoId?: string;
          diaFechamento: number;
          diaVencimento: number;
        }[];
      };
      for (const c of d.cartoes ?? [])
        if (c.externoId) cartoesNoApp.set(c.externoId, c);
    } catch {
      // Sem o calendário do app: usa o que o banco informa.
    }
  }
  const r = (v: number) => v.toFixed(2);
  for (const { conta, transacoes, faturas } of conexao.contas) {
    if (conta.type !== "CREDIT") continue;
    console.log(
      `  conciliação ${conexao.banco} · ${conta.marketingName ?? conta.name}`,
    );
    const grupos = new Map<
      string,
      {
        compras: number;
        estornos: number;
        pagos: number;
        n: number;
        rot: Set<string>;
        de: string;
        ate: string;
        pend: number;
      }
    >();
    for (const bruta of transacoes) {
      const t = emReais(bruta);
      const m = t.creditCardMetadata ?? {};
      const chave = m.billId
        ? `bill:${m.billId}`
        : `rot:${m.billForecastDate ?? "?"}`;
      const g = grupos.get(chave) ?? {
        compras: 0,
        estornos: 0,
        pagos: 0,
        n: 0,
        rot: new Set(),
        de: "9999",
        ate: "0000",
        pend: 0,
      };
      const v = Math.abs(t.amount);
      if (t.type === "DEBIT") g.compras += t.amount;
      else if (ehCompra(t)) g.estornos += v;
      else g.pagos += v;
      g.n++;
      if (t.status === "PENDING") g.pend++;
      g.rot.add(String(m.billForecastDate ?? "?"));
      const dia = String(t.date).slice(0, 10);
      if (dia < g.de) g.de = dia;
      if (dia > g.ate) g.ate = dia;
      grupos.set(chave, g);
    }
    const linha = (
      nome: string,
      g: NonNullable<ReturnType<typeof grupos.get>>,
    ) =>
      `${nome} n=${g.n}${g.pend ? ` (pend ${g.pend})` : ""} compras=${r(g.compras)} estornos=${r(g.estornos)} pagos=${r(g.pagos)} rot=${[...g.rot].join("/")} ${g.de}..${g.ate}`;
    const oficiais = [...(faturas ?? [])].sort((a, b) =>
      String(a.dueDate).localeCompare(String(b.dueDate)),
    );
    let anterior: number | null = null;
    for (const f of oficiais) {
      const g = f.id ? grupos.get(`bill:${f.id}`) : undefined;
      const previsto =
        anterior != null && g
          ? anterior + g.compras - g.estornos - g.pagos
          : null;
      console.log(
        `    fatura vence=${String(f.dueDate).slice(0, 10)} oficial=${r(f.totalAmount)}` +
          (previsto != null
            ? ` regra=${r(previsto)} dif=${r(f.totalAmount - previsto)}`
            : "") +
          (g ? ` · ${linha("", g)}` : " · sem lançamentos ligados"),
      );
      if (f.id) grupos.delete(`bill:${f.id}`);
      anterior = f.totalAmount;
    }
    for (const [chave, g] of [...grupos].sort())
      console.log(`    ${linha(chave.slice(0, 13), g)}`);

    // A regra nova, com o calendário do cartão no app (quando já existe).
    const hoje =
      process.env.BUSCA_HOJE ?? new Date().toISOString().slice(0, 10);
    const cartao = cartoesNoApp.get(conta.id) ?? {
      diaFechamento:
        Number(String(conta.creditData?.balanceCloseDate ?? "").slice(8, 10)) ||
        1,
      diaVencimento:
        Number(String(conta.creditData?.balanceDueDate ?? "").slice(8, 10)) ||
        10,
    };
    const { faturas: calculadas } = faturasDoCartao({
      lancamentos: transacoes.map(lancamentoDoCartao),
      oficiais: (faturas ?? []).map((f) => ({
        id: f.id,
        vencimento: String(f.dueDate).slice(0, 10),
        total: Math.round(f.totalAmount * 100),
      })),
      cartao,
      hoje,
      deslocamentoReserva: deslocamentoDoRotulo(transacoes, cartao, hoje),
    });
    const c = (v: number | null) => (v == null ? "-" : (v / 100).toFixed(2));
    for (const f of calculadas
      .filter((f) => f.mes >= addMesDiag(hoje.slice(0, 7), -3))
      .slice(0, 8)) {
      console.log(
        `    regra ${f.mes} ${f.situacao}: anterior=${c(f.anterior)} pagos=${c(f.pagamentos)} lanc=${c(f.lancamentos)} encargos=${c(f.encargos)} total=${c(f.total)} a pagar=${c(f.aPagar)}` +
          (f.previsto != null
            ? ` previsto=${c(f.previsto)} dif=${c(f.total - f.previsto)}`
            : ""),
      );
    }
  }
}

function aplicar(cache: string, arquivo: string, arquivoStatus: string) {
  const lido = JSON.parse(readFileSync(cache, "utf8")) as {
    buscadoEm: string;
    conexoes: ConexaoNoCache[];
  };
  if (!existsSync(arquivo)) {
    throw new Error(
      "O arquivo de dados ainda não existe: abra o site e crie um perfil antes.",
    );
  }
  const banco = normalizarBanco(JSON.parse(readFileSync(arquivo, "utf8")));

  const prontas: ConexaoBuscada[] = [];
  for (const c of lido.conexoes) {
    if (c.erro) continue;
    // Sem nome na linha: com um perfil só, é dele; com mais, fica com quem já
    // recebeu as contas desta conexão (assim a entrada de outra pessoa no app
    // não tira os bancos de quem já usava).
    const ids = new Set(c.contas.map((x) => x.conta.id));
    const dono =
      banco.carteiras.find((k) => k.externoId && ids.has(k.externoId))
        ?.perfilId ??
      banco.cartoes.find((k) => k.externoId && ids.has(k.externoId))?.perfilId;
    const perfil = c.perfil
      ? banco.perfis.find((p) => semAcento(p.nome) === semAcento(c.perfil))
      : banco.perfis.length === 1
        ? banco.perfis[0]
        : banco.perfis.find((p) => p.id === dono);
    if (!perfil) {
      c.situacao = "erro";
      c.erro = c.perfil
        ? `Não há perfil chamado "${c.perfil}" no app.`
        : "Há mais de um perfil: diga de quem é esta conexão (id = Nome).";
      continue;
    }
    c.perfil = perfil.nome;
    prontas.push({ perfilId: perfil.id, banco: c.banco, contas: c.contas });
  }

  const hoje =
    process.env.BUSCA_HOJE ||
    new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10); // horário de Brasília
  const importado = aplicarOpenFinance(banco, prontas, hoje);
  if (process.env.DIAGNOSTICO)
    for (const l of conferirCartoes(banco, prontas, hoje)) console.log(l);
  writeFileSync(arquivo, JSON.stringify(banco, null, 1));

  const status: StatusOpenFinance = {
    buscadoEm: lido.buscadoEm,
    conexoes: lido.conexoes.map((c) => ({
      banco: c.banco,
      perfil: c.perfil,
      situacao: c.situacao,
      atualizadoNoBancoEm: c.atualizadoNoBancoEm,
      contas: c.contas.length,
      erro: c.erro,
    })),
    importado,
  };
  writeFileSync(arquivoStatus, JSON.stringify(status, null, 1));
  console.log(
    `Importado: ${importado.transacoes} transação(ões), ${importado.compras} compra(s), ` +
      `${importado.carteirasNovas} carteira(s) e ${importado.cartoesNovos} cartão(ões) novos, ` +
      `${importado.ligadas} já lançada(s) à mão, ${importado.pagas} conta(s) marcada(s) como paga(s).`,
  );
}

async function principal() {
  const [modo, ...args] = process.argv.slice(2);
  if (modo === "buscar" && args[0]) return buscar(args[0]);
  if (modo === "aplicar" && args.length === 3)
    return aplicar(args[0], args[1], args[2]);
  throw new Error(
    "Uso: buscar <cache.json> | aplicar <cache.json> <financas.json> <status.json>",
  );
}

if (
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/buscar-no-banco.ts")
) {
  principal().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
