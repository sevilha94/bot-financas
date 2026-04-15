// ============================================================
//  BOT DE FINANÇAS PESSOAIS - WhatsApp + Claude AI
//  Feito para ser fácil de entender mesmo sem experiência
// ============================================================

// --- CARREGA AS CONFIGURAÇÕES DO ARQUIVO .env ---
require('dotenv').config();

// --- IMPORTA AS FERRAMENTAS NECESSÁRIAS ---
const express    = require('express');
const bodyParser = require('body-parser');
const Anthropic  = require('@anthropic-ai/sdk');
const twilio     = require('twilio');
const fs         = require('fs');  // Para salvar dados em arquivo JSON (sem precisar instalar nada extra)
const path       = require('path');

// --- INICIALIZA O SERVIDOR ---
const app  = express();
const PORT = process.env.PORT || 3000;
app.use(bodyParser.urlencoded({ extended: false }));
app.use(express.json());

// --- BANCO DE DADOS SIMPLES EM ARQUIVO JSON ---
// Em vez de um banco de dados complexo, usamos um arquivo .json
// É como uma planilha salva em texto — funciona perfeitamente para uso pessoal
const DB_FILE = path.join(__dirname, 'financas.json');

function carregarDados() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ lancamentos: [] }, null, 2));
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function salvarDados(dados) {
  fs.writeFileSync(DB_FILE, JSON.stringify(dados, null, 2));
}

function registrarLancamento(numero, tipo, valor, categoria, descricao, data) {
  const dados = carregarDados();
  dados.lancamentos.push({ numero, tipo, valor, categoria, descricao, data });
  salvarDados(dados);
}

function buscarLancamentos(numero, periodo, categoria, mes, ano) {
  const dados = carregarDados();
  const hoje  = new Date();

  return dados.lancamentos.filter(l => {
    if (l.numero !== numero) return false;

    // Filtro de data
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
      // Consulta de mês específico, ex: "resumo de abril"
      const anoConsulta = ano || hoje.getFullYear();
      const mesFormatado = String(mes).padStart(2, '0');
      return l.data.startsWith(`${anoConsulta}-${mesFormatado}`);
    }
    return true; // TUDO
  }).filter(l => {
    if (!categoria) return true;
    return l.categoria?.toLowerCase() === categoria.toLowerCase();
  });
}

// --- INICIALIZA A IA DA ANTHROPIC (CLAUDE) ---
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// --- INICIALIZA O CLIENTE DO TWILIO ---
const twilioClient  = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const TWILIO_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER;


// ============================================================
//  FUNÇÃO: Pergunta ao Claude o que fazer com a mensagem
// ============================================================
async function interpretarMensagem(mensagem) {
  const hoje = new Date().toISOString().split('T')[0];

  const resposta = await anthropic.messages.create({
    model     : 'claude-haiku-4-5-20251001',
    max_tokens: 500,
    system    : `
      Você é um assistente de finanças pessoais. Analise a mensagem do usuário e responda APENAS com um JSON válido, sem texto extra.

      Formatos possíveis:

      1. Se for um registro de GASTO:
      {"acao":"registrar","tipo":"gasto","valor":NUMBER,"categoria":"CATEGORIA","descricao":"DESCRICAO","data":"${hoje}"}

      2. Se for um registro de RECEITA (salário, freelance, etc.):
      {"acao":"registrar","tipo":"receita","valor":NUMBER,"categoria":"CATEGORIA","descricao":"DESCRICAO","data":"${hoje}"}

      3. Se for uma CONSULTA geral (quanto gastei, resumo, saldo, etc.):
      {"acao":"consultar","periodo":"MES_ATUAL|SEMANA|DIA|TUDO","categoria":"CATEGORIA_OU_NULL"}

      4. Se for uma CONSULTA de mês específico (ex: "resumo de abril", "quanto gastei em janeiro", "relatório de março", "gastos de julho"):
      {"acao":"consultar","periodo":"MES_ESPECIFICO","mes":NUMERO_DO_MES,"ano":ANO_OU_ANO_ATUAL,"categoria":"CATEGORIA_OU_NULL"}
      Exemplos: janeiro=1, fevereiro=2, março=3, abril=4, maio=5, junho=6, julho=7, agosto=8, setembro=9, outubro=10, novembro=11, dezembro=12

      5. Se não entender:
      {"acao":"ajuda"}

      Categorias sugeridas: alimentação, transporte, saúde, lazer, moradia, educação, roupas, salário, freelance, outros.
      Valores: extraia apenas o número. "45 reais" → 45, "R$ 120,50" → 120.50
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
//  FUNÇÃO: Monta o texto de resumo financeiro
// ============================================================
const NOMES_MESES = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];

function gerarResumo(numero, periodo, categoria, mes, ano) {
  const lancamentos = buscarLancamentos(numero, periodo, categoria, mes, ano);

  if (lancamentos.length === 0) {
    const nomeMes = periodo === 'MES_ESPECIFICO' && mes ? ` de ${NOMES_MESES[mes - 1]}` : '';
    return `📭 Nenhum lançamento encontrado${nomeMes}.`;
  }

  const totalGastos  = lancamentos.filter(l => l.tipo === 'gasto').reduce((s, l) => s + l.valor, 0);
  const totalReceita = lancamentos.filter(l => l.tipo === 'receita').reduce((s, l) => s + l.valor, 0);
  const saldo        = totalReceita - totalGastos;

  const porCategoria = {};
  lancamentos.filter(l => l.tipo === 'gasto').forEach(l => {
    const cat = l.categoria || 'outros';
    porCategoria[cat] = (porCategoria[cat] || 0) + l.valor;
  });

  // Título com o período correto
  let tituloPeriodo = '';
  if (periodo === 'MES_ESPECIFICO' && mes) {
    tituloPeriodo = ` — ${NOMES_MESES[mes - 1]}${ano ? '/' + ano : ''}`;
  } else if (periodo === 'SEMANA') {
    tituloPeriodo = ' — Últimos 7 dias';
  } else if (periodo === 'DIA') {
    tituloPeriodo = ' — Hoje';
  }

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

  return texto;
}


// ============================================================
//  ROTA PRINCIPAL: Recebe mensagens do WhatsApp via Twilio
// ============================================================
app.post('/webhook', async (req, res) => {
  const mensagem = req.body.Body?.trim();
  const numero   = req.body.From;

  if (!mensagem || !numero) return res.sendStatus(400);

  console.log(`📩 Mensagem de ${numero}: "${mensagem}"`);

  let respostaTexto = '';

  try {
    const interpretacao = await interpretarMensagem(mensagem);
    console.log('🤖 Interpretação da IA:', interpretacao);

    if (interpretacao.acao === 'registrar') {
      registrarLancamento(
        numero,
        interpretacao.tipo,
        interpretacao.valor,
        interpretacao.categoria || 'outros',
        interpretacao.descricao || '',
        interpretacao.data
      );

      const emoji = interpretacao.tipo === 'gasto' ? '❌' : '✅';
      respostaTexto = `${emoji} *Registrado!*\n\n`
        + `Tipo: ${interpretacao.tipo}\n`
        + `Valor: R$ ${Number(interpretacao.valor).toFixed(2)}\n`
        + `Categoria: ${interpretacao.categoria || 'outros'}\n`
        + `Descrição: ${interpretacao.descricao || '-'}\n`
        + `Data: ${interpretacao.data}\n\n`
        + `_Digite "resumo" para ver seu saldo._`;

    } else if (interpretacao.acao === 'consultar') {
      respostaTexto = gerarResumo(
        numero,
        interpretacao.periodo || 'MES_ATUAL',
        interpretacao.categoria || null,
        interpretacao.mes || null,
        interpretacao.ano || null
      );

    } else {
      respostaTexto = `🤖 *Bot de Finanças* — Comandos disponíveis:\n\n`
        + `*Registrar gasto:*\n`
        + `  → "gastei 45 no mercado"\n`
        + `  → "paguei 120 de conta de luz"\n`
        + `  → "comprei remédio por 35"\n\n`
        + `*Registrar receita:*\n`
        + `  → "recebi 3000 de salário"\n`
        + `  → "freelance de 500 reais"\n\n`
        + `*Consultas:*\n`
        + `  → "resumo" ou "como estou esse mês?"\n`
        + `  → "quanto gastei essa semana?"\n`
        + `  → "gastos com alimentação"\n`
        + `  → "quanto gastei hoje?"\n`;
    }

  } catch (erro) {
    console.error('❌ Erro:', erro);
    respostaTexto = '⚠️ Ocorreu um erro. Tente novamente em instantes.';
  }

  try {
    await twilioClient.messages.create({
      from: TWILIO_NUMBER,
      to  : numero,
      body: respostaTexto,
    });
    console.log('✅ Resposta enviada!');
  } catch (erro) {
    console.error('❌ Erro ao enviar pelo Twilio:', erro);
  }

  res.sendStatus(200);
});


// --- ROTA DE VERIFICAÇÃO ---
app.get('/', (req, res) => {
  res.send('🤖 Bot de finanças está funcionando! Versão 1.0');
});


// --- INICIA O SERVIDOR ---
app.listen(PORT, () => {
  console.log(`\n🚀 Servidor rodando na porta ${PORT}`);
  console.log(`📡 Aguardando mensagens do WhatsApp...\n`);
});
