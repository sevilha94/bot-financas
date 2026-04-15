// ============================================================
//  BOT DE FINANÇAS PESSOAIS - WhatsApp + Claude AI
//  Versão 2.0 — com sistema de parcelas e avisos mensais
// ============================================================

require('dotenv').config();

const express    = require('express');
const bodyParser = require('body-parser');
const Anthropic  = require('@anthropic-ai/sdk');
const twilio     = require('twilio');
const fs         = require('fs');
const path       = require('path');
const cron       = require('node-cron'); // Agendador de tarefas

const app  = express();
const PORT = process.env.PORT || 3000;
app.use(bodyParser.urlencoded({ extended: false }));
app.use(express.json());

// ============================================================
//  BANCO DE DADOS EM ARQUIVO JSON
// ============================================================
const DB_FILE = path.join(__dirname, 'financas.json');

function carregarDados() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ lancamentos: [], compromissos: [] }, null, 2));
  }
  const dados = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  // Garante que o campo compromissos existe mesmo em arquivos antigos
  if (!dados.compromissos) dados.compromissos = [];
  return dados;
}

function salvarDados(dados) {
  fs.writeFileSync(DB_FILE, JSON.stringify(dados, null, 2));
}

function registrarLancamento(numero, tipo, valor, categoria, descricao, data) {
  const dados = carregarDados();
  dados.lancamentos.push({ numero, tipo, valor, categoria, descricao, data });
  salvarDados(dados);
}

// Salva um novo compromisso parcelado
function registrarCompromisso(numero, nome, valorParcela, parcelasRestantes) {
  const dados = carregarDados();
  // Verifica se já existe um compromisso com esse nome para atualizar
  const idx = dados.compromissos.findIndex(
    c => c.numero === numero && c.nome.toLowerCase() === nome.toLowerCase()
  );
  if (idx >= 0) {
    dados.compromissos[idx].parcelasRestantes = parcelasRestantes;
    dados.compromissos[idx].valorParcela      = valorParcela;
  } else {
    dados.compromissos.push({ numero, nome, valorParcela, parcelasRestantes });
  }
  salvarDados(dados);
}

// Reduz 1 parcela de um compromisso existente ao pagar
function pagarParcelaExistente(numero, nome) {
  const dados = carregarDados();
  const idx = dados.compromissos.findIndex(
    c => c.numero === numero && c.nome.toLowerCase().includes(nome.toLowerCase())
  );
  if (idx < 0) return null; // Não encontrou
  dados.compromissos[idx].parcelasRestantes -= 1;
  const compromisso = dados.compromissos[idx];
  if (compromisso.parcelasRestantes <= 0) {
    dados.compromissos.splice(idx, 1); // Remove se quitou tudo
  }
  salvarDados(dados);
  return compromisso;
}

function buscarCompromissos(numero) {
  const dados = carregarDados();
  return (dados.compromissos || []).filter(c => c.numero === numero && c.parcelasRestantes > 0);
}

function buscarLancamentos(numero, periodo, categoria, mes, ano) {
  const dados = carregarDados();
  const hoje  = new Date();

  return dados.lancamentos.filter(l => {
    if (l.numero !== numero) return false;
    if (periodo === 'DIA') {
      return l.data === hoje.toISOString().split('T')[0];
    } else if (periodo === 'SEMANA') {
      const inicioSemana = new Date(hoje);
      inicioSemana.setDate(hoje.getDate() - 7);
      return l.data >= inicioSemana.toISOString().split('T')[0];
    } else if (periodo === 'MES_ATUAL') {
      const anoAtual = hoje.getFullYear();
      const mesAtual = String(hoje.getMonth() + 1).padStart(2, '0');
      return l.data.startsWith(`${anoAtual}-${mesAtual}`);
    } else if (periodo === 'MES_ESPECIFICO' && mes) {
      const anoConsulta  = ano || hoje.getFullYear();
      const mesFormatado = String(mes).padStart(2, '0');
      return l.data.startsWith(`${anoConsulta}-${mesFormatado}`);
    }
    return true;
  }).filter(l => {
    if (!categoria) return true;
    return l.categoria?.toLowerCase() === categoria.toLowerCase();
  });
}

// ============================================================
//  IA — ANTHROPIC + TWILIO
// ============================================================
const anthropic     = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const twilioClient  = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const TWILIO_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER;

async function interpretarMensagem(mensagem) {
  const hoje = new Date().toISOString().split('T')[0];

  const resposta = await anthropic.messages.create({
    model     : 'claude-haiku-4-5-20251001',
    max_tokens: 600,
    system    : `
      Você é um assistente de finanças pessoais. Analise a mensagem e responda APENAS com JSON válido, sem texto extra.

      Formatos possíveis:

      1. Registro de GASTO simples:
      {"acao":"registrar","tipo":"gasto","valor":NUMBER,"categoria":"CATEGORIA","descricao":"DESCRICAO","data":"${hoje}"}

      2. Registro de RECEITA:
      {"acao":"registrar","tipo":"receita","valor":NUMBER,"categoria":"CATEGORIA","descricao":"DESCRICAO","data":"${hoje}"}

      3. Registro de PARCELA (quando menciona "parcela", "prestação", "faltam X parcelas", "em X vezes"):
      {"acao":"parcela","nome":"NOME_DO_COMPROMISSO","valor":NUMBER,"parcelasRestantes":NUMBER,"data":"${hoje}"}
      Exemplo: "paguei 1 parcela do casamento de 500 e faltam 9" → {"acao":"parcela","nome":"casamento","valor":500,"parcelasRestantes":9,"data":"${hoje}"}

      4. Pagamento de parcela já cadastrada (quando diz "paguei parcela do X" sem mencionar valor ou total):
      {"acao":"pagar_parcela","nome":"NOME_DO_COMPROMISSO","data":"${hoje}"}

      5. Consulta de PARCELAS pendentes ("parcelas", "compromissos", "o que tenho a pagar"):
      {"acao":"listar_parcelas"}

      6. Consulta geral:
      {"acao":"consultar","periodo":"MES_ATUAL|SEMANA|DIA|TUDO","categoria":"CATEGORIA_OU_NULL"}

      7. Consulta de mês específico:
      {"acao":"consultar","periodo":"MES_ESPECIFICO","mes":NUMERO_DO_MES,"ano":ANO,"categoria":"CATEGORIA_OU_NULL"}
      Meses: janeiro=1, fevereiro=2, março=3, abril=4, maio=5, junho=6, julho=7, agosto=8, setembro=9, outubro=10, novembro=11, dezembro=12

      8. Se não entender:
      {"acao":"ajuda"}

      Categorias: alimentação, transporte, saúde, lazer, moradia, educação, roupas, salário, freelance, outros.
      Valores: só o número. "500 reais" → 500, "R$ 120,50" → 120.50
    `,
    messages: [{ role: 'user', content: mensagem }],
  });

  const texto = resposta.content[0].text.trim();
  console.log('🔍 Resposta bruta da IA:', texto);
  try {
    const match = texto.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    return { acao: 'ajuda' };
  } catch {
    return { acao: 'ajuda' };
  }
}

// ============================================================
//  RESUMO FINANCEIRO
// ============================================================
const NOMES_MESES = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];

function gerarResumo(numero, periodo, categoria, mes, ano) {
  const lancamentos = buscarLancamentos(numero, periodo, categoria, mes, ano);

  let tituloPeriodo = '';
  if (periodo === 'MES_ESPECIFICO' && mes) {
    tituloPeriodo = ` — ${NOMES_MESES[mes - 1]}${ano ? '/' + ano : ''}`;
  } else if (periodo === 'SEMANA') {
    tituloPeriodo = ' — Últimos 7 dias';
  } else if (periodo === 'DIA') {
    tituloPeriodo = ' — Hoje';
  }

  if (lancamentos.length === 0) {
    return `📭 Nenhum lançamento encontrado${tituloPeriodo}.`;
  }

  const totalGastos  = lancamentos.filter(l => l.tipo === 'gasto').reduce((s, l) => s + l.valor, 0);
  const totalReceita = lancamentos.filter(l => l.tipo === 'receita').reduce((s, l) => s + l.valor, 0);
  const saldo        = totalReceita - totalGastos;

  const porCategoria = {};
  lancamentos.filter(l => l.tipo === 'gasto').forEach(l => {
    const cat = l.categoria || 'outros';
    porCategoria[cat] = (porCategoria[cat] || 0) + l.valor;
  });

  let texto = `📊 *Resumo Financeiro${tituloPeriodo}*\n\n`;
  texto += `💚 Receitas: R$ ${totalReceita.toFixed(2)}\n`;
  texto += `❤️ Gastos:   R$ ${totalGastos.toFixed(2)}\n`;
  texto += `${saldo >= 0 ? '😊' : '😟'} Saldo:    R$ ${saldo.toFixed(2)}\n\n`;

  if (Object.keys(porCategoria).length > 0) {
    texto += `📂 *Gastos por categoria:*\n`;
    Object.entries(porCategoria)
      .sort((a, b) => b[1] - a[1])
      .forEach(([cat, val]) => {
        texto += `  • ${cat}: R$ ${val.toFixed(2)}\n`;
      });
    texto += '\n';
  }

  texto += `📝 *Últimos lançamentos:*\n`;
  lancamentos.slice(-5).reverse().forEach(l => {
    const emoji = l.tipo === 'gasto' ? '❌' : '✅';
    texto += `${emoji} ${l.data} — ${l.descricao || l.categoria} — R$ ${l.valor.toFixed(2)}\n`;
  });

  // Mostra parcelas pendentes ao final do resumo
  const compromissos = buscarCompromissos(numero);
  if (compromissos.length > 0) {
    const totalParcelas = compromissos.reduce((s, c) => s + c.valorParcela, 0);
    texto += `\n📋 *Parcelas pendentes (próximo mês):*\n`;
    compromissos.forEach(c => {
      texto += `  • ${c.nome}: R$ ${c.valorParcela.toFixed(2)} (${c.parcelasRestantes}x restantes)\n`;
    });
    texto += `  Total previsto: R$ ${totalParcelas.toFixed(2)}\n`;
  }

  return texto;
}

function gerarListaParcelas(numero) {
  const compromissos = buscarCompromissos(numero);
  if (compromissos.length === 0) {
    return '✅ Você não tem nenhuma parcela pendente cadastrada!';
  }
  const total = compromissos.reduce((s, c) => s + c.valorParcela, 0);
  let texto = `📋 *Suas parcelas pendentes:*\n\n`;
  compromissos.forEach(c => {
    texto += `• *${c.nome}*: R$ ${c.valorParcela.toFixed(2)}/mês — ${c.parcelasRestantes}x restantes\n`;
    texto += `  Total restante: R$ ${(c.valorParcela * c.parcelasRestantes).toFixed(2)}\n\n`;
  });
  texto += `💸 *Total mensal em parcelas: R$ ${total.toFixed(2)}*`;
  return texto;
}

// ============================================================
//  AVISO AUTOMÁTICO — Roda todo dia 1 às 8h da manhã
// ============================================================
async function enviarAvisoMensalParcelas() {
  console.log('📅 Rodando aviso mensal de parcelas...');
  const dados = carregarDados();
  const mesAtual = NOMES_MESES[new Date().getMonth()];

  // Agrupa compromissos por número de telefone
  const porNumero = {};
  (dados.compromissos || []).forEach(c => {
    if (c.parcelasRestantes > 0) {
      if (!porNumero[c.numero]) porNumero[c.numero] = [];
      porNumero[c.numero].push(c);
    }
  });

  // Envia mensagem para cada usuário que tem parcelas
  for (const [numero, compromissos] of Object.entries(porNumero)) {
    const total = compromissos.reduce((s, c) => s + c.valorParcela, 0);
    let mensagem = `🗓️ *Olá! Início de ${mesAtual}*\n\n`;
    mensagem += `📋 *Parcelas que vencem este mês:*\n\n`;
    compromissos.forEach(c => {
      mensagem += `• *${c.nome}*: R$ ${c.valorParcela.toFixed(2)} (${c.parcelasRestantes}x restantes)\n`;
    });
    mensagem += `\n💸 *Total em parcelas: R$ ${total.toFixed(2)}*\n\n`;
    mensagem += `_Quando pagar, me avise: "paguei parcela do ${compromissos[0].nome}"_`;

    try {
      await twilioClient.messages.create({
        from: TWILIO_NUMBER,
        to  : numero,
        body: mensagem,
      });
      console.log(`✅ Aviso mensal enviado para ${numero}`);
    } catch (erro) {
      console.error(`❌ Erro ao enviar aviso para ${numero}:`, erro.message);
    }
  }
}

// Agenda para todo dia 1 do mês às 8h da manhã
cron.schedule('0 8 1 * *', enviarAvisoMensalParcelas);
console.log('⏰ Aviso mensal de parcelas agendado para todo dia 1 às 8h');

// ============================================================
//  WEBHOOK — Recebe mensagens do WhatsApp
// ============================================================
app.post('/webhook', async (req, res) => {
  const mensagem = req.body.Body?.trim();
  const numero   = req.body.From;

  if (!mensagem || !numero) return res.sendStatus(400);
  console.log(`📩 Mensagem de ${numero}: "${mensagem}"`);

  let respostaTexto = '';

  try {
    const interpretacao = await interpretarMensagem(mensagem);
    console.log('🤖 Interpretação:', interpretacao);

    if (interpretacao.acao === 'registrar') {
      registrarLancamento(numero, interpretacao.tipo, interpretacao.valor,
        interpretacao.categoria || 'outros', interpretacao.descricao || '', interpretacao.data);
      const emoji = interpretacao.tipo === 'gasto' ? '❌' : '✅';
      respostaTexto = `${emoji} *Registrado!*\n\n`
        + `Tipo: ${interpretacao.tipo}\n`
        + `Valor: R$ ${Number(interpretacao.valor).toFixed(2)}\n`
        + `Categoria: ${interpretacao.categoria || 'outros'}\n`
        + `Descrição: ${interpretacao.descricao || '-'}\n`
        + `Data: ${interpretacao.data}\n\n`
        + `_Digite "resumo" para ver seu saldo._`;

    } else if (interpretacao.acao === 'parcela') {
      // Registra o pagamento da parcela atual
      registrarLancamento(numero, 'gasto', interpretacao.valor,
        'parcelas', interpretacao.nome, interpretacao.data);
      // Salva o compromisso para os próximos meses
      registrarCompromisso(numero, interpretacao.nome, interpretacao.valor, interpretacao.parcelasRestantes);
      respostaTexto = `❌ *Parcela registrada!*\n\n`
        + `Compromisso: ${interpretacao.nome}\n`
        + `Valor da parcela: R$ ${Number(interpretacao.valor).toFixed(2)}\n`
        + `Parcelas restantes: ${interpretacao.parcelasRestantes}x\n`
        + `Total restante: R$ ${(interpretacao.valor * interpretacao.parcelasRestantes).toFixed(2)}\n\n`
        + `📅 Vou te lembrar no início de cada mês!`;

    } else if (interpretacao.acao === 'pagar_parcela') {
      // Paga uma parcela já cadastrada
      const compromisso = pagarParcelaExistente(numero, interpretacao.nome);
      if (compromisso) {
        registrarLancamento(numero, 'gasto', compromisso.valorParcela,
          'parcelas', compromisso.nome, interpretacao.data);
        const restantes = compromisso.parcelasRestantes - 1;
        respostaTexto = `❌ *Parcela paga!*\n\n`
          + `Compromisso: ${compromisso.nome}\n`
          + `Valor: R$ ${compromisso.valorParcela.toFixed(2)}\n`
          + (restantes > 0
            ? `Parcelas restantes: ${restantes}x\n`
            + `Total restante: R$ ${(compromisso.valorParcela * restantes).toFixed(2)}`
            : `🎉 *Compromisso quitado! Parabéns!*`);
      } else {
        respostaTexto = `⚠️ Não encontrei parcela cadastrada com esse nome.\n\nUse: "paguei 1 parcela do [nome] de [valor] e faltam [X]"`;
      }

    } else if (interpretacao.acao === 'listar_parcelas') {
      respostaTexto = gerarListaParcelas(numero);

    } else if (interpretacao.acao === 'consultar') {
      respostaTexto = gerarResumo(numero, interpretacao.periodo || 'MES_ATUAL',
        interpretacao.categoria || null, interpretacao.mes || null, interpretacao.ano || null);

    } else {
      respostaTexto = `🤖 *Bot de Finanças* — Comandos disponíveis:\n\n`
        + `*Registrar gasto:*\n`
        + `  → "gastei 45 no mercado"\n`
        + `  → "paguei 120 de conta de luz"\n\n`
        + `*Registrar receita:*\n`
        + `  → "recebi 3000 de salário"\n\n`
        + `*Parcelas:*\n`
        + `  → "paguei 1 parcela do casamento de 500 e faltam 9"\n`
        + `  → "paguei parcela do casamento" (para as próximas)\n`
        + `  → "parcelas" ou "o que tenho a pagar"\n\n`
        + `*Consultas:*\n`
        + `  → "resumo"\n`
        + `  → "quanto gastei essa semana?"\n`
        + `  → "resumo de abril"\n`;
    }

  } catch (erro) {
    console.error('❌ Erro:', erro);
    respostaTexto = '⚠️ Ocorreu um erro. Tente novamente em instantes.';
  }

  try {
    await twilioClient.messages.create({ from: TWILIO_NUMBER, to: numero, body: respostaTexto });
    console.log('✅ Resposta enviada!');
  } catch (erro) {
    console.error('❌ Erro ao enviar pelo Twilio:', erro);
  }

  res.sendStatus(200);
});

app.get('/', (req, res) => res.send('🤖 Bot de finanças v2.0 — funcionando!'));

app.listen(PORT, () => {
  console.log(`\n🚀 Servidor rodando na porta ${PORT}`);
  console.log(`📡 Aguardando mensagens do WhatsApp...\n`);
});
